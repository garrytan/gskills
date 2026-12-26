import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { mapResolverErrorToReadOnlyCliError } from '../../lib/install/compose-cli.mjs';
import { CODES, GskillsError, reportError, scrubErrorText } from '../../lib/install/errors.mjs';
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

  const fakeClaude = { claude: 'echo "2.1.292 (Claude Code)"' };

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
    expect(e.context.harnesses).toContain('claude-code 2.1.292');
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

  test('a first install where only OpenClaw is found gives the command that installs for it', () => {
    const viaCommand = makeEnv(root, { PATH: shimBin(path.join(root, 'with-openclaw'), { openclaw: 'echo "OpenClaw 2026.12.18"' }) + ':/usr/bin:/bin' });
    viaCommand.GSKILLS_HOME = path.join(viaCommand.HOME, 'gskills for openclaw');
    const e = jsonError(install(src, ['--yes', '--level', '0', '--json'], viaCommand));
    expect(e.code).toBe('GSKILLS_HARNESS_NOT_FOUND');
    expect(e.message).toContain('OpenClaw is on this machine');
    expect(e.fix).toBe("GSKILLS_HOME='" + viaCommand.GSKILLS_HOME + "' " + path.join(src, 'install.mjs') + ' --harness openclaw --yes --level 0 --json');
    expect(fs.existsSync(viaCommand.GSKILLS_HOME)).toBe(false);

    const viaFolder = makeEnv(root, { PATH: '/usr/bin:/bin' });
    fs.mkdirSync(path.join(viaFolder.HOME, '.openclaw'), { recursive: true });
    expect(jsonError(install(src, ['--json'], viaFolder)).fix).toStartWith(path.join(src, 'install.mjs') + ' --harness openclaw --json');
    expect(jsonError(install(src, ['--skip-harness', 'openclaw', '--json'], viaFolder)).fix).not.toContain('--harness openclaw');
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

  test('a skill index lock that a stopped install left says how long to wait', () => {
    let out = '';
    const write = process.stderr.write;
    process.stderr.write = (chunk) => { out += String(chunk); return true; };
    try { reportError(Object.assign(new Error('Another process holds this skill-index lock; its lease expires in 90 s.'), { code: 'skill_index_locked' }), { json: true }); } finally { process.stderr.write = write; }
    const { error } = JSON.parse(out);
    expect(error.code).toBe('GSKILLS_RESOLVER_SETUP_FAILED');
    expect(error.message).toContain('expires in 90 s');
    expect(error.fix).toStartWith('Wait until');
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

  test('reportError readOnly mode, URL/Bearer/GSKILLS_UNEXPECTED scrubbing, symlink traceDir refusal, and 0o700 tightening', () => {
    const dir = testDir('report-error-ro');
    const traceDir = path.join(dir, 'traces');
    const fakeSecret = ['sk', 'ant', 'api03', '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d'].join('-');
    const urlPass = 'BasicAuthPass987654321';
    const opaqueBearer = 'OpaqueBearerToken87654321';
    const capture = (fn) => {
      let out = '';
      const orig = process.stderr.write;
      process.stderr.write = (chunk) => { out += String(chunk); return true; };
      try { return { exit: fn(), stderr: out }; } finally { process.stderr.write = orig; }
    };

    const jsonRes = capture(() => reportError(
      new Error('Fetch https://alice:' + urlPass + '@example.com/repo.git failed; Bearer ' + opaqueBearer + ' ' + fakeSecret),
      {
        json: true,
        traceDir,
        readOnly: true,
        context: { api_key: fakeSecret, origin: 'https://bob:' + urlPass + '@example.com/r.git', safe: 'ok' },
      },
    ));
    expect(jsonRes.exit).toBe(1);
    expect(fs.existsSync(traceDir)).toBe(false);
    expect(jsonRes.stderr).not.toContain(fakeSecret);
    expect(jsonRes.stderr).not.toContain(urlPass);
    expect(jsonRes.stderr).not.toContain(opaqueBearer);
    expect(jsonRes.stderr.toLowerCase()).not.toContain('rollback');
    expect(jsonRes.stderr.toLowerCase()).not.toContain('--resume');
    const parsed = JSON.parse(jsonRes.stderr.trim()).error;
    expect(parsed.code).toBe('GSKILLS_UNEXPECTED');
    expect(parsed.side_effects).toBe('none');
    expect(parsed.retries_safe).toBe(0);
    expect(parsed.trace).toBeUndefined();
    expect(parsed.recovery).toContain('Nothing was changed');
    expect(parsed.context.detail).toContain('[REDACTED]@example.com');
    expect(parsed.context.detail).toContain('Bearer [REDACTED]');
    expect(parsed.context.origin).toBe('https://[REDACTED]@example.com/r.git');
    expect(parsed.context.api_key).toBe('[REDACTED]');
    expect(parsed.context.safe).toBe('ok');

    // Pre-wrapped GskillsError('GSKILLS_UNEXPECTED', ...) is also scrubbed.
    const wrappedRes = capture(() => reportError(
      new GskillsError('GSKILLS_UNEXPECTED', 'Failed https://carol:' + urlPass + '@example.com/a.git', {
        side: 'none',
        cause: new Error('Bearer ' + opaqueBearer),
        context: { url: 'https://dave:' + urlPass + '@example.com/b.git' },
      }),
      { json: true, traceDir: null, readOnly: true },
    ));
    expect(wrappedRes.stderr).not.toContain(urlPass);
    expect(wrappedRes.stderr).not.toContain(opaqueBearer);
    const wrappedErr = JSON.parse(wrappedRes.stderr.trim()).error;
    expect(wrappedErr.message).toContain('[REDACTED]@example.com');
    expect(wrappedErr.context.cause).toContain('Bearer [REDACTED]');

    // mapResolverErrorToReadOnlyCliError strips private paths/env even on GskillsError and scrubs unexpected messages.
    const mapped = mapResolverErrorToReadOnlyCliError(
      new GskillsError('GSKILLS_USAGE', 'bad', { side: 'partial' }),
      { paths: { gskills: dir }, env: { MY_KEY: fakeSecret }, catalog: 'codex-user' },
    );
    expect(mapped.side).toBe('none');
    expect(mapped.context.env).toBeUndefined();
    expect(mapped.context.paths).toBeUndefined();
    expect(mapped.context.catalog).toBe('codex-user');
    const mappedRaw = mapResolverErrorToReadOnlyCliError(
      new Error('Failed https://eve:' + urlPass + '@example.com/x.git'),
      { paths: { gskills: dir }, env: { MY_KEY: fakeSecret } },
    );
    expect(mappedRaw.message).not.toContain(urlPass);
    expect(mappedRaw.message).toContain('[REDACTED]@example.com');
    expect(mappedRaw.context.env).toBeUndefined();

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

    // Symlinked traceDir is refused (zero writes to target, falls back to inline scrubbed detail).
    const extTarget = path.join(dir, 'outside-traces');
    fs.mkdirSync(extTarget, { recursive: true });
    const symTraceDir = path.join(dir, 'symlink-traces');
    fs.symlinkSync(extTarget, symTraceDir);
    const symRes = capture(() => reportError(new Error('Symlink boom ' + urlPass), {
      json: true,
      traceDir: symTraceDir,
      readOnly: false,
    }));
    const symErr = JSON.parse(symRes.stderr.trim()).error;
    expect(symErr.trace).toBeUndefined();
    expect(fs.readdirSync(extTarget)).toEqual([]);
    expect(symErr.fix).not.toContain('Read the trace file');

    // Pre-existing 0o755 traceDir is tightened to 0o700 and trace file is 0o600 with scrubbed content.
    fs.mkdirSync(traceDir, { recursive: true, mode: 0o755 });
    fs.chmodSync(traceDir, 0o755);
    const mutRes = capture(() => reportError(new Error('Write boom https://u:' + urlPass + '@example.com ' + fakeSecret), {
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
    expect(traceBody).not.toContain(urlPass);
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

  test('read-only CLI commands, migrate preview, and dry-run remote probes crash cleanly with zero trace files', () => {
    const dir = testDir('ro-cli-crash');
    const codexBin = shimBin(dir, { codex: 'echo "codex-cli 0.40.0"' });
    const env = baseEnv(dir, { PATH: isolatedPath([codexBin]) });
    const rInst = install(REPO, ['--standalone', '--harness', 'codex', '--yes', '--no-schedule'], env);
    expect(rInst.status, rInst.out).toBe(0);

    const gskillsDir = path.join(env.HOME, '.gskills');
    fs.rmSync(path.join(gskillsDir, 'traces'), { recursive: true, force: true });

    // Broken remote launcher under --dry-run and --migrate-codex preview must NOT create ~/.gskills/traces/.
    const brokenLauncher = path.join(dir, 'broken-gbrain');
    fs.writeFileSync(brokenLauncher, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    for (const probeArgs of [
      ['--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', brokenLauncher, '--dry-run', '--json'],
      ['--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', brokenLauncher, '--migrate-codex', 'preview', '--json'],
      ['--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', brokenLauncher, '--migrate-codex=preview', '--json'],
    ]) {
      const dryRemote = install(REPO, probeArgs, env);
      expect(dryRemote.status, probeArgs.join(' ')).toBe(1);
      expect(fs.existsSync(path.join(gskillsDir, 'traces')), probeArgs.join(' ')).toBe(false);
    }

    const canary = ['sk', 'ant', 'api03', '1f2e3d4c5b6a79887766554433221100'].join('-');
    fs.writeFileSync(path.join(gskillsDir, 'state.json'), '{"value":"' + canary + '"');
    fs.writeFileSync(path.join(gskillsDir, 'install-journal.json'), '{ corrupt');
    fs.rmSync(path.join(gskillsDir, 'sync'), { recursive: true, force: true });
    const before = snapshot(gskillsDir);

    for (const argv of [
      ['status', '--json'],
      ['guard', '--json'],
      ['mine', 'status', '--json'],
      ['migrate', 'codex', '--dry-run', '--json'],
      ['migrate', 'codex', '--preview', '--json'],
      ['migrate', 'codex', '--json'],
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

    // doctor, updates, sync config, mine host schedule, and --help stay offline and read-only with zero trace files.
    const offlineEnv = { ...env, GSKILLS_ORIGIN: REPO, GSKILLS_UPDATE_CHECK: 'off' };
    for (const argv of [['doctor', '--json'], ['updates', '--json'], ['sync', 'config', '--json'], ['mine', 'host', 'schedule', '--json'], ['sync', '--help']]) {
      const r = gskills(argv, offlineEnv);
      expect(r.out, argv.join(' ')).not.toContain(canary);
    }

    // Read-only commands hitting pre-constructed GskillsError('GSKILLS_UNEXPECTED') (e.g. corrupt sync/state.json)
    // must still report side_effects: none, zero trace files, and scrub secrets.
    fs.mkdirSync(path.join(gskillsDir, 'sync'), { recursive: true });
    fs.writeFileSync(path.join(gskillsDir, 'sync', 'state.json'), '{"secret":"' + canary + '"');
    const syncStRes = gskills(['sync', 'status', '--json'], offlineEnv);
    expect(syncStRes.status).toBe(1);
    const syncStErr = jsonError(syncStRes);
    expect(syncStErr?.code).toBe('GSKILLS_UNEXPECTED');
    expect(syncStErr?.side_effects).toBe('none');
    expect(syncStErr?.recovery).toBe('Nothing was changed; this command only reads.');
    expect(syncStRes.stderr).not.toContain(canary);
    fs.rmSync(path.join(gskillsDir, 'sync'), { recursive: true, force: true });

    // Direct reportError({ readOnly: true }) on a pre-constructed GskillsError('GSKILLS_UNEXPECTED').
    const roGskillsErr = run(bun(), ['-e', `
      import { GskillsError, reportError } from ${JSON.stringify(path.join(REPO, 'lib/install/errors.mjs'))};
      const code = reportError(
        new GskillsError('GSKILLS_UNEXPECTED', 'Corrupt state with ' + ${JSON.stringify(canary)}),
        { json: true, traceDir: ${JSON.stringify(path.join(gskillsDir, 'traces'))}, readOnly: true },
      );
      process.exit(code);
    `], env);
    expect(roGskillsErr.status).toBe(1);
    const roGE = JSON.parse(roGskillsErr.stderr.trim()).error;
    expect(roGE.side_effects).toBe('none');
    expect(roGE.recovery).toBe('Nothing was changed; this command only reads.');
    expect(roGskillsErr.stderr).not.toContain(canary);
    expect(fs.existsSync(path.join(gskillsDir, 'traces'))).toBe(false);

    // Mutating reportError on a symlinked GSKILLS_HOME writes a trace under real/traces, while refusing a symlinked traces subdir.
    const realHome = path.join(dir, 'real-gskills-home');
    const linkHome = path.join(dir, 'link-gskills-home');
    fs.mkdirSync(realHome, { recursive: true });
    fs.symlinkSync(realHome, linkHome);
    const symHomeMut = run(bun(), ['-e', `
      import { reportError } from ${JSON.stringify(path.join(REPO, 'lib/install/errors.mjs'))};
      reportError(new Error('boom on symlinked home'), { json: true, traceDir: ${JSON.stringify(path.join(linkHome, 'traces'))}, readOnly: false });
    `], env);
    const symHomeErr = JSON.parse(symHomeMut.stderr.trim()).error;
    expect(symHomeErr.trace).toBeTruthy();
    expect(fs.existsSync(symHomeErr.trace)).toBe(true);

    for (const installArgv of [
      ['--standalone', '--harness', 'codex', '--dry-run', '--json'],
      ['--migrate-codex', 'preview', '--json'],
      ['--migrate-codex=preview', '--json'],
    ]) {
      const dryInstall = run(bun(), [path.join(REPO, 'install.mjs'), ...installArgv], env);
      expect(dryInstall.status, installArgv.join(' ')).toBe(1);
      const dryErr = jsonError(dryInstall);
      expect(dryErr, installArgv.join(' ')).toBeTruthy();
      expect(dryErr.code, installArgv.join(' ')).toBe('GSKILLS_UNEXPECTED');
      expect(dryErr.side_effects, installArgv.join(' ')).toBe('none');
      expect(dryErr.trace, installArgv.join(' ')).toBeUndefined();
      expect(dryInstall.stderr.toLowerCase(), installArgv.join(' ')).not.toContain('rollback');
      expect(dryInstall.stderr, installArgv.join(' ')).not.toContain(canary);
    }

    // Env-var prefixed secrets (e.g. GBRAIN_API_KEY=..., GBRAIN_TOKEN=...) are scrubbed without harming benign token_cap/max_tokens fields.
    const envCanary = 'FAKE_ENV_CANARY_9876543210';
    const envScrubRes = run(bun(), ['-e', `
      import { reportError } from ${JSON.stringify(path.join(REPO, 'lib/install/errors.mjs'))};
      reportError(
        new Error('GBRAIN_API_KEY="' + ${JSON.stringify(envCanary)} + '" GBRAIN_TOKEN=' + ${JSON.stringify(envCanary)} + ' API_KEY=inline_' + ${JSON.stringify(envCanary)} + ' token_cap=500 max_tokens=100'),
        { json: true, traceDir: null, readOnly: true },
      );
    `], env);
    const envScrubErr = JSON.parse(envScrubRes.stderr.trim()).error;
    expect(envScrubRes.stderr).not.toContain(envCanary);
    expect(envScrubErr.context.cause).toContain('GBRAIN_API_KEY=[REDACTED]');
    expect(envScrubErr.context.cause).toContain('GBRAIN_TOKEN=[REDACTED]');
    expect(envScrubErr.context.cause).toContain('API_KEY=[REDACTED]');
    expect(envScrubErr.context.cause).toContain('token_cap=500');
    expect(envScrubErr.context.cause).toContain('max_tokens=100');

    // Escaped quotes, JSON-escaped env strings, truncated quotes, JSON/YAML colon secrets, Cookie/Basic/URL-@, and idempotency (no [REDACTED]]).
    const edgeInputs = [
      'https://example.com?api_key=' + envCanary + '&x=1',
      ['https://', 'user', ':p@ss_', envCanary, '@example.com/path'].join(''),
      JSON.stringify({ cmd: 'GBRAIN_API_KEY="' + envCanary + '"' }),
      JSON.stringify({ cmd: 'GBRAIN_API_KEY="a\\"' + envCanary + '"' }),
      'GBRAIN_API_KEY="a\\"' + envCanary + '"',
      "GBRAIN_API_KEY='a'\\''" + envCanary + "'",
      'GBRAIN_API_KEY="' + envCanary + '\nnext-line',
      'GBRAIN_API_KEY="' + envCanary,
      JSON.stringify({ GBRAIN_API_KEY: "abc'" + envCanary, token_count: 5 }),
      '{"GBRAIN_API_KEY":"' + envCanary,
      'GBRAIN_API_KEY: "' + envCanary + '"',
      'GBRAIN_API_KEY: ' + envCanary,
      'Cookie: session=' + envCanary + '; sid=abc',
      'Cookie: session="' + envCanary + '"; HttpOnly',
      'Cookie: session="' + envCanary,
      "Cookie: pref=it's; session=" + envCanary,
      'Set-Cookie: sid="' + envCanary + '; Secure',
      '{"Cookie":"session=' + envCanary + '"}',
      '{"authorization":"' + envCanary + '","Authorization":"ApiKey ' + envCanary + '"}',
      'authorization=Bearer ' + envCanary,
      '"authorization": Bearer ' + envCanary,
      'x-auth-token: Bearer "' + envCanary + '"',
      '"token": "[REDACTED]' + envCanary + '"',
      'GBRAIN_API_KEY=[REDACTED]' + envCanary,
      '{"aws-secret-access-key":"' + envCanary + '","x-amz-security-token":"' + envCanary + '"}',
      JSON.stringify({ payload: JSON.stringify({ token: 'p\\', secret: envCanary }) }),
      JSON.stringify({ msg: JSON.stringify({ api_key: envCanary, other: 'ok' }) }),
      'Basic dXNlcjpwYXNz; Basic YWRtaW46MTIz; Basic YWFhYTpiYmJiYmJi; Basic dXNlcl9hOnBhc3NfYg; Basic dXNlcjpzZWNyZXRfOTg3NjU=.',
      'Basic authentication failed; Basic configuration missing; Basic error-handling-failed; invalid token: expected 3 parts; token_cap=500',
    ];
    const edgeResults = edgeInputs.map((inp) => {
      const s1 = scrubErrorText(inp);
      const s2 = scrubErrorText(s1);
      return { inp, s1, s2 };
    });
    for (const r of edgeResults) {
      expect(r.s1.includes(envCanary), JSON.stringify(r)).toBe(false);
      expect(r.s1.includes('[REDACTED]]'), JSON.stringify(r)).toBe(false);
      expect(r.s2, JSON.stringify(r)).toBe(r.s1);
    }
    expect(edgeResults[0].s1).toBe('https://example.com?api_key=[REDACTED]&x=1');
    expect(edgeResults[1].s1).toBe('https://[REDACTED]@example.com/path');
    expect(edgeResults[8].s1).toBe('{"GBRAIN_API_KEY":"[REDACTED]","token_count":5}');
    expect(edgeResults[edgeResults.length - 3].s1).toContain('other');
    expect(edgeResults[edgeResults.length - 2].s1).toBe('Basic [REDACTED]; Basic [REDACTED]; Basic [REDACTED]; Basic [REDACTED]; Basic [REDACTED].');
    expect(edgeResults[edgeResults.length - 1].s1).toBe('Basic authentication failed; Basic configuration missing; Basic error-handling-failed; invalid token: expected 3 parts; token_cap=500');

    expect(fs.existsSync(path.join(gskillsDir, 'traces'))).toBe(false);
    expect(snapshot(gskillsDir)).toEqual(before);
  });

  test('GSKILLS_PROPOSE_UNEXPECTED writes a scrubbed 0600 trace when readOnly is false while non-propose GSKILLS_UNEXPECTED does not', () => {
    const nonPropDir = path.join(testDir('err-trace-gate-nonprop'), 'traces');
    const propDir = path.join(testDir('err-trace-gate-prop'), 'traces');
    const secretVal = ['live', 'Secret987654321'].join('_');
    const chunks = [];
    const origWrite = process.stderr.write;
    process.stderr.write = (s) => { chunks.push(String(s)); return true; };
    try {
      reportError(new GskillsError('GSKILLS_UNEXPECTED', 'non-propose boom Bearer ' + secretVal), { readOnly: false, traceDir: nonPropDir, json: true });
      reportError(new GskillsError('GSKILLS_PROPOSE_UNEXPECTED', 'propose boom Bearer ' + secretVal), { readOnly: false, traceDir: propDir, json: true });
    } finally {
      process.stderr.write = origWrite;
    }
    expect(fs.existsSync(nonPropDir)).toBe(false);
    const traces = fs.readdirSync(propDir);
    expect(traces.length).toBe(1);
    const traceFile = path.join(propDir, traces[0]);
    expect(fs.statSync(traceFile).mode & 0o077).toBe(0);
    const traceBody = fs.readFileSync(traceFile, 'utf8');
    expect(traceBody).not.toContain(secretVal);
    expect(chunks.join('')).not.toContain(secretVal);
  });
});
