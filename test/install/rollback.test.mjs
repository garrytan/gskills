import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { BUSY, Journal, rollback } from '../../lib/install/journal.mjs';
import { testDir } from './helpers.mjs';

function setup(entries) {
  const dir = testDir('rollback');
  const paths = { journal: path.join(dir, 'install-journal.json') };
  const touched = entries.map(({ name, live, backup }) => {
    const t = { path: path.join(dir, name), existed: backup !== undefined, backup: path.join(dir, 'backups', name) };
    if (live !== undefined) fs.writeFileSync(t.path, live);
    if (typeof backup === 'string') { fs.mkdirSync(path.dirname(t.backup), { recursive: true }); fs.writeFileSync(t.backup, backup); }
    return t;
  });
  fs.writeFileSync(paths.journal, JSON.stringify({ schema_version: 1, id: 'test', status: 'complete', steps: [], touched }));
  return { dir, paths, touched };
}

test('rollback changes nothing when a backup it needs is missing', () => {
  const { dir, paths } = setup([
    { name: 'settings.json', live: 'installed settings', backup: 'user settings' },
    { name: 'config.json', live: 'installed config', backup: null },
  ]);
  let err;
  try { rollback(paths); } catch (e) { err = e; }
  expect(err?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
  expect(err.message).toContain(path.join(dir, 'config.json'));
  expect(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).toBe('installed config');
  expect(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).toBe('installed settings');
  expect(JSON.parse(fs.readFileSync(paths.journal, 'utf8')).status).toBe('complete');
});

test('rollback restores each backup and removes what the install added', () => {
  const { dir, paths } = setup([
    { name: 'settings.json', live: 'installed settings', backup: 'user settings' },
    { name: 'added.json', live: 'new file' },
  ]);
  const out = rollback(paths);
  expect(out.restored.length).toBe(2);
  expect(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).toBe('user settings');
  expect(fs.existsSync(path.join(dir, 'added.json'))).toBe(false);
  expect(fs.readdirSync(dir).filter((f) => f.includes('restore'))).toEqual([]);
});

test('rollback restores a backup whose folder was removed after the install', () => {
  const { dir, paths } = setup([{ name: 'settings.json', live: 'installed settings', backup: 'user settings' }]);
  const j = JSON.parse(fs.readFileSync(paths.journal, 'utf8'));
  j.touched[0].path = path.join(dir, 'gone', 'settings.json');
  fs.writeFileSync(paths.journal, JSON.stringify(j));
  rollback(paths);
  expect(fs.readFileSync(path.join(dir, 'gone', 'settings.json'), 'utf8')).toBe('user settings');
});

test('rollback leaves a file of the user\'s alone even when its name looks like a staging name', () => {
  const { dir, paths } = setup([{ name: 'settings.json', live: 'installed settings', backup: 'user settings' }]);
  fs.writeFileSync(path.join(dir, 'settings.json.gskills-restore'), 'mine');
  rollback(paths);
  expect(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).toBe('user settings');
  expect(fs.readFileSync(path.join(dir, 'settings.json.gskills-restore'), 'utf8')).toBe('mine');
  expect(fs.readdirSync(dir).filter((f) => f.startsWith('.gskills-restore-'))).toEqual([]);
});

test('finish preserves an explicit missing-file stamp so rollback never deletes a config created mid-install', () => {
  const dir = testDir('rollback-mid-create');
  const paths = { journal: path.join(dir, 'install-journal.json'), journalDir: path.join(dir, 'journal'), state: path.join(dir, 'state.json') };
  const cfg = path.join(dir, 'config.toml');
  const j = Journal.open(paths);
  j.touch(cfg);
  j.stamp(cfg);
  expect(j.data.touched[0].existed).toBe(false);
  expect(j.data.touched[0].after).toBeNull();
  fs.writeFileSync(cfg, '[mcp_servers.gmail]\ncommand = "npx"\n');
  j.finish();
  expect(JSON.parse(fs.readFileSync(paths.journal, 'utf8')).touched[0].after).toBeNull();
  let err;
  try { rollback(paths); } catch (e) { err = e; }
  expect(err?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
  expect(fs.readFileSync(cfg, 'utf8')).toBe('[mcp_servers.gmail]\ncommand = "npx"\n');
});

test('a BUSY stamp survives later touch, stamp and finish so rollback keeps a file created while busy', () => {
  const dir = testDir('rollback-busy-keep');
  const paths = { journal: path.join(dir, 'install-journal.json'), journalDir: path.join(dir, 'journal'), state: path.join(dir, 'state.json') };
  const cfg = path.join(dir, 'config.toml');
  const j = Journal.open(paths);
  j.touch(cfg);
  fs.writeFileSync(cfg, 'created = "by-other-program"\n');
  j.stamp(cfg, BUSY);
  j.touch(cfg);
  j.stamp(cfg);
  j.finish();
  expect(JSON.parse(fs.readFileSync(paths.journal, 'utf8')).touched[0].after).toBe(BUSY);
  let err;
  try { rollback(paths); } catch (e) { err = e; }
  expect(err?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
  expect(fs.readFileSync(cfg, 'utf8')).toBe('created = "by-other-program"\n');
});

test('finish preserves an explicit digest stamp on an existing file edited before install completes', () => {
  const dir = testDir('rollback-mid-edit');
  const paths = { journal: path.join(dir, 'install-journal.json'), journalDir: path.join(dir, 'journal'), state: path.join(dir, 'state.json') };
  const cfg = path.join(dir, 'settings.json');
  fs.writeFileSync(cfg, '{"before":true}\n');
  const j = Journal.open(paths);
  j.touch(cfg);
  fs.writeFileSync(cfg, '{"by_gskills":true}\n');
  j.stamp(cfg);
  const stamped = j.data.touched[0].after;
  fs.writeFileSync(cfg, '{"by_other_program":true}\n');
  j.finish();
  expect(JSON.parse(fs.readFileSync(paths.journal, 'utf8')).touched[0].after).toBe(stamped);
  let err;
  try { rollback(paths); } catch (e) { err = e; }
  expect(err?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
  expect(fs.readFileSync(cfg, 'utf8')).toBe('{"by_other_program":true}\n');
});

test('touch on resume preserves an external edit as BUSY so rollback never overwrites it', () => {
  const dir = testDir('rollback-resume-edit');
  const paths = { journal: path.join(dir, 'install-journal.json'), journalDir: path.join(dir, 'journal'), state: path.join(dir, 'state.json') };
  const cfg = path.join(dir, 'settings.json');
  fs.writeFileSync(cfg, '{"before":true}\n');
  const j = Journal.open(paths);
  j.touch(cfg);
  fs.writeFileSync(cfg, '{"installed":true}\n');
  j.stamp(cfg);
  fs.writeFileSync(cfg, '{"user_edit_before_resume":true}\n');
  j.touch(cfg);
  j.stamp(cfg);
  j.finish();
  expect(JSON.parse(fs.readFileSync(paths.journal, 'utf8')).touched[0].after).toBe(BUSY);
  let err;
  try { rollback(paths); } catch (e) { err = e; }
  expect(err?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
  expect(fs.readFileSync(cfg, 'utf8')).toBe('{"user_edit_before_resume":true}\n');
});
