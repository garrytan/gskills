import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { CODES } from '../../lib/install/errors.mjs';
import { install, jsonError, makeEnv as baseEnv, makeSource, REPO, run, shimBin, tempDir } from './helpers.mjs';

let n = 0;
// Each test gets its own HOME, and the floor check is never relaxed here.
const makeEnv = (root, extra) => baseEnv(root + '/case-' + n++, { ...extra, GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR: '' });

setDefaultTimeout(120_000);

const FIELDS = ['code', 'message', 'fix', 'recovery', 'side_effects', 'retries_safe', 'context', 'docs'];

describe('the error contract', () => {
  let root; let src;
  beforeAll(() => { root = tempDir('errors'); src = makeSource(root, 'skills-v1'); });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeClaude = { claude: 'echo "2.1.0 (Claude Code)"' };

  test('the bootstrap line stops with GSKILLS_BUN_MISSING before anything runs when Bun is not on PATH', () => {
    const env = makeEnv(root, { PATH: '/usr/bin:/bin' });
    const r = run('/bin/sh', [path.join(src, 'install.mjs'), '--yes'], env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('GSKILLS_BUN_MISSING');
    expect(r.stderr).toContain('https://bun.sh/install');
    expect(fs.existsSync(path.join(env.HOME, '.gskills'))).toBe(false);
  });

  test('GBrain missing: names the keyless install and changes nothing', () => {
    const env = makeEnv(root, { PATH: shimBin(root, fakeClaude) + ':/usr/bin:/bin' });
    const r = install(src, ['--json'], env);
    expect(r.status).toBe(1);
    const e = jsonError(r);
    for (const f of FIELDS) expect(e).toHaveProperty(f);
    expect(e.code).toBe('GSKILLS_GBRAIN_MISSING');
    expect(e.fix).toContain('bun install -g github:garrytan/gbrain#stable');
    expect(e.fix).toContain('gbrain init --pglite --no-embedding');
    expect(e.side_effects).toBe('none');
    expect(e.retries_safe).toBe(3);
    expect(e.context.harnesses).toContain('claude-code 2.1.0');
    expect(e.docs).toEndWith('#gskills_gbrain_missing');
    expect(fs.existsSync(path.join(env.HOME, '.gskills'))).toBe(false);
  });

  test('a linked skills or config folder is refused before GBrain is installed', () => {
    for (const folder of ['skills', 'config']) {
      const marker = path.join(root, 'bun-ran-' + folder);
      const env = makeEnv(root, { PATH: shimBin(root, { ...fakeClaude, bun: 'touch ' + JSON.stringify(marker) }) + ':/usr/bin:/bin' });
      const home = path.join(env.HOME, '.gskills');
      fs.mkdirSync(path.join(root, 'linked-' + folder), { recursive: true });
      fs.mkdirSync(home, { recursive: true });
      fs.symlinkSync(path.join(root, 'linked-' + folder), path.join(home, folder));
      const r = install(src, ['--yes', '--json'], env);
      expect(jsonError(r).message).toContain('symbolic link');
      expect(fs.existsSync(marker)).toBe(false);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('GBrain below the floor in gskills.json is refused', () => {
    const env = makeEnv(root, { PATH: shimBin(root, { ...fakeClaude, gbrain: 'echo "gbrain 0.1.0"' }) + ':/usr/bin:/bin' });
    fs.mkdirSync(path.join(env.GBRAIN_HOME, '.gbrain'), { recursive: true });
    fs.writeFileSync(path.join(env.GBRAIN_HOME, '.gbrain', 'config.json'), '{"engine":"pglite"}');
    const r = install(src, ['--json'], env);
    const e = jsonError(r);
    expect(e.code).toBe('GSKILLS_GBRAIN_TOO_OLD');
    const req = JSON.parse(fs.readFileSync(path.join(src, 'gskills.json'), 'utf8')).requires.gbrain;
    const floor = String(req.version ?? req).replace(/^[^0-9]*/, '');
    expect(e.message).toContain(floor);
    expect(e.context.floor).toBe(floor);
  });

  test('no harness on PATH is GSKILLS_HARNESS_NOT_FOUND with multi-harness fixes and proper grammar', () => {
    const env = makeEnv(root, { PATH: '/usr/bin:/bin' });
    const e = jsonError(install(src, ['--json'], env));
    expect(e.code).toBe('GSKILLS_HARNESS_NOT_FOUND');
    expect(e.fix).toContain('npm install -g');
    expect(e.fix).toContain('Grok Build');
    expect(e.fix).toContain('Muse Code');

    const explicit4 = jsonError(install(src, ['--harness', 'claude-code,codex,grok,muse', '--json'], env));
    expect(explicit4.code).toBe('GSKILLS_HARNESS_NOT_FOUND');
    expect(explicit4.message).toBe('Asked for claude-code, codex, grok, and muse, which are not installed or not on PATH.');
    expect(explicit4.fix).toContain('Claude Code:');
    expect(explicit4.fix).toContain('Grok Build:');
    expect(explicit4.fix).toContain('Muse Code:');

    const explicit1 = jsonError(install(src, ['--harness', 'grok', '--json'], env));
    expect(explicit1.code).toBe('GSKILLS_HARNESS_NOT_FOUND');
    expect(explicit1.message).toBe('Asked for grok, which is not installed or not on PATH.');

    const help = install(src, ['--help'], env);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('narrows a fresh');
  });

  test('an unnamed failure writes a trace file and says the outcome is unknown', () => {
    const env = makeEnv(path.join(root, 'broken-state'), { PATH: shimBin(root, { ...fakeClaude, gbrain: 'echo "gbrain 99.0.0"' }) + ':/usr/bin:/bin' });
    fs.mkdirSync(path.join(env.HOME, '.gskills'), { recursive: true });
    fs.writeFileSync(path.join(env.HOME, '.gskills', 'state.json'), '{ not json');
    const r = install(src, ['--json'], env);
    const e = jsonError(r);
    expect(e.code).toBe('GSKILLS_UNEXPECTED');
    expect(e.side_effects).toBe('unknown');
    expect(fs.readFileSync(e.trace, 'utf8')).toContain('SyntaxError');
  });

  test('usage errors and level errors exit 2', () => {
    const env = makeEnv(root, { PATH: shimBin(root, fakeClaude) + ':/usr/bin:/bin' });
    const r = install(src, ['--bogus', '--json'], env);
    expect(r.status).toBe(2);
    expect(jsonError(r).code).toBe('GSKILLS_USAGE');
    const both = install(src, ['--keep-mine', '--take-upstream', '--json'], env);
    expect(jsonError(both).code).toBe('GSKILLS_USAGE');
    const lvl = run(process.execPath, [path.join(REPO, 'lib', 'install', 'cli.mjs'), 'level', 'five', '--json'], env);
    expect(lvl.status).toBe(2);
    expect(jsonError(lvl).code).toBe('GSKILLS_LEVEL_INVALID');
    const none = run(process.execPath, [path.join(REPO, 'lib', 'install', 'cli.mjs'), 'level', '--json'], env);
    expect(jsonError(none).code).toBe('GSKILLS_NOT_INSTALLED');
  });

  test('every error code has a section in ERRORS.md', () => {
    const doc = fs.readFileSync(path.join(REPO, 'lib', 'install', 'ERRORS.md'), 'utf8');
    for (const code of Object.keys(CODES)) {
      expect(doc).toContain('## ' + code.toLowerCase());
      expect(doc).toContain('| ' + code + ' | ' + CODES[code].exit + ' | ' + CODES[code].side + ' | ' + CODES[code].retries + ' |');
    }
  });
});
