import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { cli } from '../../lib/install/cli.mjs';
import { gskillsPaths, pathDigest, writeJson } from '../../lib/install/util.mjs';
import { testDir } from './helpers.mjs';

setDefaultTimeout(120_000);

function installed(label) {
  const env = { HOME: path.join(testDir(label), 'home') };
  const paths = gskillsPaths(env);
  fs.mkdirSync(paths.gskills, { recursive: true });
  const file = path.join(env.HOME, 'settings.json');
  const backup = path.join(paths.gskills, 'backup-settings.json');
  fs.writeFileSync(backup, 'before the install');
  fs.writeFileSync(file, 'after the install');
  writeJson(paths.journal, { schema_version: 1, id: 'test-install', status: 'done', steps: [], touched: [{ path: file, existed: true, backup, after: pathDigest(file) }] });
  return { env, paths, file };
}

describe('gskills rollback options', () => {
  test('--dry-run lists what it would restore and changes nothing', async () => {
    const { env, paths, file } = installed('rb-dry');
    const lines = [];
    expect(await cli(['rollback', '--dry-run'], { env, log: (s) => lines.push(s) })).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe('after the install');
    expect(JSON.parse(fs.readFileSync(paths.journal, 'utf8')).status).toBe('done');
    expect(lines).toContain('  would restore ' + file);
    expect(lines.at(-1)).toBe('Dry run: nothing was changed.');
  });

  test('an option rollback does not take is refused before anything changes', async () => {
    const { env, paths, file } = installed('rb-unknown');
    const errors = [];
    const write = process.stderr.write;
    process.stderr.write = (s) => { errors.push(String(s)); return true; };
    let code;
    try { code = await cli(['rollback', '--dryrun'], { env, log: () => {} }); } finally { process.stderr.write = write; }
    expect(code).not.toBe(0);
    expect(errors.join('')).toContain('--dryrun');
    expect(fs.readFileSync(file, 'utf8')).toBe('after the install');
    expect(JSON.parse(fs.readFileSync(paths.journal, 'utf8')).status).toBe('done');
  });
});
