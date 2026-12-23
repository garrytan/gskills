import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  classifyGbrainRefusal,
  classifyRunResult,
  computeRemoteConnectionId,
  connectionIdFromState,
  cursorKeyForConnection,
  deriveGbrainRootFromBin,
  formatUnavailableStderr,
  makeScriptRunner,
  normalizeGbrainFileArgs,
  redactSecretText,
  resolveGbrainBin,
  runGbrainCommand,
  sanitizeLauncherValue,
  scrubRemoteEnv,
  SKILL_EXIT_UNAVAILABLE,
} from '../../lib/gbrain-bin.mjs';
import { testDir } from '../install/helpers.mjs';

function makeExe(filePath, content = '#!/bin/sh\nexit 0\n') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

describe('lib/gbrain-bin.mjs', () => {
  test('a relative BUN_INSTALL never picks the gbrain in the current folder', () => {
    const root = testDir('gbrain-relative-bun');
    makeExe(path.join(root, 'elsewhere', 'toolchain', 'bin', 'gbrain'));
    const own = makeExe(path.join(root, '.bun', 'bin', 'gbrain'));
    const code = 'const { runGbrainCommand } = await import(' + JSON.stringify(path.resolve(import.meta.dir, '..', '..', 'lib', 'gbrain-bin.mjs')) + '); console.log(runGbrainCommand(["--version"], { state: null }).bin)';
    const found = spawnSync(process.execPath, ['-e', code], { cwd: path.join(root, 'elsewhere'), env: { HOME: root, PATH: '/usr/bin:/bin', BUN_INSTALL: 'toolchain' }, encoding: 'utf8' });
    expect(found.stdout.trim(), found.stderr).toBe(own);
  });

  test('resolution precedence: --gbrain-bin > --gbrain-root > GBRAIN_BIN > state.gbrain_bin > GBRAIN_ROOT > PATH > bunBin', () => {
    const root = testDir('gbrain-bin-order');
    const flagBin = makeExe(path.join(root, 'flag-root', 'bin', 'gbrain'));
    const rootFlagDir = path.join(root, 'root-flag');
    const rootFlagBin = makeExe(path.join(rootFlagDir, 'bin', 'gbrain'));
    const envBin = makeExe(path.join(root, 'env-root', 'bin', 'gbrain'));
    const stateRoot = path.join(root, 'state-root');
    const stateBin = makeExe(path.join(stateRoot, 'bin', 'gbrain'));
    fs.mkdirSync(path.join(stateRoot, '.gbrain'), { recursive: true });
    fs.writeFileSync(path.join(stateRoot, '.gbrain', 'harness-connection.json'), JSON.stringify({
      status: 'installed',
      mcp_url: 'https://brain.example.test/mcp',
      client_id: 'client-a',
    }));
    const envRootDir = path.join(root, 'env-root-dir');
    const envRootBin = makeExe(path.join(envRootDir, 'bin', 'gbrain'));
    const pathDir = path.join(root, 'path-bin');
    const pathBin = makeExe(path.join(pathDir, 'gbrain'));
    const bunDir = path.join(root, 'bun-bin');
    const bunBin = makeExe(path.join(bunDir, 'gbrain'));

    const state = { install_profile: 'remote', gbrain_bin: stateBin, gbrain_root: stateRoot };
    const env = { HOME: root, PATH: pathDir, GBRAIN_BIN: envBin, GBRAIN_ROOT: envRootDir };

    expect(resolveGbrainBin({ gbrainBin: flagBin, gbrainRoot: rootFlagDir, state, env, bunBin: bunDir })).toMatchObject({ ok: true, bin: flagBin, source: 'flag' });
    expect(resolveGbrainBin({ gbrainRoot: rootFlagDir, state, env, bunBin: bunDir })).toMatchObject({ ok: true, bin: rootFlagBin, source: 'root-flag' });
    expect(resolveGbrainBin({ state, env, bunBin: bunDir })).toMatchObject({ ok: true, bin: envBin, source: 'env' });
    expect(resolveGbrainBin({ state, env: { HOME: root, PATH: pathDir, GBRAIN_ROOT: envRootDir }, bunBin: bunDir })).toMatchObject({
      ok: true,
      bin: stateBin,
      source: 'state',
      gbrainRoot: stateRoot,
    });
    expect(resolveGbrainBin({ state: null, env: { HOME: root, PATH: pathDir, GBRAIN_ROOT: envRootDir }, bunBin: bunDir })).toMatchObject({
      ok: true,
      bin: envRootBin,
      source: 'root-env',
    });
    expect(resolveGbrainBin({ state: null, env: { HOME: root, PATH: pathDir }, bunBin: bunDir })).toMatchObject({
      ok: true,
      bin: pathBin,
      source: 'path',
    });
    expect(resolveGbrainBin({ state: null, env: { HOME: root, PATH: '' }, bunBin: bunDir })).toMatchObject({
      ok: true,
      bin: bunBin,
      source: 'bun-bin',
    });
  });

  test('fails closed on missing explicit override or missing persisted remote state.gbrain_bin even with decoy on PATH', () => {
    const root = testDir('gbrain-bin-fail-closed');
    const decoyDir = path.join(root, 'decoy');
    makeExe(path.join(decoyDir, 'gbrain'));
    const missing = path.join(root, 'vanished', 'bin', 'gbrain');

    // Explicit --gbrain-bin missing -> fail closed
    const rFlag = resolveGbrainBin({ gbrainBin: missing, env: { HOME: root, PATH: decoyDir } });
    expect(rFlag.ok).toBe(false);
    expect(rFlag.code).toBe('GSKILLS_USAGE');
    expect(rFlag.exitCode).toBe(SKILL_EXIT_UNAVAILABLE);

    // Explicit GBRAIN_BIN missing -> fail closed (never falls through to PATH decoy)
    const rEnv = resolveGbrainBin({ env: { HOME: root, PATH: decoyDir, GBRAIN_BIN: missing } });
    expect(rEnv.ok).toBe(false);
    expect(rEnv.code).toBe('GSKILLS_USAGE');
    expect(rEnv.exitCode).toBe(SKILL_EXIT_UNAVAILABLE);

    // Persisted state.gbrain_bin vanished -> fail closed (never silently switches to PATH decoy)
    const rState = resolveGbrainBin({
      state: { install_profile: 'remote', gbrain_bin: missing, gbrain_root: path.join(root, 'vanished') },
      env: { HOME: root, PATH: decoyDir },
    });
    expect(rState.ok).toBe(false);
    expect(rState.code).toBe('GSKILLS_REMOTE_LAUNCHER_BROKEN');
    expect(rState.missingPath).toBe(missing);
    expect(rState.fix).toContain('gbrain connect');

    // Explicit --gbrain-bin recovers cleanly when persisted state.gbrain_bin vanished (Round-2 Note #3)
    const freshBin = makeExe(path.join(root, 'fresh', 'bin', 'gbrain'));
    const rRecover = resolveGbrainBin({
      gbrainBin: freshBin,
      state: { install_profile: 'remote', gbrain_bin: missing, gbrain_root: path.join(root, 'vanished') },
      env: { HOME: root, PATH: decoyDir },
    });
    expect(rRecover).toMatchObject({ ok: true, bin: freshBin, source: 'flag' });
  });

  test('derives gbrainRoot from <root>/bin/gbrain and namespaces cursors by remote connection identity', () => {
    const root = testDir('gbrain-bin-cursor');
    const brainRoot = path.join(root, 'managed-brain');
    const bin = makeExe(path.join(brainRoot, 'bin', 'gbrain'));
    fs.mkdirSync(path.join(brainRoot, '.gbrain'), { recursive: true });
    fs.writeFileSync(path.join(brainRoot, '.gbrain', 'harness-connection.json'), JSON.stringify({
      status: 'installed',
      mcp_url: 'https://brain.example.test/mcp',
      client_id: 'principal-1',
    }));

    expect(deriveGbrainRootFromBin(bin)).toBe(brainRoot);

    const id1 = computeRemoteConnectionId({ mcpUrl: 'https://brain.example.test/mcp', clientId: 'principal-1' });
    const idSamePrincipalRotatedSecret = computeRemoteConnectionId({ mcpUrl: 'https://brain.example.test/mcp', clientId: 'principal-1' });
    const idReplacedPrincipal = computeRemoteConnectionId({ mcpUrl: 'https://brain.example.test/mcp', clientId: 'principal-2' });
    expect(id1).toBe(idSamePrincipalRotatedSecret);
    expect(id1).not.toBe(idReplacedPrincipal);

    const st1 = { install_profile: 'remote', gbrain_bin: bin, gbrain_root: brainRoot };
    expect(connectionIdFromState(st1, { HOME: root })).toBe(id1);
    const key1 = cursorKeyForConnection('catch-up.json', st1, { HOME: root });
    expect(key1).toBe('catch-up.' + id1.slice(0, 16) + '.json');

    const st2 = { install_profile: 'remote', remote_connection_id: idReplacedPrincipal };
    const key2 = cursorKeyForConnection('catch-up.json', st2, { HOME: root });
    expect(key2).not.toBe(key1);
    expect(cursorKeyForConnection('catch-up.json', { install_profile: 'gbrain' }, { HOME: root })).toBe('catch-up.json');
  });

  test('scrubs secrets and normalizes GBrain refusal envelopes to exit 4', () => {
    const synthUrl = 'https://' + 'user' + ':' + 'supersecret' + '@localhost/mcp?' + 'token' + '=' + 'abc123def';
    const synthJwt = 'eyJ' + 'hbGciOiJIUzI1NiJ9';
    const scrubbed = sanitizeLauncherValue(synthUrl + '\nBearer ' + synthJwt);
    expect(scrubbed).not.toContain('supersecret');
    expect(scrubbed).not.toContain('abc123def');
    expect(scrubbed).not.toContain(synthJwt);
    expect(scrubbed).not.toContain('\n');
    expect(redactSecretText('client_' + 'secret' + '=' + 'my_top_secret_val')).toContain('[REDACTED]');
    // JSON-quoted credentials, Basic auth, and single-segment token@ URLs must all redact cleanly
    const jsonCreds = redactSecretText(JSON.stringify({
      ['access' + '_token']: 'eyJ_' + 'secret_access_123456',
      ['refresh' + '_token']: 'rt_' + 'secret_refresh_123456',
      ['client' + '_secret']: 'cs_' + 'secret_value_123456',
    }));
    expect(jsonCreds).not.toContain('eyJ_' + 'secret_access_123456');
    expect(jsonCreds).not.toContain('rt_' + 'secret_refresh_123456');
    expect(jsonCreds).not.toContain('cs_' + 'secret_value_123456');
    const basicAuth = redactSecretText('Authorization: Basic ' + 'dXNlcjpwYXNzMTIzNDU=');
    expect(basicAuth).not.toContain('dXNlcjpwYXNzMTIzNDU=');
    const tokenUrl = redactSecretText('https://' + 'tok_secret_value_999' + '@localhost/mcp');
    expect(tokenUrl).not.toContain('tok_secret_value_999');
    // Query-string @ must NOT be misread as URL userinfo, and plain English auth-error words after Bearer/Basic/Token must remain intact & classify as auth
    expect(redactSecretText('https://localhost?handle=@acct')).toBe('https://localhost?handle=@acct');
    for (const msg of ['Bearer authentication failed', 'Basic authentication failed', 'Token unauthorized', 'Token invalid_token', 'Token token_expired']) {
      expect(redactSecretText(msg)).toBe(msg);
      const cls = classifyGbrainRefusal({ status: 1, stdout: '', stderr: msg });
      expect(cls.unavailable, msg).toBe(true);
      expect(cls.kind, msg).toBe('auth');
    }
    // Successful status 0 stdout mentioning error strings must NOT false-positive as unavailable
    const okDoc = classifyGbrainRefusal({
      status: 0,
      stdout: JSON.stringify({ ok: true, content: 'Docs mention requires_local_engine and gbrain runtime is missing.' }),
      stderr: '',
    });
    expect(okDoc.unavailable).toBe(false);

    const localOnly = classifyGbrainRefusal({
      status: 1,
      stdout: JSON.stringify({
        code: 'requires_local_engine',
        message: 'gbrain sync requires a local host engine',
        fix: { actor: 'host_admin', next: 'tell_user_to_run', argv: ['gbrain', 'sync'] },
      }),
    });
    expect(localOnly).toMatchObject({
      unavailable: true,
      exitCode: SKILL_EXIT_UNAVAILABLE,
      kind: 'requires_local_engine',
      actor: 'host_admin',
      next: 'tell_user_to_run',
    });
    expect(formatUnavailableStderr(localOnly)).toContain('gbrain sync');

    const staleWaiting = classifyGbrainRefusal({
      status: 0,
      stdout: JSON.stringify({
        ok: false,
        status: 'stale',
        text: 'open loops index is stale',
        next_action: { command: 'gbrain sync' },
      }),
    });
    expect(staleWaiting).toMatchObject({
      unavailable: true,
      exitCode: SKILL_EXIT_UNAVAILABLE,
      kind: 'stale',
      code: 'waiting_stale',
    });

    const authErr = classifyGbrainRefusal({ status: 1, stderr: 'HTTP 401 Unauthorized Bearer secret_token_value_12345' });
    expect(authErr).toMatchObject({ unavailable: true, exitCode: SKILL_EXIT_UNAVAILABLE, kind: 'auth' });
    expect(formatUnavailableStderr(authErr)).not.toContain('secret_token_value_12345');

    const netErr = classifyGbrainRefusal({ status: 1, stderr: 'fetch failed: ECONNREFUSED 127.0.0.1:443' });
    expect(netErr).toMatchObject({ unavailable: true, exitCode: SKILL_EXIT_UNAVAILABLE, kind: 'unreachable' });

    const brokenRuntime = classifyGbrainRefusal({ status: 1, stderr: 'GBrain runtime is missing at /home/user/.bun/bin/gbrain' });
    expect(brokenRuntime).toMatchObject({ unavailable: true, exitCode: SKILL_EXIT_UNAVAILABLE, kind: 'launcher_broken' });

    // Fix 1: redactSecretText covers JSON token/id_token/secret, *_token/*_secret, non-HTTP URLs, and @ in passwords
    const extraJson = redactSecretText(JSON.stringify({
      ['tok' + 'en']: 'tok_' + 'raw_1234567890',
      ['id' + '_token']: 'id_' + 'raw_1234567890',
      ['sec' + 'ret']: 'sec_' + 'raw_1234567890',
      ['session' + '_token']: 'sess_' + 'raw_1234567890',
    }));
    expect(extraJson).not.toContain('tok_' + 'raw_1234567890');
    expect(extraJson).not.toContain('id_' + 'raw_1234567890');
    expect(extraJson).not.toContain('sec_' + 'raw_1234567890');
    expect(extraJson).not.toContain('sess_' + 'raw_1234567890');
    expect(redactSecretText('postgres://' + 'dbuser' + ':' + 'supersecret' + '@' + 'db.example.test:5432/gbrain')).not.toContain('supersecret');
    expect(redactSecretText('wss://' + 'wsuser' + ':' + 'wssecret' + '@' + 'brain.example.test/mcp')).not.toContain('wssecret');
    expect(redactSecretText('https://' + 'user' + ':' + 'p@ssword123' + '@' + 'brain.example.test/mcp')).toBe('https://[REDACTED]@brain.example.test/mcp');

    // Fix 1b: relinkFix preserves $& and $' in root path literally
    const dollarRoot = resolveGbrainBin({ gbrainRoot: '/tmp/foo-$&-bar', env: {} });
    expect(dollarRoot.ok).toBe(false);
    expect(dollarRoot.fix).toContain('/tmp/foo-$&-bar');
    expect(dollarRoot.fix).not.toContain('<GBRAIN_ROOT>');

    // Fix 5: classifyGbrainRefusal classifies EACCES/ENOEXEC/EPERM/126, generic spawn error, and signals as unavailable (never exit 0)
    for (const errCode of ['EACCES', 'ENOEXEC', 'EPERM']) {
      const cls = classifyGbrainRefusal({ status: null, error: Object.assign(new Error(errCode), { code: errCode }) });
      expect(cls).toMatchObject({ unavailable: true, exitCode: SKILL_EXIT_UNAVAILABLE, kind: 'launcher_broken' });
    }
    expect(classifyGbrainRefusal({ status: 126 })).toMatchObject({ unavailable: true, exitCode: SKILL_EXIT_UNAVAILABLE, kind: 'launcher_broken' });
    expect(classifyGbrainRefusal({ status: null, signal: 'SIGKILL' })).toMatchObject({ unavailable: true, exitCode: SKILL_EXIT_UNAVAILABLE, kind: 'launcher_broken', code: 'signal_sigkill' });
    // Bare numbers (counts/IDs/paths) do NOT false-positive as auth or unreachable
    expect(classifyGbrainRefusal({ status: 1, stderr: 'processed 401 items on port 502' }).unavailable).toBe(false);

    // Structured non-refusal codes (page_not_found/not_found/invalid_argument/validation_error) and plain not-found slug messages do NOT misclassify as auth/unreachable
    expect(classifyGbrainRefusal({
      status: 1,
      stdout: JSON.stringify({ code: 'page_not_found', message: 'Page meetings/unauthorized-access-review not found' }),
    })).toMatchObject({ unavailable: false, code: 'page_not_found' });
    expect(classifyGbrainRefusal({
      status: 1,
      stdout: JSON.stringify({ code: 'not_found', message: 'calendar/unreachable-host-check' }),
    })).toMatchObject({ unavailable: false, code: 'not_found' });
    expect(classifyGbrainRefusal({
      status: 1,
      stderr: 'Error: page meetings/service-unreachable-check not found',
    })).toMatchObject({ unavailable: false });

    // PR 2 hardening: bare JWTs and hyphenated secret tokens are redacted
    const sampleJwt = 'eyJ' + 'hbGciOiJIUzI1NiJ9.' + 'eyJzdWIiOiJ1c2VyMSJ9.' + 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const skProj = 'sk-' + 'proj-abcdef1234567890';
    const skAnt = 'sk-' + 'ant-api03-abcdef123456';
    const slackTok = 'xox' + 'b-' + '123456789012-abcdefghij';
    const gitlabTok = 'glpat-' + 'abcdef1234567890';
    const mixedOut = redactSecretText('failed auth: ' + sampleJwt + ' ' + skProj + ' ' + skAnt + ' ' + slackTok + ' ' + gitlabTok + ' ok-path=/home/user/skills');
    expect(mixedOut).not.toContain('SflKxwRJSMeKKF2');
    expect(mixedOut).not.toContain('abcdef1234567890');
    expect(mixedOut).not.toContain('ant-api03-abcdef123456');
    expect(mixedOut).not.toContain('123456789012-abcdefghij');
    expect(mixedOut).toContain('ok-path=/home/user/skills');
  });

  test('normalizeGbrainFileArgs, scrubRemoteEnv, runGbrainCommand, and makeScriptRunner enforce isolation and exit-4 normalization', () => {
    const root = testDir('gbrain-bin-runner');
    const brainRoot = path.join(root, 'remote-root');
    const traceFile = path.join(root, 'trace.jsonl');
    fs.mkdirSync(path.join(brainRoot, '.gbrain'), { recursive: true });
    fs.writeFileSync(path.join(brainRoot, '.gbrain', 'harness-connection.json'), JSON.stringify({
      status: 'installed',
      mcp_url: 'https://brain.example.test/mcp',
      client_id: 'runner-client',
    }));
    const bin = makeExe(
      path.join(brainRoot, 'bin', 'gbrain'),
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const args = process.argv.slice(2);',
        'fs.appendFileSync(' + JSON.stringify(traceFile) + ', JSON.stringify({ args, hasDb: Object.hasOwn(process.env, "DATABASE_URL"), hasGbDb: Object.hasOwn(process.env, "GBRAIN_DATABASE_URL"), hasDirect: Object.hasOwn(process.env, "GBRAIN_DIRECT_DATABASE_URL") }) + String.fromCharCode(10));',
        'if (args[0] === "sync") { console.log(JSON.stringify({ code: "requires_local_engine", message: "sync needs host", fix: { actor: "host_admin", argv: ["gbrain", "sync"] } })); process.exit(1); }',
        'console.log(JSON.stringify({ ok: true, args }));',
      ].join('\n') + '\n',
    );

    // Relative --file / --edits-file resolved to absolute paths for put/append/edit; '-' preserved
    const baseCwd = path.join(root, 'work');
    fs.mkdirSync(baseCwd, { recursive: true });
    expect(normalizeGbrainFileArgs(['put', 'notes/a', '--file', 'draft.md'], baseCwd)).toEqual(['put', 'notes/a', '--file', path.join(baseCwd, 'draft.md')]);
    expect(normalizeGbrainFileArgs(['append', 'notes/a', '--file=part.md'], baseCwd)).toEqual(['append', 'notes/a', '--file=' + path.join(baseCwd, 'part.md')]);
    expect(normalizeGbrainFileArgs(['edit', 'notes/a', '--edits-file', 'edits.json'], baseCwd)).toEqual(['edit', 'notes/a', '--edits-file', path.join(baseCwd, 'edits.json')]);
    expect(normalizeGbrainFileArgs(['put', 'notes/a', '--file', '-'], baseCwd)).toEqual(['put', 'notes/a', '--file', '-']);
    expect(normalizeGbrainFileArgs(['get', 'notes/a', '--file', 'unchanged.md'], baseCwd)).toEqual(['get', 'notes/a', '--file', 'unchanged.md']);

    // scrubRemoteEnv drops DB URLs while keeping non-DB vars
    const scrubbed = scrubRemoteEnv({ PATH: '/usr/bin', DATABASE_URL: 'x', GBRAIN_DATABASE_URL: 'y', GBRAIN_DIRECT_DATABASE_URL: 'z', OTHER: '1' });
    expect(scrubbed).toEqual({ PATH: '/usr/bin', OTHER: '1' });

    // runGbrainCommand strips DB sentinels in remote mode and resolves relative --file paths
    const env = {
      HOME: root,
      PATH: process.env.PATH,
      GBRAIN_BIN: bin,
      DATABASE_URL: 'postgres://sentinel-a',
      GBRAIN_DATABASE_URL: 'postgres://sentinel-b',
      GBRAIN_DIRECT_DATABASE_URL: 'postgres://sentinel-c',
    };
    const okRun = runGbrainCommand(['put', 'notes/test', '--file', 'local.md'], { env, cwd: baseCwd });
    expect(okRun.code).toBe(0);
    expect(okRun.refusal.unavailable).toBe(false);

    const refusedRun = makeScriptRunner({ env })('gbrain', ['sync']);
    expect(refusedRun.code).toBe(1);
    expect(classifyRunResult(refusedRun)).toMatchObject({
      unavailable: true,
      exitCode: SKILL_EXIT_UNAVAILABLE,
      kind: 'requires_local_engine',
      actor: 'host_admin',
    });

    const traces = fs.readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(traces[0].args).toEqual(['put', 'notes/test', '--file', path.join(baseCwd, 'local.md')]);
    expect(traces[0].hasDb).toBe(false);
    expect(traces[0].hasGbDb).toBe(false);
    expect(traces[0].hasDirect).toBe(false);

    // Timeout exit code 124 classifies as unreachable
    expect(classifyRunResult({ code: 124, out: '', err: '' })).toMatchObject({
      unavailable: true,
      exitCode: SKILL_EXIT_UNAVAILABLE,
      kind: 'unreachable',
      code: 'timeout',
    });
  });

  test('connectionIdFromState preserves persisted live remote_connection_id when GBRAIN_BIN matches bound launcher, and derives new ID only on actual override', () => {
    const root = testDir('gbrain-bin-rotated-principal');
    const boundRoot = path.join(root, 'bound-root');
    const overrideRoot = path.join(root, 'override-root');
    fs.mkdirSync(path.join(boundRoot, '.gbrain'), { recursive: true });
    fs.mkdirSync(path.join(overrideRoot, '.gbrain'), { recursive: true });
    const boundBin = makeExe(path.join(boundRoot, 'bin', 'gbrain'));
    const overrideBin = makeExe(path.join(overrideRoot, 'bin', 'gbrain'));
    const localBin = makeExe(path.join(root, 'local-bin', 'gbrain'));

    // Stale harness-connection.json still carries principal A, while live whoami rotated to principal B in state.json
    fs.writeFileSync(path.join(boundRoot, '.gbrain', 'harness-connection.json'), JSON.stringify({
      status: 'installed',
      mcp_url: 'https://brain.example.test/mcp',
      client_id: 'principal-a',
    }));
    fs.writeFileSync(path.join(overrideRoot, '.gbrain', 'harness-connection.json'), JSON.stringify({
      status: 'installed',
      mcp_url: 'https://other.example.test/mcp',
      client_id: 'principal-c',
    }));

    const liveB = computeRemoteConnectionId({ mcpUrl: 'https://brain.example.test/mcp', clientId: 'principal-b' });
    const staleA = computeRemoteConnectionId({ mcpUrl: 'https://brain.example.test/mcp', clientId: 'principal-a' });
    const overrideC = computeRemoteConnectionId({ mcpUrl: 'https://other.example.test/mcp', clientId: 'principal-c' });
    const state = {
      install_profile: 'remote',
      gbrain_bin: boundBin,
      gbrain_root: boundRoot,
      remote_connection_id: liveB,
      remote_receipt_id: staleA,
    };

    // GBRAIN_BIN matching the bound launcher preserves liveB while disk receipt still equals remote_receipt_id
    expect(connectionIdFromState(state, { HOME: root, GBRAIN_BIN: boundBin })).toBe(liveB);
    expect(connectionIdFromState(state, { HOME: root, GBRAIN_BIN: boundBin })).not.toBe(staleA);

    // Explicit GBRAIN_BIN overriding to another remote launcher derives that override's connection ID
    expect(connectionIdFromState(state, { HOME: root, GBRAIN_BIN: overrideBin })).toBe(overrideC);

    // Explicit GBRAIN_BIN + GBRAIN_ROOT overriding to another root matches resolveGbrainBin precedence (GBRAIN_ROOT wins)
    expect(connectionIdFromState(state, { HOME: root, GBRAIN_BIN: boundBin, GBRAIN_ROOT: overrideRoot })).toBe(overrideC);

    // Explicit GBRAIN_BIN overriding to an unlinked local binary without GBRAIN_ROOT returns null instead of leaking bound state's ID
    expect(connectionIdFromState(state, { HOME: root, GBRAIN_BIN: localBin })).toBeNull();

    // Wrapper script GBRAIN_BIN paired with GBRAIN_ROOT matching the bound root preserves persisted liveB
    expect(connectionIdFromState(state, { HOME: root, GBRAIN_BIN: localBin, GBRAIN_ROOT: boundRoot })).toBe(liveB);

    // Unbound PATH remote launcher derives its harness-connection.json ID (parity with resolveGbrainBin)
    expect(connectionIdFromState({}, { HOME: root, PATH: path.dirname(overrideBin) })).toBe(overrideC);

    // In-place principal rotation on disk (harness-connection.json diverges from state.remote_receipt_id) switches cursor ID immediately
    const rotatedD = computeRemoteConnectionId({ mcpUrl: 'https://brain.example.test/mcp', clientId: 'principal-d' });
    fs.writeFileSync(path.join(boundRoot, '.gbrain', 'harness-connection.json'), JSON.stringify({
      status: 'installed',
      mcp_url: 'https://brain.example.test/mcp',
      client_id: 'principal-d',
    }));
    expect(connectionIdFromState(state, { HOME: root })).toBe(rotatedD);
    expect(connectionIdFromState(state, { HOME: root, GBRAIN_BIN: boundBin })).toBe(rotatedD);

    // Explicit local GBRAIN_BIN override over a remote state.json preserves DATABASE_URL (not treated as remote)
    const dbProbeBin = makeExe(
      path.join(root, 'local-probe', 'gbrain'),
      '#!/usr/bin/env node\nconsole.log(JSON.stringify({ hasDb: Object.hasOwn(process.env, "DATABASE_URL") }));\n',
    );
    const localOverrideRun = runGbrainCommand(['status'], {
      state,
      env: { HOME: root, PATH: process.env.PATH, GBRAIN_BIN: dbProbeBin, DATABASE_URL: 'postgres://' + 'local' + ':' + 'pass' + '@' + 'localhost/db' },
    });
    expect(localOverrideRun.code).toBe(0);
    expect(JSON.parse(localOverrideRun.out).hasDb).toBe(true);
  });

  test('a relative PATH entry resolves to an absolute gbrain path so runGbrain still finds it from root', () => {
    const root = testDir('gbrain-relative-path');
    const workDir = path.join(root, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const work = fs.realpathSync(workDir);
    const bin = makeExe(path.join(work, 'toolchain', 'bin', 'gbrain'), '#!/bin/sh\necho "gbrain 0.60.881.0"\n');
    const gbMod = path.resolve(import.meta.dir, '..', '..', 'lib', 'gbrain-bin.mjs');
    const utilMod = path.resolve(import.meta.dir, '..', '..', 'lib', 'install', 'util.mjs');
    const code = [
      'const { resolveGbrainBin } = await import(' + JSON.stringify(gbMod) + ');',
      'const { runGbrain } = await import(' + JSON.stringify(utilMod) + ');',
      'const res = resolveGbrainBin({ state: null });',
      'const probe = res.ok ? runGbrain(res.bin, ["--version"]) : null;',
      'console.log(JSON.stringify({ ok: res.ok, source: res.source, bin: res.bin, status: probe?.status, out: probe?.stdout?.trim() }));',
    ].join(' ');
    const r = spawnSync(process.execPath, ['-e', code], {
      cwd: work,
      encoding: 'utf8',
      env: { HOME: root, PATH: './toolchain/bin:' + path.dirname(process.execPath) + ':/usr/bin:/bin' },
    });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout.trim());
    expect(out.ok).toBe(true);
    expect(out.source).toBe('path');
    expect(path.isAbsolute(out.bin)).toBe(true);
    expect(out.bin).toBe(path.resolve(bin));
    expect(out.status).toBe(0);
    expect(out.out).toContain('0.60.881.0');
  });
});
