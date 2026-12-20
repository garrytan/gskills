import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildSkillIndex,
  lessonsTenantVaultDir,
  lessonVaultCatalogName,
  revocationsPath,
  scopeBindingsPath,
} from '../../lib/core/resolver.js';
import { renderPinned, renderSessionStart } from '../../hooks/render.mjs';
import { renderOpenclawPluginFiles } from '../../lib/install/openclaw-plugin.mjs';
import { doctor, writeReceipt } from '../../lib/install/receipt.mjs';
import { gskillsPaths, sha256 } from '../../lib/install/util.mjs';
import { jsonError, REPO, run, testDir } from './helpers.mjs';

setDefaultTimeout(30000);

const CLI = path.join(REPO, 'lib', 'install', 'cli.mjs');
const BUNDLE_DIR = path.join(REPO, 'lib', 'core');

function makeCliEnv(root) {
  const home = path.join(root, 'home');
  const gskillsHome = path.join(home, '.gskills');
  fs.mkdirSync(gskillsHome, { recursive: true });
  return {
    home,
    gskillsHome,
    env: {
      ...process.env,
      HOME: home,
      GSKILLS_HOME: gskillsHome,
      GSKILLS_STATE_ROOT: gskillsHome,
    },
  };
}

function makeSourceRepo(root) {
  const repo = path.join(root, 'source-repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"synthetic-payments-svc","version":"1.0.0"}\n', 'utf8');
  fs.writeFileSync(
    path.join(repo, 'src', 'handler.js'),
    'export function reconcileLedgerEntries(records) { return records.length; }\n',
    'utf8',
  );
  return repo;
}

function makeCleanLessonDir(root, id = 'webhook-replay-guard') {
  const dir = path.join(root, 'drafts', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    [
      '---',
      'name: ' + id,
      'description: "Deduplicate replayed webhook deliveries using atomic idempotency keys."',
      'when_to_use: "When handling webhook replay deduplication or idempotent event ingestion."',
      '---',
      '',
      '# Webhook Replay Guard',
      '',
      'Always verify the request HMAC signature against the raw body before JSON parsing.',
      'Persist the delivery idempotency key inside the same database transaction as the state write.',
      '',
    ].join('\n'),
    'utf8',
  );
  return dir;
}

function makePublicSkill(skillsDir, id = 'qr-code') {
  const dir = path.join(skillsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    [
      '---',
      'name: ' + id,
      'description: "Generate a QR code PNG or SVG for any URL or text payload."',
      'when_to_use: "When the user asks to generate a QR code for a URL or text."',
      '---',
      '',
      '# QR Code',
      '',
      'Generate a QR code for the requested URL or text payload.',
      '',
    ].join('\n'),
    'utf8',
  );
  return dir;
}

function runCli(args, env, cwd = REPO) {
  return run(process.execPath, [CLI, ...args], env, { cwd });
}

