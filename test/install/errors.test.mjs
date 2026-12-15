import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { isReadOnlyCliCommand } from '../../lib/install/cli.mjs';
import { CODES, reportError } from '../../lib/install/errors.mjs';
import { bun, gskills, install, isolatedPath, jsonError, makeEnv as baseEnv, makeSource, REPO, run, shimBin, snapshot, tempDir, testDir } from './helpers.mjs';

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

  test('reportError readOnly mode emits side_effects: none, scrubbed inline detail, zero trace files, and zero rollback advice', () => {
    const dir = testDir('report-error-ro');
    const traceDir = path.join(dir, 'traces');
    const fakeSecret = ['sk', 'ant', 'api03', '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d'].join('-');
    const capture = (fn) => {
      let out = '';
      const orig = process.stderr.write;
      process.stderr.write = (chunk) => { out += String(chunk); return true; };
      try { return { exit: fn(), stderr: out }; } finally { process.stderr.write = orig; }
    };

    const jsonRes = capture(() => reportError(new Error('Failed auth Bearer ' + fakeSecret), {
      json: true,
      traceDir,
      readOnly: true,
      context: { api_key: fakeSecret, safe: 'ok' },
    }));
    expect(jsonRes.exit).toBe(1);
    expect(fs.existsSync(traceDir)).toBe(false);
    expect(jsonRes.stderr).not.toContain(fakeSecret);
    expect(jsonRes.stderr.toLowerCase()).not.toContain('rollback');
    expect(jsonRes.stderr.toLowerCase()).not.toContain('--resume');
    const parsed = JSON.parse(jsonRes.stderr.trim()).error;
    expect(parsed.code).toBe('GSKILLS_UNEXPECTED');
    expect(parsed.side_effects).toBe('none');
    expect(parsed.retries_safe).toBe(0);
    expect(parsed.trace).toBeUndefined();
    expect(parsed.recovery).toContain('Nothing was changed');
    expect(parsed.context.detail).toContain('[REDACTED]');
    expect(parsed.context.api_key).toBe('[REDACTED]');
    expect(parsed.context.safe).toBe('ok');

    const textRes = capture(() => reportError(new Error('Boom ' + fakeSecret), {
      json: false,
      traceDir: null,
      readOnly: true,
    }));
    expect(textRes.exit).toBe(1);
    expect(textRes.stderr).toContain('Changes made:  none');
    expect(textRes.stderr).not.toContain(fakeSecret);
    expect(textRes.stderr.toLowerCase()).not.toContain('rollback');
    expect(textRes.stderr.toLowerCase()).not.toContain('trace file');

    // Mutating unexpected error writes a 0o600 scrubbed trace file inside a 0o700 trace dir.
    const mutRes = capture(() => reportError(new Error('Write boom ' + fakeSecret), {
      json: true,
      traceDir,
      readOnly: false,
      context: { token: fakeSecret },
    }));
    expect(mutRes.exit).toBe(1);
    const mutErr = JSON.parse(mutRes.stderr.trim()).error;
    expect(mutErr.side_effects).toBe('unknown');
    expect(typeof mutErr.trace).toBe('string');
    const traceBody = fs.readFileSync(mutErr.trace, 'utf8');
    expect(traceBody).toContain('Write boom');
    expect(traceBody).not.toContain(fakeSecret);
    expect(traceBody).toContain('[REDACTED]');
    expect(fs.statSync(traceDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(mutErr.trace).mode & 0o777).toBe(0o600);

    // Mutating unexpected error with traceDir: null does not tell the user to read a nonexistent trace file.
    const noTraceMut = capture(() => reportError(new Error('Null traceDir ' + fakeSecret), {
      json: true,
      traceDir: null,
      readOnly: false,
    }));
    const noTraceErr = JSON.parse(noTraceMut.stderr.trim()).error;
    expect(noTraceErr.trace).toBeUndefined();
    expect(noTraceErr.fix).not.toContain('Read the trace file');
    expect(noTraceErr.context.detail).toContain('[REDACTED]');
    expect(noTraceMut.stderr).not.toContain(fakeSecret);
  });

  test('isReadOnlyCliCommand classifies read-only commands accurately and excludes mutating commands', () => {
    const readOnlyCases = [
      [],
      ['help'],
      ['--help'],
      ['doctor'],
      ['status'],
      ['sets'],
      ['sets', '--skills', '--json'],
      ['updates'],
      ['check'],
      ['level'],
      ['level', '--json'],
      ['guard'],
      ['guard', 'status'],
      ['guard', 'sync', '--check'],
      ['guard', 'sync', '--dry-run'],
      ['mine'],
      ['mine', 'lint'],
      ['mine', 'status'],
      ['mine', 'log', 'qr-code'],
      ['mine', 'diff', 'qr-code'],
      ['mine', 'autosave'],
      ['mine', 'link'],
      ['mine', 'host'],
      ['mine', 'host', 'roots'],
      ['mine', 'host', 'preview'],
      ['mine', 'host', 'recover'],
      ['follow'],
      ['follow', 'list'],
      ['follow', 'status'],
      ['rollback', '--dry-run'],
      ['rollback', '--dry-run', '--json'],
      ['skills', 'resolve', 'qr-code'],
      ['skills', 'tree'],
      ['origin'],
      ['origin', 'show'],
      ['sync', 'status'],
      ['sync', 'discover'],
      ['sync', '--check'],
      ['sync', '--dry-run'],
      ['sync', '--context'],
      ['sync', 'schedule', 'status'],
      ['sync', 'schedule', '--backend', 'print'],
      ['link-brain', '--dry-run'],
      ['add', 'hardware', '--dry-run'],
      ['remove', 'hardware', '--dry-run'],
      ['uninstall', '--dry-run'],
      ['migrate', '--preview'],
    ];
    for (const argv of readOnlyCases) {
      expect(isReadOnlyCliCommand(argv), argv.join(' ')).toBe(true);
    }

    const mutatingCases = [
      ['rollback'],
      ['rollback', '--force'],
      ['add', 'hardware', '--yes'],
      ['remove', 'hardware', '--yes'],
      ['uninstall', '--yes'],
      ['link-brain', '--yes'],
      ['level', '2'],
      ['guard', 'sync'],
      ['guard', 'allow', 'send_email'],
      ['mine', 'save'],
      ['mine', 'forget', 'qr-code', '--dry-run'],
      ['mine', 'sync', 'include', 'foo', '--dry-run'],
      ['mine', 'host', 'schedule'],
      ['mine', 'autosave', 'on'],
      ['mine', 'link', 'foo'],
      ['follow', 'add', 'owner/repo'],
      ['skills', 'on', 'qr-code'],
      ['skills', 'index', 'build', '--catalog', 'codex-user'],
      ['origin', 'reset'],
      ['sync'],
      ['sync', 'schedule', 'install'],
    ];
    for (const argv of mutatingCases) {
      expect(isReadOnlyCliCommand(argv), argv.join(' ')).toBe(false);
    }
  });

  test('read-only CLI commands and install.mjs --dry-run crash cleanly on corrupt state.json with zero trace files and zero rollback advice', () => {
    const dir = testDir('ro-cli-crash');
    const codexBin = shimBin(dir, { codex: 'echo "codex-cli 0.40.0"' });
    const env = baseEnv(dir, { PATH: isolatedPath([codexBin]) });
    const rInst = install(REPO, ['--standalone', '--harness', 'codex', '--yes', '--no-schedule'], env);
    expect(rInst.status, rInst.out).toBe(0);

    const gskillsDir = path.join(env.HOME, '.gskills');
    fs.rmSync(path.join(gskillsDir, 'traces'), { recursive: true, force: true });
    const canary = ['sk', 'ant', 'api03', '1f2e3d4c5b6a79887766554433221100'].join('-');
    fs.writeFileSync(path.join(gskillsDir, 'state.json'), '{"value":"' + canary + '"');
    const before = snapshot(gskillsDir);

    for (const argv of [
      ['status', '--json'],
      ['guard', '--json'],
      ['mine', 'status', '--json'],
      ['rollback', '--dry-run', '--json'],
    ]) {
      const r = gskills(argv, env);
      expect(r.status, argv.join(' ')).toBe(1);
      const e = jsonError(r);
      expect(e, argv.join(' ')).toBeTruthy();
      expect(e.code, argv.join(' ')).toBe('GSKILLS_UNEXPECTED');
      expect(e.side_effects, argv.join(' ')).toBe('none');
      expect(e.trace, argv.join(' ')).toBeUndefined();
      expect(r.stderr.toLowerCase(), argv.join(' ')).not.toContain('rollback');
      expect(r.stderr.toLowerCase(), argv.join(' ')).not.toContain('--resume');
      expect(r.stderr, argv.join(' ')).not.toContain(canary);
    }

    // doctor and updates handle corrupt state.json via their own read-only JSON responses without writing traces.
    for (const argv of [['doctor', '--json'], ['updates', '--json']]) {
      const r = gskills(argv, env);
      expect(r.out, argv.join(' ')).not.toContain(canary);
      expect(r.stderr.toLowerCase(), argv.join(' ')).not.toContain('install.mjs --rollback');
    }

    const dryInstall = run(bun(), [path.join(REPO, 'install.mjs'), '--standalone', '--harness', 'codex', '--dry-run', '--json'], env);
    expect(dryInstall.status, dryInstall.out).toBe(1);
    const dryErr = jsonError(dryInstall);
    expect(dryErr).toBeTruthy();
    expect(dryErr.code).toBe('GSKILLS_UNEXPECTED');
    expect(dryErr.side_effects).toBe('none');
    expect(dryErr.trace).toBeUndefined();
    expect(dryInstall.stderr.toLowerCase()).not.toContain('rollback');
    expect(dryInstall.stderr).not.toContain(canary);

    expect(fs.existsSync(path.join(gskillsDir, 'traces'))).toBe(false);
    expect(snapshot(gskillsDir)).toEqual(before);
  });
});