describe('gskills lesson operator lifecycle, OpenClaw vault mediation, Surface 6, and doctor', () => {
  test('full CLI lifecycle: vet -> admit --tenant --index -> bind -> status -> read -> revoke/unrevoke/refresh -> kill switch -> unbind', () => {
    const root = testDir('lesson-ops-cli');
    const { gskillsHome, env } = makeCliEnv(root);
    const sourceRepo = makeSourceRepo(root);
    const targetRepo = path.join(root, 'tenant-acme-repo');
    const unboundRepo = path.join(root, 'unbound-repo');
    fs.mkdirSync(targetRepo, { recursive: true });
    fs.mkdirSync(unboundRepo, { recursive: true });
    fs.writeFileSync(path.join(targetRepo, 'package.json'), '{"name":"acme-checkout"}\n', 'utf8');
    const draftDir = makeCleanLessonDir(root, 'webhook-replay-guard');

    // 1. Vet & stage inertly
    const rVet = runCli([
      'lesson', 'vet', draftDir,
      '--repo', sourceRepo,
      '--visibility', 'scoped',
      '--allow-tenant', 'acme',
      '--requires', 'node',
      '--invariant', 'Verify HMAC signatures on raw bytes before parsing webhook payloads.',
      '--counterexample', 'Do not apply to internal cron jobs without webhook signatures.',
      '--do-not-use-when', 'Internal batch scripts without external HTTP webhooks.',
      '--json',
    ], env);
    expect(rVet.status, rVet.out).toBe(0);
    const vetDoc = JSON.parse(rVet.stdout.trim());
    expect(vetDoc.status).toBe('staged');
    expect(vetDoc.lesson_id).toBe('webhook-replay-guard');

    // 2. Admit to wrong tenant fails closed (side: none)
    const rBadTenant = runCli([
      'lesson', 'admit', vetDoc.staged_dir,
      '--tenant', 'beta',
      '--json',
    ], env);
    expect(rBadTenant.status).toBe(5);
    expect(jsonError(rBadTenant)?.code).toBe('GSKILLS_LESSON_SCOPE_UNBOUND');

    // 3. Admit to authorized tenant acme with --index (isolated vault, NEVER ~/.gskills/skills/)
    const rAdmit = runCli([
      'lesson', 'admit', vetDoc.staged_dir,
      '--tenant', 'acme',
      '--index',
      '--json',
    ], env);
    expect(rAdmit.status, rAdmit.out).toBe(0);
    const admitDoc = JSON.parse(rAdmit.stdout.trim());
    expect(admitDoc.status).toBe('admitted');
    expect(admitDoc.catalog).toBe(lessonVaultCatalogName('acme'));
    expect(admitDoc.vault_dir).toContain(path.join('lessons', 'vault', 'acme', 'webhook-replay-guard'));
    expect(fs.existsSync(path.join(gskillsHome, 'skills', 'webhook-replay-guard'))).toBe(false);

    // 4. Bind targetRepo to acme with --host-mediated (creates 0600 scope-bindings.json)
    const rBind = runCli([
      'lesson', 'bind', targetRepo,
      '--tenant', 'acme',
      '--repo-id', 'acme-checkout',
      '--host-mediated',
      '--json',
    ], env);
    expect(rBind.status, rBind.out).toBe(0);
    const bindDoc = JSON.parse(rBind.stdout.trim());
    expect(bindDoc.status).toBe('bound');
    expect(bindDoc.detected_runtime_tags).toContain('node');
    expect(fs.statSync(scopeBindingsPath(gskillsHome)).mode & 0o777).toBe(0o600);

    // 5. Status reports healthy revocations + active binding
    const rStatus = runCli(['lesson', 'status', '--cwd', targetRepo, '--json'], env);
    expect(rStatus.status, rStatus.out).toBe(0);
    const statusDoc = JSON.parse(rStatus.stdout.trim());
    expect(statusDoc.revocations.status).toBe('ok');
    expect(statusDoc.problems).toEqual([]);
    expect(statusDoc.workspace_scope.status).toBe('bound');
    expect(statusDoc.workspace_scope.tenant_id).toBe('acme');

    // 6. Read from bound repo succeeds with rev + content_sha256; unbound repo fails closed
    const rReadOk = runCli(['lesson', 'read', 'webhook-replay-guard', '--cwd', targetRepo, '--json'], env);
    expect(rReadOk.status, rReadOk.out).toBe(0);
    const readDoc = JSON.parse(rReadOk.stdout.trim());
    expect(readDoc.rev).toBe(admitDoc.rev);
    expect(readDoc.content_sha256).toBe(admitDoc.content_sha256);
    expect(readDoc.content).toContain('Verify the request HMAC signature'.slice(11));

    const rReadUnbound = runCli(['lesson', 'read', 'webhook-replay-guard', '--cwd', unboundRepo, '--json'], env);
    expect(rReadUnbound.status).toBe(5);
    expect(jsonError(rReadUnbound)?.code).toBe('GSKILLS_LESSON_SCOPE_UNBOUND');

    // 7. Short ambiguous --rev prefix (< 8 hex chars) fails closed with GSKILLS_LESSON_AMBIGUOUS_REV
    const rAmbig = runCli(['lesson', 'revoke', 'webhook-replay-guard', '--rev', 'abcd', '--json'], env);
    expect(rAmbig.status).toBe(2);
    expect(jsonError(rAmbig)?.code).toBe('GSKILLS_LESSON_AMBIGUOUS_REV');

    // 8. Revoke immediately blocks read; unrevoke restores; refresh-revocations updates TTL
    const rRevoke = runCli(['lesson', 'revoke', 'webhook-replay-guard', '--rev', admitDoc.rev, '--reason', 'regression-check', '--json'], env);
    expect(rRevoke.status, rRevoke.out).toBe(0);
    const revokeDoc = JSON.parse(rRevoke.stdout.trim());
    expect(revokeDoc.policy_gen).toBeGreaterThanOrEqual(2);

    const rReadRevoked = runCli(['lesson', 'read', 'webhook-replay-guard', '--cwd', targetRepo, '--json'], env);
    expect(rReadRevoked.status).toBe(7);
    expect(jsonError(rReadRevoked)?.code).toBe('GSKILLS_LESSON_UNAVAILABLE');

    const rUnrevoke = runCli(['lesson', 'unrevoke', 'webhook-replay-guard', '--rev', admitDoc.rev, '--json'], env);
    expect(rUnrevoke.status, rUnrevoke.out).toBe(0);

    const rRefresh = runCli(['lesson', 'refresh-revocations', '--max-age-s', '3600', '--json'], env);
    expect(rRefresh.status, rRefresh.out).toBe(0);
    expect(JSON.parse(rRefresh.stdout.trim()).max_age_s).toBe(3600);

    const rReadAfterUnrevoke = runCli(['lesson', 'read', 'webhook-replay-guard', '--cwd', targetRepo, '--json'], env);
    expect(rReadAfterUnrevoke.status, rReadAfterUnrevoke.out).toBe(0);

    // 9. GSKILLS_LESSONS=off kill switch blocks read while exiting cleanly
    const rKill = runCli(['lesson', 'read', 'webhook-replay-guard', '--cwd', targetRepo, '--json'], { ...env, GSKILLS_LESSONS: 'off' });
    expect(rKill.status).not.toBe(0);

    // 10. Unbind removes workspace binding
    const rUnbind = runCli(['lesson', 'bind', targetRepo, '--unbind', '--json'], env);
    expect(rUnbind.status, rUnbind.out).toBe(0);
    expect(JSON.parse(rUnbind.stdout.trim()).status).toBe('unbound');
  });

  test('OpenClaw plugin enforces OS-isolated vault mediation (not loadHint alone), compact rev/cite block, rev receipt, warm revocation, and MCP isError', async () => {
    const root = testDir('lesson-ops-openclaw');
    const { gskillsHome, env } = makeCliEnv(root);
    const sourceRepo = makeSourceRepo(root);
    const wsAcme = path.join(root, 'ws-acme');
    const skillsDir = path.join(gskillsHome, 'skills');
    const stateDir = path.join(root, 'openclaw-state');
    const pluginDir = path.join(root, 'plugin');
    fs.mkdirSync(wsAcme, { recursive: true });
    fs.mkdirSync(skillsDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(wsAcme, 'package.json'), '{"name":"acme-app"}\n', 'utf8');
    makePublicSkill(skillsDir, 'qr-code');

    // Index public openclaw-user catalog
    const rt = {
      hostId: 'gskills',
      hostVersion: '1.2.0',
      pathRouted: true,
      rebuildCommandPrefix: ['gskills'],
      allowedRebuildPrefixes: ['gskills'],
      paths: {
        stateRoot: gskillsHome,
        configFile: path.join(gskillsHome, 'config.json'),
        claudeUserSettings: path.join(gskillsHome, '.unused-claude'),
        claudeManagedSettings: [],
        claudeUserSkillsDir: path.join(gskillsHome, '.unused-claude-skills'),
        codexHooksFile: path.join(gskillsHome, '.unused-codex'),
        codexConfigFile: path.join(gskillsHome, '.unused-codex-cfg'),
      },
    };
    await buildSkillIndex({ catalog: 'openclaw-user', dirs: [skillsDir], scope: 'user' }, { runtime: rt, env });

    // Vet, admit (--index), and bind wsAcme
    const draftDir = makeCleanLessonDir(root, 'webhook-replay-guard');
    const vetDoc = JSON.parse(runCli([
      'lesson', 'vet', draftDir,
      '--repo', sourceRepo,
      '--visibility', 'scoped',
      '--allow-tenant', 'acme',
      '--requires', 'node',
      '--invariant', 'Verify HMAC signatures on raw bytes before parsing webhook payloads.',
      '--counterexample', 'Do not apply to internal cron jobs without webhook signatures.',
      '--do-not-use-when', 'Internal batch scripts without external HTTP webhooks.',
      '--json',
    ], env).stdout.trim());
    const admitDoc = JSON.parse(runCli(['lesson', 'admit', vetDoc.staged_dir, '--tenant', 'acme', '--index', '--json'], env).stdout.trim());
    expect(runCli(['lesson', 'bind', wsAcme, '--tenant', 'acme', '--host-mediated', '--json'], env).status).toBe(0);

    // Render linked plugin files and import live module
    const rendered = renderOpenclawPluginFiles({
      gskillsHome,
      skillsDir,
      stateRoot: gskillsHome,
      bundleDir: BUNDLE_DIR,
      bundleSha256: '0'.repeat(64),
      stateDir,
      configPath: path.join(stateDir, 'openclaw.json'),
      catalog: 'openclaw-user',
      gskillsVersion: '1.2.0',
    });
    for (const [name, text] of Object.entries(rendered)) {
      fs.writeFileSync(path.join(pluginDir, name), text, 'utf8');
    }
    const mod = await import(pathToFileURL(path.join(pluginDir, 'index.js')).href + '?t=' + Date.now());

    // A. Unrestricted agent (path_reads: 'any') -> OS isolation is FALSE, so vaulted lesson MUST BE DENIED even though binding had --host-mediated!
    const hUnrestricted = mod.createPluginHandlers({
      openclawConfig: { agents: { list: [{ id: 'open-agent', workspace: wsAcme }] } },
      env,
      preWarm: false,
    });
    try {
      const rOpenPrompt = await hUnrestricted.beforePromptBuild(
        { currentUserMessage: 'implement webhook replay deduplication idempotency keys' },
        { agentId: 'open-agent', workspaceDir: wsAcme, sessionId: 's-open', oneShotCliRun: true },
      );
      expect(rOpenPrompt?.appendContext ?? '').not.toContain('webhook-replay-guard');

      const rOpenRead = await hUnrestricted.executeGskillsRead(
        { id: 'webhook-replay-guard' },
        { agentId: 'open-agent', workspaceDir: wsAcme, sessionId: 's-open', oneShotCliRun: true },
      );
      expect(rOpenRead.isError).toBe(true);
      expect(rOpenRead.details.ok).toBe(false);
      expect(rOpenRead.details.side_effects).toBe('none');
      expect(rOpenRead.details.retry).toBe('none');
    } finally {
      await hUnrestricted.close();
    }

    // B0. Non-sandboxed workspaceOnly / read-denied agents still cannot establish OS vault isolation (fail closed)
    const vaultRoot = path.join(gskillsHome, 'lessons', 'vault');
    expect(mod.isVaultOsIsolated('ws-only', { agents: { list: [{ id: 'ws-only', workspace: wsAcme, tools: { fs: { workspaceOnly: true } } }] } }, { workspaceDir: wsAcme }, vaultRoot)).toBe(false);
    expect(mod.isVaultOsIsolated('read-deny', { agents: { list: [{ id: 'read-deny', workspace: wsAcme, tools: { deny: ['read'] } }] } }, { workspaceDir: wsAcme }, vaultRoot)).toBe(false);
    expect(mod.isVaultOsIsolated('sb-host-bind', { agents: { list: [{ id: 'sb-host-bind', workspace: wsAcme, sandbox: { mode: 'all', docker: { binds: [gskillsHome + ':/mnt/gskills:ro'] } } }] } }, { workspaceDir: wsAcme }, vaultRoot)).toBe(false);
    expect(mod.isVaultOsIsolated('sb-host-ws', { agents: { list: [{ id: 'sb-host-ws', workspace: wsAcme, sandbox: { mode: 'all', workspaceAccess: 'host' } }] } }, { workspaceDir: wsAcme }, vaultRoot)).toBe(false);
    expect(mod.isVaultOsIsolated('iso-agent', { agents: { list: [{ id: 'iso-agent', workspace: wsAcme, sandbox: { mode: 'all' } }] } }, { workspaceDir: wsAcme }, vaultRoot)).toBe(true);

    const hWsOnly = mod.createPluginHandlers({
      openclawConfig: {
        agents: {
          list: [{ id: 'ws-only', workspace: wsAcme, tools: { fs: { workspaceOnly: true } } }],
        },
      },
      env,
      preWarm: false,
    });
    try {
      const rWsPrompt = await hWsOnly.beforePromptBuild(
        { currentUserMessage: 'implement webhook replay deduplication idempotency keys' },
        { agentId: 'ws-only', workspaceDir: wsAcme, sessionId: 's-ws-only', oneShotCliRun: true },
      );
      expect(rWsPrompt?.appendContext ?? '').not.toContain('webhook-replay-guard');
      const rWsRead = await hWsOnly.executeGskillsRead(
        { id: 'webhook-replay-guard' },
        { agentId: 'ws-only', workspaceDir: wsAcme, sessionId: 's-ws-only', oneShotCliRun: true },
      );
      expect(rWsRead.isError).toBe(true);
      expect(rWsRead.details.side_effects).toBe('none');
      expect(rWsRead.details.retry).toBe('none');
    } finally {
      await hWsOnly.close();
    }

    // B. Verified OS-sandboxed agent (sandbox.mode: 'all', vault outside wsAcme) -> vaulted lesson resolves & reads cleanly!
    const hIsolated = mod.createPluginHandlers({
      openclawConfig: {
        agents: {
          list: [{ id: 'iso-agent', workspace: wsAcme, sandbox: { mode: 'all' } }],
        },
      },
      env,
      preWarm: false,
    });
    try {
      await hIsolated.client.selfTest('make a QR code', { deadlineMs: 2000 });
      const rIsoPrompt = await hIsolated.beforePromptBuild(
        { currentUserMessage: 'implement webhook replay deduplication idempotency keys' },
        { agentId: 'iso-agent', workspaceDir: wsAcme, sessionId: 's-iso-1', oneShotCliRun: true },
      );
      expect(rIsoPrompt?.appendContext).toBeTruthy();
      expect(rIsoPrompt.appendContext).toContain('webhook-replay-guard');
      expect(rIsoPrompt.appendContext).toContain('rev: "' + admitDoc.rev + '"');
      expect(rIsoPrompt.appendContext).toContain('Cite id@rev if applied.');
      expect(rIsoPrompt.appendContext).not.toContain(lessonsTenantVaultDir(gskillsHome, 'acme'));

      const rIsoRead = await hIsolated.executeGskillsRead(
        { id: 'webhook-replay-guard' },
        { agentId: 'iso-agent', workspaceDir: wsAcme, sessionId: 's-iso-1', oneShotCliRun: true },
      );
      expect(rIsoRead.details.ok).toBe(true);
      expect(rIsoRead.details.rev).toBe(admitDoc.rev);
      expect(rIsoRead.details.content_sha256).toBe(admitDoc.content_sha256);
      expect(rIsoRead.content[0].text).toContain('HMAC signature');

      // Warm next-turn revocation via CLI immediately takes effect on SAME live handler!
      expect(runCli(['lesson', 'revoke', 'webhook-replay-guard', '--json'], env).status).toBe(0);
      const rIsoAfterRevoke = await hIsolated.beforePromptBuild(
        { currentUserMessage: 'implement webhook replay deduplication idempotency keys' },
        { agentId: 'iso-agent', workspaceDir: wsAcme, sessionId: 's-iso-2', oneShotCliRun: true },
      );
      expect(rIsoAfterRevoke?.appendContext ?? '').not.toContain('webhook-replay-guard');

      const rIsoReadRevoked = await hIsolated.executeGskillsRead(
        { id: 'webhook-replay-guard' },
        { agentId: 'iso-agent', workspaceDir: wsAcme, sessionId: 's-iso-2', oneShotCliRun: true },
      );
      expect(rIsoReadRevoked.isError).toBe(true);
      expect(rIsoReadRevoked.details.ok).toBe(false);
      expect(rIsoReadRevoked.details.side_effects).toBe('none');
      expect(rIsoReadRevoked.details.retry).toBe('none');

      // Public skills remain 100% available even while a lesson is revoked!
      const rPub = await hIsolated.beforePromptBuild(
        { currentUserMessage: 'generate a QR code for https://example.com' },
        { agentId: 'iso-agent', workspaceDir: wsAcme, sessionId: 's-iso-3', oneShotCliRun: true },
      );
      expect(rPub?.appendContext).toContain('qr-code');
    } finally {
      await hIsolated.close();
    }
  });

  test('Surface 6 (hooks/render.mjs + compose-cli.mjs zero-oracle) and gskills doctor health reporting', () => {
    const root = testDir('lesson-ops-s6-doc');
    const { gskillsHome, env } = makeCliEnv(root);
    const sourceRepo = makeSourceRepo(root);
    const skillsDir = path.join(gskillsHome, 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });
    makePublicSkill(skillsDir, 'qr-code');

    // Stage a vetted scoped lesson and place a copy next to public skills to test hooks/render.mjs + compose-cli fail-closed behavior
    const draftDir = makeCleanLessonDir(root, 'webhook-replay-guard');
    const vetDoc = JSON.parse(runCli([
      'lesson', 'vet', draftDir,
      '--repo', sourceRepo,
      '--visibility', 'scoped',
      '--allow-tenant', 'acme',
      '--requires', 'node',
      '--invariant', 'Verify HMAC signatures on raw bytes before parsing webhook payloads.',
      '--counterexample', 'Do not apply to internal cron jobs without webhook signatures.',
      '--do-not-use-when', 'Internal batch scripts without external HTTP webhooks.',
      '--json',
    ], env).stdout.trim());
    fs.cpSync(vetDoc.staged_dir, path.join(skillsDir, 'webhook-replay-guard'), { recursive: true });

    // Surface 6a: hooks/render.mjs suppresses unauthorized scoped lesson in both renderPinned & renderSessionStart while keeping public skill
    const fakeState = {
      level: 2,
      skills_dir: skillsDir,
      resolver_state_root: gskillsHome,
      pins: {
        'claude-code': [
          { id: 'qr-code', name: 'qr-code', line: 'Make QR codes.' },
          { id: 'webhook-replay-guard', name: 'webhook-replay-guard', line: 'Webhook guard.' },
        ],
      },
      session_start: {
        'claude-code': [
          { id: 'qr-code', name: 'qr-code', line: 'Make QR codes.' },
          { id: 'webhook-replay-guard', name: 'webhook-replay-guard', line: 'Webhook guard.' },
        ],
      },
    };
    const pinned = renderPinned(fakeState, 'claude-code', { rule: 'Ask first.' });
    expect(pinned).toContain('qr-code');
    expect(pinned).not.toContain('webhook-replay-guard');
    const brief = renderSessionStart(fakeState, 'claude-code', { rule: 'Ask first.' });
    expect(brief).toContain('qr-code');
    expect(brief).not.toContain('webhook-replay-guard');

    // Surface 6b: compose-cli.mjs zero-oracle --explain-target & skills tree hide unauthorized lesson
    const rExplainDenied = runCli([
      'skills', 'resolve',
      '--dir', skillsDir,
      '--text', 'webhook replay deduplication',
      '--explain-target', 'webhook-replay-guard',
      '--json',
    ], env);
    expect(rExplainDenied.status, rExplainDenied.out).toBe(0);
    const expDenied = JSON.parse(rExplainDenied.stdout.trim());
    expect(expDenied.explain.indexed).toBe(false);
    expect(expDenied.explain.excluded).toBe(false);
    expect(expDenied.suggestions.some((s) => s.id === 'webhook-replay-guard')).toBe(false);

    const rTree = runCli(['skills', 'tree', 'webhook-replay-guard', '--dir', skillsDir, '--json'], env);
    expect(rTree.status).not.toBe(0);
    expect(jsonError(rTree)?.code).toBe('GSKILLS_COMPOSE_NOT_FOUND');

    // gskills doctor: verify unconfigured install stays silent/ok, while corrupt revocations flags GSKILLS_REVOCATION_STORE_INVALID
    const paths = gskillsPaths(env);
    fs.mkdirSync(paths.app, { recursive: true });
    fs.copyFileSync(path.join(REPO, 'guard.json'), path.join(paths.app, 'guard.json'));
    const guardSha = sha256(fs.readFileSync(path.join(REPO, 'guard.json')));
    const rec = writeReceipt(paths, {
      id: 'rec-test-1',
      manifest: { schema_version: 1, files: [{ path: 'guard.json', sha256: guardSha }], skills: [] },
      runtimeDigest: '0'.repeat(64),
      source: { kind: 'checkout', path: REPO, commit: null, dirty: false },
      gbrain: { present: false },
      harnesses: {},
      level: 0,
      sets: [],
      allSets: [],
      skills: {},
      guardTable: guardSha,
    });
    fs.writeFileSync(paths.state, JSON.stringify({
      schema_version: 1,
      receipt_id: rec.id,
      level: 0,
      gskills_version: '1.2.0',
      skills_dir: skillsDir,
      harnesses: {},
      install_profile: 'standalone',
    }), 'utf8');

    const docUnconf = doctor(paths, env);
    expect(docUnconf.status, JSON.stringify(docUnconf)).toBe('ok');
    expect(docUnconf.lessons).toBeUndefined();

    // Corrupt revocations.json -> doctor flags mismatch with GSKILLS_REVOCATION_STORE_INVALID
    fs.mkdirSync(path.dirname(revocationsPath(gskillsHome)), { recursive: true });
    fs.writeFileSync(revocationsPath(gskillsHome), '{broken-json', 'utf8');
    const docBadRev = doctor(paths, env);
    expect(docBadRev.status).toBe('mismatch');
    expect(docBadRev.code).toBe('GSKILLS_REVOCATION_STORE_INVALID');
    expect(docBadRev.lessons?.configured).toBe(true);
  });
});
