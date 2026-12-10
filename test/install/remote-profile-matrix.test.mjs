import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  collectNeededRemoteOps,
  probeGbrainCapabilities,
} from '../../lib/install/gbrain.mjs';
import {
  evaluateRemoteSkillGrant,
  hasLocalGbrain,
  isSkillEligibleForProfile,
} from '../../lib/install/profile.mjs';
import { parseArgs } from '../../lib/install/main.mjs';
import { loadSets, resolveSetClosure, setOf } from '../../lib/install/sets.mjs';
import { gskillsPaths, readJson, shellQuote, writeJson } from '../../lib/install/util.mjs';
import { gskills, install, jsonError, makeEnv, REPO, shimBin, testDir, whichReal } from './helpers.mjs';

setDefaultTimeout(120_000);

const BRAIN_MODES = readJson(path.join(REPO, 'brain-modes.json')).skills;
const SETS = loadSets(REPO);
const REQUIRED_SKILLS = Object.keys(BRAIN_MODES).filter((n) => BRAIN_MODES[n].brain_mode === 'required').sort();
const OPTIONAL_SKILLS = Object.keys(BRAIN_MODES).filter((n) => BRAIN_MODES[n].brain_mode === 'optional').sort();
const HOST_ONLY_SKILLS = REQUIRED_SKILLS.filter((n) => BRAIN_MODES[n].remote_status === 'host-only');
const DEFAULT_HOST_ONLY = HOST_ONLY_SKILLS.filter((n) => setOf(SETS, n) === 'default');
const REMOTE_ELIGIBLE_REQUIRED = REQUIRED_SKILLS.filter((n) => BRAIN_MODES[n].remote_status !== 'host-only');
const DEFAULT_REMOTE_REQUIRED = REMOTE_ELIGIBLE_REQUIRED.filter((n) => setOf(SETS, n) === 'default');
const READ_ONLY_REQUIRED = REMOTE_ELIGIBLE_REQUIRED.filter((n) => !BRAIN_MODES[n].brain_ops.includes('write'));
const WRITE_REQUIRED = REMOTE_ELIGIBLE_REQUIRED.filter((n) => BRAIN_MODES[n].brain_ops.includes('write'));
const ALL_NEEDED_OPS = collectNeededRemoteOps(BRAIN_MODES);

// Exact gbrain-surface-2026-12-09.md synthetic post-PR-1A/1B whoami envelopes
const FULL_MEMORY_WRITER_OPS = [
  ...new Set([
    ...ALL_NEEDED_OPS,
    'query', 'search', 'get_page', 'put_page', 'edit_page', 'append_page',
    'add_link', 'add_timeline_entry', 'list_pages', 'find_pages', 'open_loops',
    'traverse_graph', 'capture', 'remember', 'forget', 'delta', 'entity', 'whois', 'recall',
  ]),
].sort();

const MEMORY_READER_OPS = [
  'query', 'search', 'get_page', 'list_pages', 'find_pages', 'open_loops',
  'traverse_graph', 'delta', 'entity', 'whois', 'recall', 'chronicle_day',
  'list_link_sources', 'get_backlinks', 'conflicts',
].sort();

const CORE_SURFACE_OPS = ['query', 'search', 'get_page', 'put_page'].sort();

const ENVELOPES = {
  // Synthetic post-PR-1B full memory-writer grant (matches gbrain-surface-2026-12-09.md §2)
  memoryWriterFull: {
    transport: 'oauth',
    mcp_url: 'https://brain.example.test/mcp',
    client_id: 'agent-writer-1',
    scopes: ['read', 'write'],
    profile: 'memory-writer',
    surface: 'full',
    write_source: 'default',
    read_sources: ['default'],
    read_shared: false,
    direct_write: { prefixes: null },
    available_operations: FULL_MEMORY_WRITER_OPS,
    shared_skills: {
      protocol_version: 2,
      catalog: true,
      can_join: false,
      can_edit: false,
      can_publish_policy: false,
      native_activation: 'unverified',
    },
  },
  // Read-only grant (write_source: null, scopes: ["read"])
  memoryReader: {
    transport: 'oauth',
    mcp_url: 'https://brain.example.test/mcp',
    client_id: 'agent-reader-1',
    scopes: ['read'],
    profile: 'memory-reader',
    surface: 'full',
    write_source: null,
    read_sources: ['default'],
    read_shared: false,
    direct_write: { prefixes: null },
    available_operations: MEMORY_READER_OPS,
    shared_skills: { protocol_version: 2, catalog: true, can_join: false, can_edit: false, can_publish_policy: false, native_activation: 'unverified' },
  },
  // Narrow core surface (omits open_loops, traverse_graph, add_timeline_entry, edit_page, etc.)
  coreSurface: {
    transport: 'oauth',
    mcp_url: 'https://brain.example.test/mcp',
    client_id: 'agent-core-1',
    scopes: ['read', 'write'],
    profile: 'memory-writer',
    surface: 'core',
    write_source: 'default',
    read_sources: ['default'],
    read_shared: false,
    direct_write: { prefixes: null },
    available_operations: CORE_SURFACE_OPS,
  },
  // Slug-fenced writer (direct_write.prefixes non-null)
  slugFencedWriter: {
    transport: 'oauth',
    mcp_url: 'https://brain.example.test/mcp',
    client_id: 'agent-fenced-1',
    scopes: ['read', 'write'],
    profile: 'memory-writer',
    surface: 'full',
    write_source: 'default',
    read_sources: ['default'],
    read_shared: false,
    direct_write: { prefixes: ['notes/'] },
    available_operations: FULL_MEMORY_WRITER_OPS,
  },
  // Legacy HTTPS remote transport
  legacyRemote: {
    transport: 'legacy',
    mcp_url: 'https://brain.example.test/mcp',
    client_id: 'agent-legacy-1',
    scopes: ['read', 'write'],
    profile: 'memory-writer',
    surface: 'full',
    write_source: 'default',
    read_sources: ['default'],
    read_shared: false,
    direct_write: { prefixes: null },
    available_operations: FULL_MEMORY_WRITER_OPS,
  },
  // Older v0.60.829.0 host omitting available_operations from whoami
  v060829OlderHost: {
    transport: 'oauth',
    mcp_url: 'https://brain.example.test/mcp',
    client_id: 'agent-v060829',
    scopes: ['read', 'write'],
    profile: 'memory-writer',
    surface: 'full',
    write_source: 'default',
    read_sources: ['default'],
    read_shared: false,
    direct_write: { prefixes: null },
  },
  // Unsupported stdio transport (must never be treated as host authority)
  stdioTransport: {
    transport: 'stdio',
    scopes: ['read', 'write'],
    profile: 'memory-writer',
  },
  // Local host engine transport
  localHost: {
    transport: 'local',
    scopes: ['read', 'write', 'admin'],
    profile: 'local',
  },
};

function makeFakeLauncher(root, name, config) {
  const launcherRoot = path.join(root, name);
  const binDir = path.join(launcherRoot, 'bin');
  const gbrainMetaDir = path.join(launcherRoot, '.gbrain');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(gbrainMetaDir, { recursive: true });
  const binPath = path.join(binDir, 'gbrain');
  const cfgFile = path.join(launcherRoot, 'mock-config.json');
  const traceFile = path.join(launcherRoot, 'calls.jsonl');
  fs.writeFileSync(cfgFile, JSON.stringify(config, null, 2));
  if (config.connection) {
    fs.writeFileSync(path.join(gbrainMetaDir, 'harness-connection.json'), JSON.stringify(config.connection, null, 2));
  }
  const implPath = path.join(launcherRoot, 'mock-cli.mjs');
  const script = `import fs from 'node:fs';
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfgFile)}, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({
  args,
  hasDatabaseUrl: Object.hasOwn(process.env, 'DATABASE_URL'),
  hasGbrainDatabaseUrl: Object.hasOwn(process.env, 'GBRAIN_DATABASE_URL'),
  hasGbrainDirectDatabaseUrl: Object.hasOwn(process.env, 'GBRAIN_DIRECT_DATABASE_URL'),
}) + String.fromCharCode(10));
if (args[0] === '--version') {
  console.log(cfg.version || 'gbrain 0.60.829.0');
  process.exit(0);
}
if (args[0] === 'whoami' && args.includes('--json')) {
  if (cfg.whoamiError) {
    if (cfg.whoamiError.stdout) process.stdout.write(cfg.whoamiError.stdout);
    if (cfg.whoamiError.stderr) process.stderr.write(cfg.whoamiError.stderr);
    process.exit(cfg.whoamiError.status ?? 1);
  }
  if (typeof cfg.whoamiRaw === 'string') {
    process.stdout.write(cfg.whoamiRaw);
    process.exit(0);
  }
  console.log(JSON.stringify(cfg.whoami));
  process.exit(0);
}
if (args[0] === 'capabilities' && args.includes('--json')) {
  if (cfg.capabilitiesError) {
    if (cfg.capabilitiesError.stdout) process.stdout.write(cfg.capabilitiesError.stdout);
    if (cfg.capabilitiesError.stderr) process.stderr.write(cfg.capabilitiesError.stderr);
    process.exit(cfg.capabilitiesError.status ?? 1);
  }
  if (cfg.capabilitiesUnsupported) {
    console.error('unknown command: capabilities');
    process.exit(1);
  }
  const idx = args.indexOf('--ops');
  const asked = idx >= 0 ? String(args[idx + 1] || '').split(',').filter(Boolean) : [];
  const allowed = new Set(cfg.capabilitiesOps ?? []);
  console.log(JSON.stringify({
    transport: cfg.whoami?.transport ?? 'oauth',
    ops: asked.map((op) => ({ op, served: allowed.has(op), listed: allowed.has(op), granted: allowed.has(op), callable: allowed.has(op) })),
  }));
  process.exit(0);
}
console.error('unexpected host-only command in mock launcher: ' + args.join(' '));
process.exit(1);
`;
  fs.writeFileSync(implPath, script, { mode: 0o755 });
  fs.writeFileSync(binPath, '#!/bin/sh\nexec ' + shellQuote(process.execPath) + ' ' + shellQuote(implPath) + ' "$@"\n', { mode: 0o755 });
  return { launcherRoot, binPath, cfgFile, traceFile };
}

function makeBaseMachine(label, { extraBins = {}, extraEnv = {} } = {}) {
  const root = testDir(label);
  const shim = shimBin(root, {
    codex: 'echo "codex-cli 0.170.0"',
    ...extraBins,
  });
  for (const [name, bin] of [['bun', process.execPath], ['node', whichReal('node')], ['git', whichReal('git')], ['env', whichReal('env')]]) {
    fs.symlinkSync(bin, path.join(shim, name));
  }
  const env = makeEnv(root, {
    PATH: shim,
    GSKILLS_STATE_ROOT: path.join(root, 'resolver'),
    ...extraEnv,
  });
  return { root, shim, env, paths: gskillsPaths(env) };
}

describe('63-skill brain-modes.json remote matrix & capability probe', () => {
  test('catalog invariants: exact 45 required (18 pass / 17 degraded / 10 host-only; 8 default host-only) and 18 optional (16 pass / 2 degraded / 0 host-only)', () => {
    expect(REQUIRED_SKILLS).toHaveLength(45);
    expect(OPTIONAL_SKILLS).toHaveLength(18);
    expect(REQUIRED_SKILLS.filter((n) => BRAIN_MODES[n].remote_status === 'pass')).toHaveLength(18);
    expect(REQUIRED_SKILLS.filter((n) => BRAIN_MODES[n].remote_status === 'degraded')).toHaveLength(17);
    expect(HOST_ONLY_SKILLS).toHaveLength(10);
    expect(DEFAULT_HOST_ONLY).toHaveLength(8);
    expect(BRAIN_MODES['post-ingestion-enrichment'].remote_status).toBe('host-only');
    expect(BRAIN_MODES['post-ingestion-enrichment'].remote_mcp.supported).toBe(false);
    expect(OPTIONAL_SKILLS.filter((n) => BRAIN_MODES[n].remote_status === 'pass')).toHaveLength(16);
    expect(OPTIONAL_SKILLS.filter((n) => BRAIN_MODES[n].remote_status === 'degraded')).toHaveLength(2);
    expect(OPTIONAL_SKILLS.filter((n) => BRAIN_MODES[n].remote_status === 'host-only')).toHaveLength(0);
    // Round-2 Note #8: academic-verify has writes_pages: true -> includes write
    expect(BRAIN_MODES['academic-verify'].brain_ops).toEqual(['read', 'write']);
    // 6 required + 1 optional supported CLI script skills set requires_gbrain_cli: true
    const cliSupported = [...REQUIRED_SKILLS, ...OPTIONAL_SKILLS]
      .filter((n) => BRAIN_MODES[n].remote_mcp.supported && BRAIN_MODES[n].remote_mcp.requires_gbrain_cli)
      .sort();
    expect(cliSupported).toEqual([
      'catch-up',
      'context-now',
      'meeting-feedback-loop',
      'meeting-gold-standard',
      'meeting-signal-pass',
      'slack-scan',
      'task-hygiene',
    ]);
  });

  test('pure 3-mode eligibility matrix across all 45 required + 18 optional skills and all grant shapes', () => {
    // 1. Standalone: skips all 45 required, admits all 18 optional
    for (const slug of REQUIRED_SKILLS) {
      expect(isSkillEligibleForProfile(slug, BRAIN_MODES[slug], { profile: 'standalone' }).eligible).toBe(false);
    }
    for (const slug of OPTIONAL_SKILLS) {
      expect(isSkillEligibleForProfile(slug, BRAIN_MODES[slug], { profile: 'standalone' }).eligible).toBe(true);
    }

    // 2. Local gbrain: admits all 45 required + 18 optional
    for (const slug of [...REQUIRED_SKILLS, ...OPTIONAL_SKILLS]) {
      expect(isSkillEligibleForProfile(slug, BRAIN_MODES[slug], { profile: 'gbrain' }).eligible).toBe(true);
    }

    // 3. Remote memory-writer full surface: admits 36 required (18 pass + 18 degraded), skips 9 host-only; admits all 18 optional
    const writerCaps = { ...ENVELOPES.memoryWriterFull, capabilities_status: 'verified' };
    const writerAdmittedReq = REQUIRED_SKILLS.filter((s) => isSkillEligibleForProfile(s, BRAIN_MODES[s], { profile: 'remote', remoteCaps: writerCaps }).eligible);
    const writerSkippedReq = REQUIRED_SKILLS.filter((s) => !isSkillEligibleForProfile(s, BRAIN_MODES[s], { profile: 'remote', remoteCaps: writerCaps }).eligible);
    expect(writerAdmittedReq).toEqual(REMOTE_ELIGIBLE_REQUIRED);
    expect(writerSkippedReq).toEqual(HOST_ONLY_SKILLS);
    for (const slug of OPTIONAL_SKILLS) {
      expect(isSkillEligibleForProfile(slug, BRAIN_MODES[slug], { profile: 'remote', remoteCaps: writerCaps }).eligible).toBe(true);
      expect(evaluateRemoteSkillGrant(BRAIN_MODES[slug], writerCaps).remote_admissible).toBe(true);
    }

    // 4. Remote --include-host-only: admits all 45 required
    for (const slug of REQUIRED_SKILLS) {
      expect(isSkillEligibleForProfile(slug, BRAIN_MODES[slug], { profile: 'remote', remoteCaps: writerCaps, includeHostOnly: true }).eligible).toBe(true);
    }

    // 5. Remote memory-reader (read-only grant, write_source: null): admits read-only required, blocks write-required, preserves all 18 optional
    const readerCaps = { ...ENVELOPES.memoryReader, capabilities_status: 'verified' };
    const readerAdmittedReq = REQUIRED_SKILLS.filter((s) => isSkillEligibleForProfile(s, BRAIN_MODES[s], { profile: 'remote', remoteCaps: readerCaps }).eligible);
    expect(readerAdmittedReq).toEqual(READ_ONLY_REQUIRED);
    expect(readerAdmittedReq).toContain('briefing');
    expect(readerAdmittedReq).toContain('catch-up');
    expect(readerAdmittedReq).toContain('message-enrichment');
    expect(readerAdmittedReq).toContain('brain-pdf');
    for (const slug of WRITE_REQUIRED) {
      expect(isSkillEligibleForProfile(slug, BRAIN_MODES[slug], { profile: 'remote', remoteCaps: readerCaps }).eligible).toBe(false);
    }
    for (const slug of OPTIONAL_SKILLS) {
      expect(isSkillEligibleForProfile(slug, BRAIN_MODES[slug], { profile: 'remote', remoteCaps: readerCaps }).eligible).toBe(true);
    }
    expect(evaluateRemoteSkillGrant(BRAIN_MODES['firecrawl'], readerCaps).remote_admissible).toBe(true);
    expect(evaluateRemoteSkillGrant(BRAIN_MODES['exa'], readerCaps).remote_admissible).toBe(false);

    // 6. Remote slug-fenced writer (direct_write.prefixes non-null): blocks unconstrained writers, admits read-only required
    const fencedCaps = { ...ENVELOPES.slugFencedWriter, capabilities_status: 'verified' };
    for (const slug of WRITE_REQUIRED) {
      const r = isSkillEligibleForProfile(slug, BRAIN_MODES[slug], { profile: 'remote', remoteCaps: fencedCaps });
      expect(r.eligible).toBe(false);
      expect(r.reason).toBe('write_prefix_fenced');
    }
    for (const slug of READ_ONLY_REQUIRED) {
      expect(isSkillEligibleForProfile(slug, BRAIN_MODES[slug], { profile: 'remote', remoteCaps: fencedCaps }).eligible).toBe(true);
    }

    // 7. Remote narrow core surface: blocks skills requiring missing ops (e.g. catch-up needs open_loops/find_pages)
    const coreCaps = { ...ENVELOPES.coreSurface, capabilities_status: 'verified' };
    const catchUpCore = isSkillEligibleForProfile('catch-up', BRAIN_MODES['catch-up'], { profile: 'remote', remoteCaps: coreCaps });
    expect(catchUpCore.eligible).toBe(false);
    expect(catchUpCore.reason).toBe('missing_ops');
    expect(catchUpCore.missing_ops).toContain('open_loops');
    expect(isSkillEligibleForProfile('brain-pdf', BRAIN_MODES['brain-pdf'], { profile: 'remote', remoteCaps: coreCaps }).eligible).toBe(true);

    // 8. Older host capabilities_status: "unknown" -> fail-closed on op-gated required skills
    const unknownCaps = { ...ENVELOPES.v060829OlderHost, available_operations: null, capabilities_status: 'unknown' };
    for (const slug of REMOTE_ELIGIBLE_REQUIRED) {
      const r = isSkillEligibleForProfile(slug, BRAIN_MODES[slug], { profile: 'remote', remoteCaps: unknownCaps });
      expect(r.eligible).toBe(false);
      expect(r.reason).toBe('capabilities_unknown');
    }
  });

  test('1-RTT capability probe: whoami, capabilities --ops fallback, capabilities_status unknown, and all error contracts', () => {
    const root = testDir('probe-contracts');
    const traceDir = path.join(root, 'traces');

    // Post-PR-1B whoami returns available_operations in 1 RTT (never calls capabilities)
    const writer = makeFakeLauncher(root, 'writer', {
      whoami: ENVELOPES.memoryWriterFull,
      connection: { status: 'installed', mcp_url: 'https://brain.example.test/mcp', client_id: 'agent-writer-1' },
    });
    const res1 = probeGbrainCapabilities(writer.binPath, {
      env: { PATH: process.env.PATH, DATABASE_URL: 'postgres://sentinel-secret', GBRAIN_DIRECT_DATABASE_URL: 'postgres://sentinel-direct' },
      neededOps: ALL_NEEDED_OPS,
      traceDir,
      expectedUrl: 'https://brain.example.test/mcp',
      expectedPrincipal: 'agent-writer-1',
    });
    expect(res1.profile).toBe('remote');
    expect(res1.transport).toBe('oauth');
    expect(res1.probe).toBe('verified');
    expect(res1.capabilities.capabilities_status).toBe('verified');
    expect(res1.capabilities.capabilities_source).toBe('whoami');
    expect(res1.remote_connection_id).toHaveLength(64);
    const traceLines = fs.readFileSync(writer.traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(traceLines).toHaveLength(1);
    expect(traceLines[0].args).toEqual(['whoami', '--json']);
    expect(traceLines[0].hasDatabaseUrl).toBe(false);
    expect(traceLines[0].hasGbrainDirectDatabaseUrl).toBe(false);

    // Older host omitting available_operations falls back to capabilities --ops
    const olderFb = makeFakeLauncher(root, 'older-fb', {
      whoami: ENVELOPES.v060829OlderHost,
      capabilitiesOps: FULL_MEMORY_WRITER_OPS,
    });
    const res2 = probeGbrainCapabilities(olderFb.binPath, { env: { PATH: process.env.PATH }, neededOps: ALL_NEEDED_OPS, traceDir });
    expect(res2.capabilities.capabilities_status).toBe('verified');
    expect(res2.capabilities.capabilities_source).toBe('capabilities-fallback');
    expect(res2.capabilities.available_operations).toContain('get_page');

    // Older host without capabilities --ops records capabilities_status: "unknown" (never downgrades to local)
    const olderUnknown = makeFakeLauncher(root, 'older-unknown', {
      whoami: ENVELOPES.v060829OlderHost,
      capabilitiesUnsupported: true,
    });
    const res3 = probeGbrainCapabilities(olderUnknown.binPath, { env: { PATH: process.env.PATH }, neededOps: ALL_NEEDED_OPS, traceDir });
    expect(res3.profile).toBe('remote');
    expect(res3.capabilities.capabilities_status).toBe('unknown');
    expect(res3.capabilities.available_operations).toBeNull();

    // Legacy transport accepted as remote
    const legacy = makeFakeLauncher(root, 'legacy', { whoami: ENVELOPES.legacyRemote });
    expect(probeGbrainCapabilities(legacy.binPath, { env: { PATH: process.env.PATH }, neededOps: ALL_NEEDED_OPS }).transport).toBe('legacy');

    // Local transport detected as gbrain
    const local = makeFakeLauncher(root, 'local', { whoami: ENVELOPES.localHost });
    expect(probeGbrainCapabilities(local.binPath, { env: { PATH: process.env.PATH } }).profile).toBe('gbrain');

    // stdio transport refused as GSKILLS_REMOTE_UNSUPPORTED
    const stdio = makeFakeLauncher(root, 'stdio', { whoami: ENVELOPES.stdioTransport });
    expect(() => probeGbrainCapabilities(stdio.binPath, { env: { PATH: process.env.PATH } })).toThrow(/stdio/);
    try { probeGbrainCapabilities(stdio.binPath, { env: { PATH: process.env.PATH } }); } catch (e) { expect(e.code).toBe('GSKILLS_REMOTE_UNSUPPORTED'); }

    // Expected URL mismatch -> GSKILLS_REMOTE_AUTH_FAILED
    try {
      probeGbrainCapabilities(writer.binPath, { env: { PATH: process.env.PATH }, expectedUrl: 'https://other.example.test/mcp' });
      expect.unreachable('should fail');
    } catch (e) {
      expect(e.code).toBe('GSKILLS_REMOTE_AUTH_FAILED');
    }

    // Auth 401 -> GSKILLS_REMOTE_AUTH_FAILED without leaking token
    const authFail = makeFakeLauncher(root, 'auth-fail', {
      whoamiError: { status: 1, stderr: 'HTTP 401 Unauthorized Bearer topsecret_token_99999' },
    });
    try {
      probeGbrainCapabilities(authFail.binPath, { env: { PATH: process.env.PATH }, traceDir });
      expect.unreachable('should fail');
    } catch (e) {
      expect(e.code).toBe('GSKILLS_REMOTE_AUTH_FAILED');
      expect(JSON.stringify(e.context)).not.toContain('topsecret_token_99999');
    }

    // Unreachable -> GSKILLS_REMOTE_UNREACHABLE (retries: 3)
    const netFail = makeFakeLauncher(root, 'net-fail', {
      whoamiError: { status: 1, stderr: 'fetch failed: ECONNREFUSED https://brain.example.test/mcp' },
    });
    try {
      probeGbrainCapabilities(netFail.binPath, { env: { PATH: process.env.PATH }, traceDir });
      expect.unreachable('should fail');
    } catch (e) {
      expect(e.code).toBe('GSKILLS_REMOTE_UNREACHABLE');
      expect(e.retries).toBe(3);
    }

    // Broken launcher ("GBrain runtime is missing") -> GSKILLS_REMOTE_LAUNCHER_BROKEN + redacted trace file
    const brokenRuntime = makeFakeLauncher(root, 'broken-runtime', {
      whoamiError: { status: 1, stderr: 'GBrain runtime is missing; Bearer secret_leak_xyz12345' },
    });
    try {
      probeGbrainCapabilities(brokenRuntime.binPath, { env: { PATH: process.env.PATH }, traceDir });
      expect.unreachable('should fail');
    } catch (e) {
      expect(e.code).toBe('GSKILLS_REMOTE_LAUNCHER_BROKEN');
      expect(e.context.trace).toBeTruthy();
      const traceText = fs.readFileSync(e.context.trace, 'utf8');
      expect(traceText).not.toContain('secret_leak_xyz12345');
    }

    // Malformed JSON stdout -> GSKILLS_REMOTE_LAUNCHER_BROKEN
    const badJson = makeFakeLauncher(root, 'bad-json', { whoamiRaw: 'not-json-output\n' });
    try {
      probeGbrainCapabilities(badJson.binPath, { env: { PATH: process.env.PATH }, traceDir });
      expect.unreachable('should fail');
    } catch (e) {
      expect(e.code).toBe('GSKILLS_REMOTE_LAUNCHER_BROKEN');
    }
  });

  test('end-to-end install_profile: remote (memory-writer default, --include-host-only, gskills add <skill>, status, doctor, uninstall) with ~/.gbrain and DATABASE_URL isolation sentinels', () => {
    const decoyLog = [];
    const { root, env, paths } = makeBaseMachine('remote-e2e', {
      extraEnv: {
        DATABASE_URL: 'postgres://sentinel-do-not-pass',
        GBRAIN_DIRECT_DATABASE_URL: 'postgres://sentinel-direct-do-not-pass',
      },
    });
    const decoyTrace = path.join(root, 'decoy-calls.txt');
    const decoyBin = path.join(path.dirname(env.PATH.split(':')[0]), 'decoy-bin');
    fs.mkdirSync(decoyBin, { recursive: true });
    fs.writeFileSync(path.join(decoyBin, 'gbrain'), '#!/bin/sh\necho "$@" >> ' + shellQuote(decoyTrace) + '\nexit 99\n', { mode: 0o755 });
    env.PATH = decoyBin + ':' + env.PATH;

    // Sentinel file at ~/.gbrain (must never be touched or overwritten in remote profile!)
    const gbrainSentinel = path.join(paths.home, '.gbrain');
    const sentinelBytes = 'SENTINEL_NO_LOCAL_GBRAIN_TOUCH_2026';
    fs.writeFileSync(gbrainSentinel, sentinelBytes);
    const sentinelStatBefore = fs.statSync(gbrainSentinel);

    const launcher = makeFakeLauncher(root, 'remote-brain', {
      whoami: ENVELOPES.memoryWriterFull,
      connection: { status: 'installed', mcp_url: 'https://brain.example.test/mcp', client_id: 'agent-writer-1' },
    });

    // 1. Install with --install-profile remote & --gbrain-bin
    const r = install(REPO, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', launcher.binPath], env);
    expect(r.status, r.out).toBe(0);
    const st = readJson(paths.state);
    expect(st.install_profile).toBe('remote');
    expect(st.gbrain_bin).toBe(launcher.binPath);
    expect(st.gbrain_root).toBe(launcher.launcherRoot);
    expect(st.remote_transport).toBe('oauth');
    expect(st.remote_probe).toBe('verified');
    expect(st.resolver_state_root).toBe(env.GSKILLS_STATE_ROOT);
    expect(st.remote_connection_id).toHaveLength(64);

    // Every default remote-eligible required skill installed; all 7 default host-only skipped
    for (const slug of DEFAULT_REMOTE_REQUIRED) expect(st.skills[slug], slug).toBeTruthy();
    for (const slug of DEFAULT_HOST_ONLY) expect(st.skills[slug], slug).toBeUndefined();
    const skippedHostNames = st.remote_skipped.filter((x) => x.reason === 'host_only').map((x) => x.name).sort();
    expect(skippedHostNames).toEqual(DEFAULT_HOST_ONLY);

    // 2. gskills status (human & JSON)
    const statusHuman = gskills(['status'], env);
    expect(statusHuman.status, statusHuman.out).toBe(0);
    expect(statusHuman.stdout).toContain('Profile: remote (oauth, ' + launcher.binPath + '; ' + Object.keys(st.skills).length + ' installed, ' + DEFAULT_HOST_ONLY.length + ' host-only skipped; probe verified)');
    const statusJson = JSON.parse(gskills(['status', '--json'], env).stdout);
    expect(statusJson.install_profile).toBe('remote');
    expect(statusJson.remote.probe).toBe('verified');
    expect(statusJson.remote.host_only_skipped.sort()).toEqual(DEFAULT_HOST_ONLY);

    // 3. gskills doctor --json reports ok + remote status ok
    const docRes = gskills(['doctor', '--json'], env);
    expect(docRes.status, docRes.out).toBe(0);
    const doc = JSON.parse(docRes.stdout).doctor;
    expect(doc.status).toBe('ok');
    expect(doc.remote.status).toBe('ok');

    // 4. Single-skill opt-in: gskills add brain-storage installs that 1 host-only skill without the other 6
    const addOne = gskills(['add', 'brain-storage', '--yes'], env);
    expect(addOne.status, addOne.out).toBe(0);
    const stAfterOne = readJson(paths.state);
    expect(stAfterOne.skills['brain-storage']).toBeTruthy();
    expect(stAfterOne.skills['cold-start']).toBeUndefined();
    expect(stAfterOne.explicit_skills).toContain('brain-storage');

    // 5. --include-host-only installs all 7 default host-only skills
    const withHost = install(REPO, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--include-host-only'], env);
    expect(withHost.status, withHost.out).toBe(0);
    const stWithHost = readJson(paths.state);
    for (const slug of DEFAULT_HOST_ONLY) expect(stWithHost.skills[slug], slug).toBeTruthy();
    expect(stWithHost.include_host_only).toBe(true);

    // 6. Decoy gbrain earlier on PATH was NEVER invoked, and deleting the bound launcher fails closed!
    expect(fs.existsSync(decoyTrace)).toBe(false);
    fs.rmSync(launcher.binPath);
    const docBrokenRes = gskills(['doctor', '--json'], env);
    expect(docBrokenRes.status).toBe(1);
    const docBroken = JSON.parse(docBrokenRes.stdout).doctor;
    expect(docBroken.status).toBe('mismatch');
    expect(docBroken.code).toBe('GSKILLS_REMOTE_LAUNCHER_BROKEN');
    expect(docBroken.remote.status).toBe('broken');
    expect(docBroken.remote.code).toBe('GSKILLS_REMOTE_LAUNCHER_BROKEN');
    const failClosed = install(REPO, ['--yes', '--harness', 'codex', '--json'], env);
    expect(failClosed.status).toBe(1);
    expect(jsonError(failClosed).code).toBe('GSKILLS_REMOTE_LAUNCHER_BROKEN');
    expect(fs.existsSync(decoyTrace)).toBe(false);

    // 7. Uninstall succeeds cleanly without local host gbrain
    const un = gskills(['uninstall', '--yes'], env);
    expect(un.status, un.out).toBe(0);

    // 8. Verify ~/.gbrain sentinel bytes & mtime untouched across the ENTIRE lifecycle!
    expect(fs.readFileSync(gbrainSentinel, 'utf8')).toBe(sentinelBytes);
    expect(fs.statSync(gbrainSentinel).mtimeMs).toBe(sentinelStatBefore.mtimeMs);
  });

  test('remote memory-reader (read-only) blocks write-required skills and admits read-only + all optional skills', () => {
    const { root, env, paths } = makeBaseMachine('remote-reader');
    const launcher = makeFakeLauncher(root, 'reader-brain', {
      whoami: ENVELOPES.memoryReader,
      connection: { status: 'installed', mcp_url: 'https://brain.example.test/mcp', client_id: 'agent-reader-1' },
    });

    const r = install(REPO, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', launcher.binPath, '--all'], env);
    expect(r.status, r.out).toBe(0);
    const st = readJson(paths.state);
    expect(st.install_profile).toBe('remote');

    for (const slug of READ_ONLY_REQUIRED) expect(st.skills[slug], 'read-only ' + slug).toBeTruthy();
    for (const slug of WRITE_REQUIRED) expect(st.skills[slug], 'write ' + slug).toBeUndefined();
    for (const slug of OPTIONAL_SKILLS) expect(st.skills[slug], 'optional ' + slug).toBeTruthy();
  });

  test('offline staging (remote_probe: unverified) -> online gskills sync re-probe -> scheduled sync transient outage preservation', () => {
    const { root, env, paths } = makeBaseMachine('remote-sync');
    // Set up a bare local git origin so gskills sync runs 100% offline
    const originRepo = path.join(root, 'origin-gskills');
    fs.cpSync(REPO, originRepo, {
      recursive: true,
      filter: (src) => !src.includes(path.sep + '.git') && !src.includes(path.sep + 'node_modules'),
    });
    const gitBin = whichReal('git');
    const { spawnSync } = require('node:child_process');
    const git = (args) => {
      const r = spawnSync(gitBin, args, { cwd: originRepo, encoding: 'utf8', env: { ...env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.test', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.test' } });
      if (r.status !== 0) throw new Error(r.stderr || r.stdout);
      return r.stdout.trim();
    };
    git(['init', '-b', 'main']);
    git(['add', '.']);
    git(['commit', '-m', 'seed']);

    // Stage offline connection receipt (verified: false -> install must NOT spawn whoami subprocess!)
    const launcher = makeFakeLauncher(root, 'staged-brain', {
      whoami: ENVELOPES.memoryWriterFull,
      connection: { status: 'installed', verified: false, mcp_url: 'https://brain.example.test/mcp', client_id: 'agent-staged-1' },
    });

    const r = install(originRepo, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', launcher.binPath, '--sync-channel', 'main'], env);
    expect(r.status, r.out).toBe(0);
    expect(fs.existsSync(launcher.traceFile)).toBe(false);
    const st1 = readJson(paths.state);
    expect(st1.remote_probe).toBe('unverified');
    expect(gskills(['status'], env).stdout).toContain('probe unverified');

    // Online gskills sync re-probes and flips remote_probe -> verified
    const syncOnline = gskills(['sync', '--channel', 'main', '--origin', originRepo, '--json'], env);
    expect(syncOnline.status, syncOnline.out).toBe(0);
    const syncOnlineJson = JSON.parse(syncOnline.stdout);
    expect(syncOnlineJson.data.remote_sync.reprobed).toBe(true);
    expect(syncOnlineJson.data.remote_sync.probe).toBe('verified');
    const st2 = readJson(paths.state);
    expect(st2.remote_probe).toBe('verified');
    expect(st2.remote_capabilities.capabilities_status).toBe('verified');

    // Simulate transient outage: scheduled sync warns and preserves recorded snapshot without failing
    fs.writeFileSync(launcher.cfgFile, JSON.stringify({
      whoamiError: { status: 1, stderr: 'fetch failed: ECONNREFUSED https://brain.example.test/mcp' },
    }, null, 2));
    const syncOutage = gskills(['sync', '--scheduled', '--channel', 'main', '--origin', originRepo, '--json'], env);
    expect(syncOutage.status, syncOutage.out).toBe(0);
    const syncOutageJson = JSON.parse(syncOutage.stdout);
    expect(syncOutageJson.data.remote_sync.reused_cached).toBe(true);
    expect(readJson(paths.state).remote_capabilities.available_operations).toEqual(st2.remote_capabilities.available_operations);
  });

  test('gbrain -> remote one-time migration preserves already-installed host-only skills and switches resolver to GSKILLS_HOME', () => {
    const { root, env, paths } = makeBaseMachine('migrate-gbrain-to-remote');
    // Seed a prior local gbrain install state + a pre-existing host-only skill on disk
    fs.mkdirSync(path.join(paths.skills, 'brain-storage'), { recursive: true });
    fs.writeFileSync(path.join(paths.skills, 'brain-storage', 'SKILL.md'), fs.readFileSync(path.join(REPO, 'skills', 'brain-storage', 'SKILL.md')));
    writeJson(paths.state, {
      schema_version: 1,
      install_profile: 'gbrain',
      resolver_state_root: paths.gbrainDir,
      gskills_version: '1.0.0',
      level: 0,
      sets: ['default'],
      all_sets: false,
      harnesses: { codex: { version: '0.170.0', catalog: 'codex-user' } },
      skills: { 'brain-storage': { digest: 'old', proactive: 'on-request', set: 'default' } },
      gbrain_pins: {},
    });

    const launcher = makeFakeLauncher(root, 'migrated-brain', {
      whoami: ENVELOPES.memoryWriterFull,
      connection: { status: 'installed', mcp_url: 'https://brain.example.test/mcp', client_id: 'agent-migrated' },
    });

    const r = install(REPO, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', launcher.binPath], env);
    expect(r.status, r.out).toBe(0);
    const st = readJson(paths.state);
    expect(st.install_profile).toBe('remote');
    expect(st.migrated_from).toBe('gbrain');
    expect(st.resolver_state_root).toBe(env.GSKILLS_STATE_ROOT);
    // Already-installed host-only skill preserved with notice and persisted in explicit_skills so later syncs keep it
    expect(st.skills['brain-storage']).toBeTruthy();
    expect(st.explicit_skills).toContain('brain-storage');
    expect(st.skills['cold-start']).toBeUndefined();
    expect(r.out).toContain('Migrated from local GBrain to remote');
  });

  test('resolveSetClosure emits GSKILLS_REMOTE_HOST_ONLY_DEPENDENCY when a skill composes a skipped host-only skill', () => {
    const root = testDir('remote-compose-dep');
    const parentDir = path.join(root, 'skills', 'parent-demo');
    const childDir = path.join(root, 'skills', 'host-child');
    fs.mkdirSync(parentDir, { recursive: true });
    fs.mkdirSync(childDir, { recursive: true });
    fs.writeFileSync(path.join(parentDir, 'SKILL.md'), [
      '---',
      'name: parent-demo',
      'description: Demo parent skill that requires a host-only skill.',
      'composes:',
      '  - skill: host-child',
      '    mode: required',
      '---',
      '# Parent Demo',
      '',
      '## Composed Skills',
      '- host-child',
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(childDir, 'SKILL.md'), '---\nname: host-child\ndescription: Host only child.\n---\n# Host Child\n');

    const catalog = [
      { name: 'parent-demo', dir: parentDir },
      { name: 'host-child', dir: childDir },
    ];
    const modes = {
      'parent-demo': { brain_mode: 'required', brain_ops: ['read'], remote_status: 'pass', remote_mcp: { supported: true, requires_gbrain_cli: false, required_ops: ['search'], optional_ops: [], requires_unconstrained_write: false, expected_after: null } },
      'host-child': { brain_mode: 'required', brain_ops: ['host'], remote_status: 'host-only', remote_mcp: { supported: false, requires_gbrain_cli: false, required_ops: [], optional_ops: [], requires_unconstrained_write: false, expected_after: null } },
    };
    const res = resolveSetClosure(catalog, [catalog[0]], {
      profile: 'remote',
      modes,
      remoteCaps: { ...ENVELOPES.memoryWriterFull, capabilities_status: 'verified' },
    });
    expect(res.warnings.some((w) => w.code === 'GSKILLS_REMOTE_HOST_ONLY_DEPENDENCY' && w.child === 'host-child')).toBe(true);
    expect(res.skills.map((s) => s.name)).toEqual(['parent-demo']);

    const resOptIn = resolveSetClosure(catalog, [catalog[0]], {
      profile: 'remote',
      modes,
      includeHostOnly: true,
      remoteCaps: { ...ENVELOPES.memoryWriterFull, capabilities_status: 'verified' },
    });
    expect(resOptIn.warnings).toEqual([]);
    expect(resOptIn.skills.map((s) => s.name)).toEqual(['host-child', 'parent-demo']);
  });

  test('review regressions: offline receipt enforces expectedUrl/expectedPrincipal, online reprobe reconciles narrowed grant, and scheduled update uses cached remote caps', () => {
    const { root, env, paths } = makeBaseMachine('remote-review-reg');
    // 1. Offline receipt with explicit --expected-url / --expected-principal fails closed on mismatch
    //    and requires live verification instead of bypassing assertions via offline receipt.
    const offlineUnreachable = makeFakeLauncher(root, 'offline-id-brain', {
      whoamiError: { status: 1, stderr: 'fetch failed: ECONNREFUSED offline staging' },
      connection: { status: 'installed', verified: false, mcp_url: 'https://brain-a.example.test/mcp', client_id: 'agent-a' },
    });
    expect(() => probeGbrainCapabilities(offlineUnreachable.binPath, {
      env,
      gbrainRoot: offlineUnreachable.launcherRoot,
      allowOfflineReceipt: true,
      expectedUrl: 'https://brain-b.example.test/mcp',
    })).toThrow(/URL mismatch/);
    expect(() => probeGbrainCapabilities(offlineUnreachable.binPath, {
      env,
      gbrainRoot: offlineUnreachable.launcherRoot,
      allowOfflineReceipt: true,
      expectedPrincipal: 'agent-b',
    })).toThrow(/principal mismatch/);
    // Even when receipt URL matches, explicit assertion requires live probe (fails unreachable rather than trusting unverified receipt).
    expect(() => probeGbrainCapabilities(offlineUnreachable.binPath, {
      env,
      gbrainRoot: offlineUnreachable.launcherRoot,
      allowOfflineReceipt: true,
      expectedUrl: 'https://brain-a.example.test/mcp',
    })).toThrow(/unreachable/i);

    // 2. Offline-staged install -> same-commit online sync against memory-reader (read-only) reconciles & removes write-required skills.
    const originRepo = path.join(root, 'origin-gskills');
    fs.cpSync(REPO, originRepo, {
      recursive: true,
      filter: (s) => !s.includes(path.sep + '.git') && !s.includes(path.sep + 'node_modules'),
    });
    const gitBin = whichReal('git');
    const { spawnSync } = require('node:child_process');
    const git = (args) => {
      const r = spawnSync(gitBin, args, { cwd: originRepo, encoding: 'utf8', env: { ...env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.test', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.test' } });
      if (r.status !== 0) throw new Error(r.stderr || r.stdout);
      return r.stdout.trim();
    };
    git(['init', '-b', 'main']);
    git(['add', '.']);
    git(['commit', '-m', 'seed']);

    const launcher = makeFakeLauncher(root, 'reconcile-brain', {
      whoamiError: { status: 1, stderr: 'fetch failed: ECONNREFUSED offline during build' },
      connection: { status: 'installed', verified: false, mcp_url: 'https://brain.example.test/mcp', client_id: 'agent-reconcile' },
    });
    const rStaged = install(originRepo, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', launcher.binPath, '--sync-channel', 'main', '--no-schedule'], env);
    expect(rStaged.status, rStaged.out).toBe(0);
    const stBefore = readJson(paths.state);
    expect(stBefore.remote_probe).toBe('unverified');
    // Write-required skill was provisionally admitted while unverified:
    expect(stBefore.skills['daily-task-manager']).toBeTruthy();

    // Bring remote launcher online with a read-only grant (memory-reader) —
    // even with harness-connection.json still carrying verified: false from image build!
    fs.writeFileSync(launcher.cfgFile, JSON.stringify({ whoami: ENVELOPES.memoryReader }, null, 2));
    const rSyncReconcile = gskills(['sync', '--channel', 'main', '--origin', originRepo, '--json'], env);
    // Exit 0 or 4 (optional compose_broken queue item on default set when skill-author is not installed)
    expect([0, 4]).toContain(rSyncReconcile.status);
    const stAfterReconcile = readJson(paths.state);
    expect(stAfterReconcile.remote_probe).toBe('verified');
    expect(stAfterReconcile.skills['daily-task-manager']).toBeUndefined();
    expect(fs.existsSync(path.join(paths.skills, 'daily-task-manager'))).toBe(false);
    expect(stAfterReconcile.remote_skipped.some((e) => e.name === 'daily-task-manager')).toBe(true);

    // 3. Scheduled sync with a NEW upstream commit while remote GBrain is unreachable
    //    succeeds using cached remote capabilities (--allow-cached-remote propagated through buildInstallArgv).
    fs.writeFileSync(path.join(originRepo, 'README.md'), 'upstream bump\n');
    git(['add', 'README.md']);
    git(['commit', '-m', 'bump']);
    const head2 = git(['rev-parse', 'HEAD']);
    fs.writeFileSync(launcher.cfgFile, JSON.stringify({
      whoamiError: { status: 1, stderr: 'fetch failed: ECONNREFUSED transient outage during scheduled update' },
    }, null, 2));
    const rScheduledUpdate = gskills(['sync', '--scheduled', '--channel', 'main', '--origin', originRepo, '--json'], env);
    expect([0, 4]).toContain(rScheduledUpdate.status);
    const stAfterUpdate = readJson(paths.state);
    expect(stAfterUpdate.install_profile).toBe('remote');
    expect(stAfterUpdate.skills['daily-task-manager']).toBeUndefined();
    const recAfterUpdate = readJson(paths.receipt);
    expect(recAfterUpdate.source?.commit).toBe(head2);

    // 4. Scheduled sync hitting GSKILLS_REMOTE_AUTH_FAILED records scheduled failure & closes runs.jsonl cleanly
    fs.writeFileSync(launcher.cfgFile, JSON.stringify({
      whoamiError: { status: 1, stderr: '401 Unauthorized invalid_token' },
    }, null, 2));
    const rAuthFail = gskills(['sync', '--scheduled', '--channel', 'main', '--origin', originRepo, '--json'], env);
    expect(rAuthFail.status).toBe(0);
    const authJson = JSON.parse(rAuthFail.stdout);
    expect(authJson.status).toBe('error');
    expect(authJson.code).toBe('GSKILLS_REMOTE_AUTH_FAILED');
    const syncSt = readJson(path.join(paths.gskills, 'sync', 'state.json'));
    expect(syncSt.consecutive_failures).toBeGreaterThanOrEqual(1);
    expect(syncSt.backoff_until).toBeTruthy();

    // 5. parseArgs rejects --link-brain --install-profile standalone and --openclaw-workspace --install-profile gbrain, and hasLocalGbrain handles legacy pre-profile state
    expect(() => parseArgs(['--link-brain', '--install-profile', 'standalone'])).toThrow(/Cannot pass both --standalone and --link-brain/);
    expect(() => parseArgs(['--openclaw-workspace', '/tmp/ws', '--install-profile', 'gbrain'])).toThrow(/Cannot combine --openclaw-workspace with --install-profile gbrain/);
    expect(hasLocalGbrain({ schema_version: 1, harnesses: { codex: { version: '1' } } })).toBe(true);
    expect(hasLocalGbrain(null)).toBe(false);
    expect(hasLocalGbrain('remote')).toBe(false);
    expect(hasLocalGbrain('standalone')).toBe(false);

    // 6. Persisted standalone install stays standalone even with ambient GBRAIN_BIN in env
    const sa = makeBaseMachine('remote-standalone-sticky');
    const saInstall = install(REPO, ['--yes', '--harness', 'codex', '--standalone', '--no-schedule'], sa.env);
    expect(saInstall.status, saInstall.out).toBe(0);
    const decoyRemote = makeFakeLauncher(sa.root, 'ambient-decoy', {
      whoami: ENVELOPES.memoryWriterFull,
      connection: { status: 'installed', verified: true, mcp_url: 'https://brain.example.test/mcp', client_id: 'ambient' },
    });
    const saUpgrade = install(REPO, ['--yes', '--harness', 'codex', '--no-schedule'], { ...sa.env, GBRAIN_BIN: decoyRemote.binPath });
    expect(saUpgrade.status, saUpgrade.out).toBe(0);
    expect(readJson(sa.paths.state).install_profile).toBe('standalone');
  });

  test('post-round-2 hardening: ambient GBRAIN_ROOT/GBRAIN_BIN local compat, OpenClaw remote gateway, capabilities fallback errors, fail-closed grants, identity assertions, and sync rollback restamp', () => {
    const { root, env, paths } = makeBaseMachine('remote-hardening');

    // Fix 2: ambient GBRAIN_ROOT (source checkout without bin/gbrain) and pre-whoami local GBRAIN_BIN do NOT force remote probe
    const fakeLocalDir = path.join(root, 'local-gb-bin');
    fs.mkdirSync(fakeLocalDir, { recursive: true });
    const fakeLocalBin = path.join(fakeLocalDir, 'gbrain');
    fs.writeFileSync(
      fakeLocalBin,
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args[0] === "--version" || args[0] === "version") { console.log("gbrain 0.65.0"); process.exit(0); }',
        'if (args[0] === "whoami") { console.error("unknown command: whoami"); process.exit(1); }',
        'if (args[0] === "setup") { console.log(JSON.stringify({ skill_resolver: { mode: "on", status: "ok" } })); process.exit(0); }',
        'if (args[0] === "skills" && args[1] === "pin" && args[2] === "list") { console.log(JSON.stringify({ pins: [] })); process.exit(0); }',
        'console.log("{}"); process.exit(0);',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    const localSrcCheckout = path.join(root, 'gbrain-src-checkout');
    fs.mkdirSync(localSrcCheckout, { recursive: true });
    fs.mkdirSync(paths.gbrainDir, { recursive: true });
    fs.writeFileSync(paths.gbrainConfig, JSON.stringify({ engine: 'pglite', database_path: path.join(paths.gbrainDir, 'db') }, null, 2));
    const localEnv = {
      ...env,
      PATH: fakeLocalDir + path.delimiter + env.PATH,
      GBRAIN_ROOT: localSrcCheckout,
      GBRAIN_BIN: fakeLocalBin,
    };
    const rLocal = install(REPO, ['--yes', '--harness', 'codex', '--level', '0', '--no-schedule'], localEnv);
    expect(rLocal.status, rLocal.out).toBe(0);
    expect(readJson(paths.state).install_profile).toBe('gbrain');

    // Fix 2b (GBRAIN_ROOT only, GBRAIN_BIN unset): ambient GBRAIN_ROOT pointing to a source checkout falls back to PATH gbrain cleanly
    const rootOnlyMachine = makeBaseMachine('remote-root-only-compat');
    fs.mkdirSync(rootOnlyMachine.paths.gbrainDir, { recursive: true });
    fs.writeFileSync(rootOnlyMachine.paths.gbrainConfig, JSON.stringify({ engine: 'pglite', database_path: path.join(rootOnlyMachine.paths.gbrainDir, 'db') }, null, 2));
    const rootOnlyEnv = {
      ...rootOnlyMachine.env,
      PATH: fakeLocalDir + path.delimiter + rootOnlyMachine.env.PATH,
      GBRAIN_ROOT: localSrcCheckout,
    };
    delete rootOnlyEnv.GBRAIN_BIN;
    const rLocalRootOnly = install(REPO, ['--yes', '--harness', 'codex', '--level', '0', '--no-schedule'], rootOnlyEnv);
    expect(rLocalRootOnly.status, rLocalRootOnly.out).toBe(0);
    expect(readJson(rootOnlyMachine.paths.state).install_profile).toBe('gbrain');

    // Fix 4: probeCapabilitiesFallback throws on timeout/5xx/auth instead of degrading to capabilities_status: 'unknown', and empty neededOps stays unknown
    const fbTimeout = makeFakeLauncher(root, 'fb-timeout', {
      whoami: { transport: 'oauth', mcp_url: 'https://brain.example.test/mcp', scopes: ['read', 'write'], write_source: 'default' },
      capabilitiesError: { status: 1, stderr: 'fetch failed: ETIMEDOUT 503 Service Unavailable' },
    });
    expect(() => probeGbrainCapabilities(fbTimeout.binPath, { env, neededOps: ['search'] })).toThrow(/unreachable/i);

    const fbAuth = makeFakeLauncher(root, 'fb-auth', {
      whoami: { transport: 'oauth', mcp_url: 'https://brain.example.test/mcp', scopes: ['read', 'write'], write_source: 'default' },
      capabilitiesError: { status: 1, stderr: 'HTTP 401 Unauthorized invalid_token' },
    });
    expect(() => probeGbrainCapabilities(fbAuth.binPath, { env, neededOps: ['search'] })).toThrow(/authentication failed/i);

    const fbEmpty = makeFakeLauncher(root, 'fb-empty', {
      whoami: { transport: 'oauth', mcp_url: 'https://brain.example.test/mcp', scopes: ['read'] },
    });
    const emptyProbe = probeGbrainCapabilities(fbEmpty.binPath, { env, neededOps: [] });
    expect(emptyProbe.capabilities.capabilities_status).toBe('unknown');

    // Fix 6: evaluateRemoteSkillGrant fails closed on missing metadata, null remoteCaps, or unrecognized capabilities_status
    expect(evaluateRemoteSkillGrant({ brain_mode: 'required' }, { capabilities_status: 'verified', available_operations: ['search'] }).remote_admissible).toBe(false);
    expect(evaluateRemoteSkillGrant(BRAIN_MODES['daily-task-manager'], null).remote_admissible).toBe(false);
    expect(evaluateRemoteSkillGrant(BRAIN_MODES['daily-task-manager'], { capabilities_status: 'bogus_status' }).remote_admissible).toBe(false);

    // Fix 7: local transport rejects expectedUrl/expectedPrincipal; offline receipt rejects stdio; live whoami identity required
    const localTransport = makeFakeLauncher(root, 'local-transport', { whoami: ENVELOPES.localHost });
    expect(() => probeGbrainCapabilities(localTransport.binPath, { env, expectedUrl: 'https://brain.example.test/mcp' })).toThrow(/local transport/i);
    expect(() => probeGbrainCapabilities(localTransport.binPath, { env, expectedPrincipal: 'agent-1' })).toThrow(/local transport/i);

    const stdioReceipt = makeFakeLauncher(root, 'stdio-receipt', {
      whoamiError: { status: 1, stderr: 'ECONNREFUSED' },
      connection: { status: 'installed', verified: false, transport: 'stdio', mcp_url: 'https://brain.example.test/mcp', client_id: 'c1' },
    });
    expect(() => probeGbrainCapabilities(stdioReceipt.binPath, {
      env,
      gbrainRoot: stdioReceipt.launcherRoot,
      connection: { status: 'installed', verified: false, transport: 'stdio', mcp_url: 'https://brain.example.test/mcp', client_id: 'c1' },
      allowOfflineReceipt: true,
    })).toThrow(/unsupported transport/i);

    // Live whoami omitting principal must fail --expected-principal rather than trusting local harness-connection.json
    const noPrincipalWhoami = makeFakeLauncher(root, 'no-principal', {
      whoami: { transport: 'oauth', mcp_url: 'https://brain.example.test/mcp', scopes: ['read'], available_operations: MEMORY_READER_OPS },
      connection: { status: 'installed', verified: true, mcp_url: 'https://brain.example.test/mcp', client_id: 'stale-local-client' },
    });
    expect(() => probeGbrainCapabilities(noPrincipalWhoami.binPath, {
      env,
      gbrainRoot: noPrincipalWhoami.launcherRoot,
      connection: { status: 'installed', verified: true, mcp_url: 'https://brain.example.test/mcp', client_id: 'stale-local-client' },
      expectedPrincipal: 'stale-local-client',
    })).toThrow(/principal mismatch/i);

    // Live whoami client_id takes precedence over stale harness-connection.json client_id for remote_connection_id
    const rotatedWhoami = makeFakeLauncher(root, 'rotated-id', {
      whoami: { transport: 'oauth', mcp_url: 'https://brain.example.test/mcp', client_id: 'live-principal-B', scopes: ['read'], available_operations: MEMORY_READER_OPS },
      connection: { status: 'installed', verified: true, mcp_url: 'https://brain.example.test/mcp', client_id: 'stale-principal-A' },
    });
    const rotProbe = probeGbrainCapabilities(rotatedWhoami.binPath, {
      env,
      gbrainRoot: rotatedWhoami.launcherRoot,
      connection: { status: 'installed', verified: true, mcp_url: 'https://brain.example.test/mcp', client_id: 'stale-principal-A' },
    });
    expect(rotProbe.remote_connection_id).not.toBe(rotProbe.remote_receipt_id);

    // Fix 7: scheduled sync fails closed when bound remote launcher vanishes (never reused_cached)
    const vanishedHome = makeBaseMachine('remote-vanished');
    const vanishedLauncher = makeFakeLauncher(vanishedHome.root, 'vanish-brain', {
      whoami: ENVELOPES.memoryWriterFull,
      connection: { status: 'installed', verified: true, mcp_url: 'https://brain.example.test/mcp', client_id: 'v1' },
    });
    const rVanishInstall = install(REPO, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', vanishedLauncher.binPath, '--no-schedule'], vanishedHome.env);
    expect(rVanishInstall.status, rVanishInstall.out).toBe(0);
    // --allow-cached-remote rejects expectedUrl or rotated connection when unreachable
    fs.writeFileSync(vanishedLauncher.cfgFile, JSON.stringify({ whoamiError: { status: 1, stderr: 'fetch failed: ECONNREFUSED' } }, null, 2));
    const rCachedExpected = install(REPO, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', vanishedLauncher.binPath, '--allow-cached-remote', '--expected-url', 'https://brain.example.test/mcp', '--json', '--no-schedule'], vanishedHome.env);
    expect(rCachedExpected.status).toBe(1);
    expect(jsonError(rCachedExpected).code).toBe('GSKILLS_REMOTE_UNREACHABLE');
    fs.writeFileSync(path.join(vanishedLauncher.launcherRoot, '.gbrain', 'harness-connection.json'), JSON.stringify({ status: 'installed', verified: true, mcp_url: 'https://other-brain.example.test/mcp', client_id: 'v2' }, null, 2));
    const rCachedRotated = install(REPO, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', vanishedLauncher.binPath, '--allow-cached-remote', '--json', '--no-schedule'], vanishedHome.env);
    expect(rCachedRotated.status).toBe(1);
    expect(jsonError(rCachedRotated).code).toBe('GSKILLS_REMOTE_UNREACHABLE');

    // Vanished launcher throws GSKILLS_REMOTE_LAUNCHER_BROKEN in reprobeRemoteForSync even with scheduled: true
    fs.rmSync(vanishedLauncher.binPath);
    const { reprobeRemoteForSync } = require('../../lib/install/gbrain.mjs');
    expect(() => reprobeRemoteForSync(vanishedHome.paths, readJson(vanishedHome.paths.state), vanishedHome.env, { srcDir: REPO, scheduled: true })).toThrow(/missing or not executable/i);

    // Fix 3: OpenClaw gateway + install_profile: remote skips local openclaw-index/openclaw-pins and allows link-brain
    const ocHome = makeBaseMachine('remote-openclaw-gw');
    const ocBinDir = path.join(ocHome.root, 'oc-bin');
    const ocWsDir = path.join(ocHome.root, 'oc-ws');
    const ocStateDir = path.join(ocHome.root, 'openclaw-state');
    fs.mkdirSync(ocBinDir, { recursive: true });
    fs.mkdirSync(ocWsDir, { recursive: true });
    fs.mkdirSync(path.join(ocStateDir, 'gbrain', 'gbrain-skill-resolver'), { recursive: true });
    fs.writeFileSync(
      path.join(ocStateDir, 'gbrain', 'gbrain-skill-resolver', 'index.js'),
      'const HOME = ' + JSON.stringify(ocHome.paths.gbrainDir) + ';\nconst PLUGIN_VERSION = "2";\n',
    );
    fs.writeFileSync(path.join(ocStateDir, 'openclaw.json'), JSON.stringify({ plugins: { entries: { 'gbrain-skill-resolver': { enabled: true } } } }, null, 2));
    const ocExtraFile = path.join(ocHome.root, 'oc-extra.json');
    fs.writeFileSync(ocExtraFile, '[]');
    const ocStubImpl = path.join(ocHome.root, 'fake-openclaw.mjs');
    fs.writeFileSync(ocStubImpl, [
      'import fs from "node:fs";',
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { console.log("openclaw 2026.5.1"); process.exit(0); }',
      'if (args[0] === "agents" && args[1] === "list") { console.log(JSON.stringify([{ id: "main" }])); process.exit(0); }',
      'if (args[0] === "config" && args[1] === "get" && args[2] === "agents") { console.log(JSON.stringify({ defaults: { workspace: ' + JSON.stringify(ocWsDir) + ' } })); process.exit(0); }',
      'if (args[0] === "config" && args[1] === "get" && args[2] === "skills.load.extraDirs") { console.log(fs.readFileSync(' + JSON.stringify(ocExtraFile) + ', "utf8")); process.exit(0); }',
      'if (args[0] === "config" && args[1] === "set" && args[2] === "skills.load.extraDirs") { fs.writeFileSync(' + JSON.stringify(ocExtraFile) + ', args[3] || "[]"); process.exit(0); }',
      'if (args[0] === "skills" && args[1] === "list") { console.log(JSON.stringify({ skills: [] })); process.exit(0); }',
      'console.log("{}"); process.exit(0);',
    ].join('\n') + '\n', { mode: 0o755 });
    fs.writeFileSync(path.join(ocBinDir, 'openclaw'), '#!/bin/sh\nexec ' + shellQuote(process.execPath) + ' ' + shellQuote(ocStubImpl) + ' "$@"\n', { mode: 0o755 });
    const ocEnv = { ...ocHome.env, PATH: ocBinDir + path.delimiter + ocHome.env.PATH, OPENCLAW_STATE_DIR: ocStateDir };
    const ocLauncher = makeFakeLauncher(ocHome.root, 'oc-remote', {
      whoami: ENVELOPES.memoryWriterFull,
      connection: { status: 'installed', verified: true, mcp_url: 'https://brain.example.test/mcp', client_id: 'oc-1' },
    });
    const rOcInstall = install(REPO, ['--yes', '--harness', 'openclaw', '--install-profile', 'remote', '--gbrain-bin', ocLauncher.binPath, '--no-schedule'], ocEnv);
    expect(rOcInstall.status, rOcInstall.out).toBe(0);
    expect(readJson(ocHome.paths.state).install_profile).toBe('remote');
    // Remote OpenClaw refuses --level 1 before mutating disk
    const rOcLevel = gskills(['level', '1', '--json'], ocEnv);
    expect(rOcLevel.status).toBe(1);
    // Remote OpenClaw allows link-brain rotation
    const rOcLink = gskills(['link-brain', '--gbrain-bin', ocLauncher.binPath, '--yes'], ocEnv);
    expect(rOcLink.status, rOcLink.out).toBe(0);

    // Fix 8: same-commit remote sync re-probe restamps state.json so gskills rollback without --force succeeds
    const rbHome = makeBaseMachine('remote-sync-rollback');
    const rbOrigin = path.join(rbHome.root, 'origin');
    fs.cpSync(REPO, rbOrigin, { recursive: true, filter: (s) => !s.includes(path.sep + '.git') && !s.includes(path.sep + 'node_modules') });
    const gitBin = whichReal('git');
    const { spawnSync } = require('node:child_process');
    const git = (args) => {
      const r = spawnSync(gitBin, args, { cwd: rbOrigin, encoding: 'utf8', env: { ...rbHome.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' } });
      if (r.status !== 0) throw new Error(r.stderr || r.stdout);
      return r.stdout.trim();
    };
    git(['init', '-b', 'main']);
    git(['add', '.']);
    git(['commit', '-m', 'seed']);
    const rbLauncher = makeFakeLauncher(rbHome.root, 'rb-brain', {
      whoami: ENVELOPES.memoryWriterFull,
      connection: { status: 'installed', verified: true, mcp_url: 'https://brain.example.test/mcp', client_id: 'rb-1' },
    });
    const rRbInit = install(rbOrigin, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', rbLauncher.binPath, '--sync-channel', 'main', '--no-schedule'], rbHome.env);
    expect(rRbInit.status, rRbInit.out).toBe(0);
    // Same-commit scheduled sync re-probes and rewrites state.json under install.lock + restamp
    const rRbSync = gskills(['sync', '--scheduled', '--channel', 'main', '--origin', rbOrigin, '--json'], rbHome.env);
    expect([0, 4]).toContain(rRbSync.status);
    const rbSyncDoc = JSON.parse(rRbSync.stdout);
    expect(rbSyncDoc.data?.remote_sync?.reprobed).toBe(true);
    // Subsequent rollback without --force must NOT fail with GSKILLS_ROLLBACK_BLOCKED
    const rRbBack = gskills(['rollback'], rbHome.env);
    expect(rRbBack.status, rRbBack.out).toBe(0);
  });

  test('PR 2 installer corner cases: unverified reindex restamp, endpoint/missing-receipt cached-remote guard, --expected-url without gbrain, remote OpenClaw gateway upgrade & --config-plan --level > 0, OpenClaw workspace link-brain --install-profile gbrain, and Hermes gbrain-split uninstall', () => {
    const { reprobeRemoteForSync } = require('../../lib/install/gbrain.mjs');
    const { spawnSync } = require('node:child_process');
    const gitBin = whichReal('git');

    // 1. Same-commit unverified -> verified sync reindexes standalone catalogs and restamps them so rollback without --force succeeds
    const unvHome = makeBaseMachine('remote-unv-restamp');
    const unvOrigin = path.join(unvHome.root, 'origin');
    fs.cpSync(REPO, unvOrigin, { recursive: true, filter: (s) => !s.includes(path.sep + '.git') && !s.includes(path.sep + 'node_modules') });
    const gitUnv = (args) => {
      const r = spawnSync(gitBin, args, { cwd: unvOrigin, encoding: 'utf8', env: { ...unvHome.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' } });
      if (r.status !== 0) throw new Error(r.stderr || r.stdout);
      return r.stdout.trim();
    };
    gitUnv(['init', '-b', 'main']);
    gitUnv(['add', '.']);
    gitUnv(['commit', '-m', 'seed']);
    const unvLauncher = makeFakeLauncher(unvHome.root, 'unv-brain', {
      whoamiError: { status: 1, stderr: 'fetch failed: ECONNREFUSED offline staging' },
      connection: { status: 'installed', verified: false, mcp_url: 'https://brain.example.test/mcp', client_id: 'unv-1' },
    });
    const rUnvInit = install(unvOrigin, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', unvLauncher.binPath, '--sync-channel', 'main', '--no-schedule'], unvHome.env);
    expect(rUnvInit.status, rUnvInit.out).toBe(0);
    expect(readJson(unvHome.paths.state).remote_probe).toBe('unverified');
    // Bring launcher online with full memoryWriterFull so skill set stays identical (no full reinstall) while rp.wasUnverified triggers reindexStandaloneCatalogs
    fs.writeFileSync(unvLauncher.cfgFile, JSON.stringify({ whoami: ENVELOPES.memoryWriterFull }, null, 2));
    const rUnvSync = gskills(['sync', '--channel', 'main', '--origin', unvOrigin, '--json'], unvHome.env);
    expect([0, 4]).toContain(rUnvSync.status);
    expect(readJson(unvHome.paths.state).remote_probe).toBe('verified');
    const rUnvBack = gskills(['rollback'], unvHome.env);
    expect(rUnvBack.status, rUnvBack.out).toBe(0);

    // 2. --allow-cached-remote & reprobeRemoteForSync enforce fail-closed endpoint and missing-receipt rotation guards
    const rotHome = makeBaseMachine('remote-endpoint-guard');
    const rotLauncher = makeFakeLauncher(rotHome.root, 'rot-brain', {
      whoami: ENVELOPES.memoryWriterFull,
      connection: { status: 'installed', verified: true, endpoint: 'https://brain-a.example.test/mcp', client_id: 'p-1' },
    });
    const rRotInit = install(REPO, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', rotLauncher.binPath, '--no-schedule'], rotHome.env);
    expect(rRotInit.status, rRotInit.out).toBe(0);
    // Make launcher unreachable
    fs.writeFileSync(rotLauncher.cfgFile, JSON.stringify({ whoamiError: { status: 1, stderr: 'fetch failed: ECONNREFUSED' } }, null, 2));
    const rotState = readJson(rotHome.paths.state);
    // Matching endpoint receipt -> reprobeRemoteForSync scheduled reuses cached caps
    const okCached = reprobeRemoteForSync(rotHome.paths, rotState, rotHome.env, { srcDir: REPO, scheduled: true });
    expect(okCached.reused_cached).toBe(true);
    // Rotate endpoint field -> both reprobeRemoteForSync and --allow-cached-remote fail closed
    const connPath = path.join(rotLauncher.launcherRoot, '.gbrain', 'harness-connection.json');
    fs.writeFileSync(connPath, JSON.stringify({ status: 'installed', verified: true, endpoint: 'https://brain-b.example.test/mcp', client_id: 'p-1' }, null, 2));
    expect(() => reprobeRemoteForSync(rotHome.paths, rotState, rotHome.env, { srcDir: REPO, scheduled: true })).toThrow(/unreachable/i);
    const rRotEndpoint = install(REPO, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', rotLauncher.binPath, '--allow-cached-remote', '--json', '--no-schedule'], rotHome.env);
    expect(rRotEndpoint.status).toBe(1);
    expect(jsonError(rRotEndpoint).code).toBe('GSKILLS_REMOTE_UNREACHABLE');
    // Delete receipt entirely -> missing receipt fails closed in both paths
    fs.rmSync(connPath);
    expect(() => reprobeRemoteForSync(rotHome.paths, rotState, rotHome.env, { srcDir: REPO, scheduled: true })).toThrow(/unreachable/i);
    const rRotMissing = install(REPO, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', rotLauncher.binPath, '--allow-cached-remote', '--json', '--no-schedule'], rotHome.env);
    expect(rRotMissing.status).toBe(1);
    expect(jsonError(rRotMissing).code).toBe('GSKILLS_REMOTE_UNREACHABLE');
    // Different ambient GBRAIN_BIN while unreachable -> fails closed in reprobeRemoteForSync
    fs.writeFileSync(connPath, JSON.stringify({ status: 'installed', verified: true, endpoint: 'https://brain-a.example.test/mcp', client_id: 'p-1' }, null, 2));
    const altLauncher = makeFakeLauncher(rotHome.root, 'alt-brain', {
      whoamiError: { status: 1, stderr: 'fetch failed: ECONNREFUSED' },
      connection: { status: 'installed', verified: true, endpoint: 'https://brain-a.example.test/mcp', client_id: 'p-1' },
    });
    expect(() => reprobeRemoteForSync(rotHome.paths, rotState, { ...rotHome.env, GBRAIN_BIN: altLauncher.binPath }, { srcDir: REPO, scheduled: true })).toThrow(/unreachable/i);

    // 3. --expected-url without --install-profile remote when gbrain is missing fails closed (never silently installs standalone)
    const expHome = makeBaseMachine('remote-expected-url-missing');
    const rExpMissing = install(REPO, ['--yes', '--harness', 'codex', '--expected-url', 'https://brain.example.test/mcp', '--json', '--no-schedule'], expHome.env);
    expect(rExpMissing.status).toBe(1);
    expect(jsonError(rExpMissing).code).toBe('GSKILLS_REMOTE_NOT_CONFIGURED');
    expect(fs.existsSync(expHome.paths.state)).toBe(false);

    // 4. OpenClaw workspace: link-brain --install-profile gbrain is refused (never silently downgrades to standalone)
    const ocWsHome = makeBaseMachine('remote-oc-ws-link');
    const ocWsBinDir = path.join(ocWsHome.root, 'oc-bin');
    const ocWsDir = path.join(ocWsHome.root, 'oc-ws');
    fs.mkdirSync(ocWsBinDir, { recursive: true });
    fs.mkdirSync(ocWsDir, { recursive: true });
    fs.writeFileSync(path.join(ocWsBinDir, 'openclaw'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "openclaw 2026.5.1"; exit 0; fi\necho "{}"\n', { mode: 0o755 });
    const ocWsEnv = { ...ocWsHome.env, PATH: ocWsBinDir + path.delimiter + ocWsHome.env.PATH, OPENCLAW_STATE_DIR: path.join(ocWsHome.root, 'oc-state') };
    const ocWsLauncher = makeFakeLauncher(ocWsHome.root, 'oc-ws-brain', {
      whoami: ENVELOPES.memoryWriterFull,
      connection: { status: 'installed', verified: true, mcp_url: 'https://brain.example.test/mcp', client_id: 'oc-ws-1' },
    });
    const rOcWsInit = install(REPO, ['--yes', '--harness', 'openclaw', '--openclaw-workspace', ocWsDir, '--install-profile', 'remote', '--gbrain-bin', ocWsLauncher.binPath, '--no-schedule'], ocWsEnv);
    expect(rOcWsInit.status, rOcWsInit.out).toBe(0);
    const rOcWsBadLink = gskills(['link-brain', '--install-profile', 'gbrain', '--json'], ocWsEnv);
    expect(rOcWsBadLink.status).not.toBe(0);
    expect(jsonError(rOcWsBadLink).code).toBe('GSKILLS_USAGE');
    expect(readJson(ocWsHome.paths.state).install_profile).toBe('remote');

    // 5. Remote OpenClaw gateway: refuses --config-plan --level > 0, and upgrades without --gbrain-bin stay in remote gateway mode
    const ocGwHome = makeBaseMachine('remote-oc-gw-upg');
    const ocGwBinDir = path.join(ocGwHome.root, 'oc-bin');
    const ocGwWsDir = path.join(ocGwHome.root, 'oc-ws');
    const ocGwStateDir = path.join(ocGwHome.root, 'openclaw-state');
    fs.mkdirSync(ocGwBinDir, { recursive: true });
    fs.mkdirSync(ocGwWsDir, { recursive: true });
    fs.mkdirSync(path.join(ocGwStateDir, 'gbrain', 'gbrain-skill-resolver'), { recursive: true });
    fs.writeFileSync(path.join(ocGwStateDir, 'gbrain', 'gbrain-skill-resolver', 'index.js'), 'const HOME = ' + JSON.stringify(ocGwHome.paths.gbrainDir) + ';\nconst PLUGIN_VERSION = "2";\n');
    fs.writeFileSync(path.join(ocGwStateDir, 'openclaw.json'), JSON.stringify({ plugins: { entries: { 'gbrain-skill-resolver': { enabled: true } } } }, null, 2));
    const ocGwExtra = path.join(ocGwHome.root, 'oc-extra.json');
    fs.writeFileSync(ocGwExtra, '[]');
    const ocGwStub = path.join(ocGwHome.root, 'fake-oc.mjs');
    fs.writeFileSync(ocGwStub, [
      'import fs from "node:fs";',
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { console.log("openclaw 2026.5.1"); process.exit(0); }',
      'if (args[0] === "agents" && args[1] === "list") { console.log(JSON.stringify([{ id: "main" }])); process.exit(0); }',
      'if (args[0] === "config" && args[1] === "get" && args[2] === "agents") { console.log(JSON.stringify({ defaults: { workspace: ' + JSON.stringify(ocGwWsDir) + ' } })); process.exit(0); }',
      'if (args[0] === "config" && args[1] === "get" && args[2] === "skills.load.extraDirs") { console.log(fs.readFileSync(' + JSON.stringify(ocGwExtra) + ', "utf8")); process.exit(0); }',
      'if (args[0] === "config" && args[1] === "set" && args[2] === "skills.load.extraDirs") { fs.writeFileSync(' + JSON.stringify(ocGwExtra) + ', args[3] || "[]"); process.exit(0); }',
      'if (args[0] === "skills" && args[1] === "list") { console.log(JSON.stringify({ skills: [] })); process.exit(0); }',
      'console.log("{}"); process.exit(0);',
    ].join('\n') + '\n', { mode: 0o755 });
    fs.writeFileSync(path.join(ocGwBinDir, 'openclaw'), '#!/bin/sh\nexec ' + shellQuote(process.execPath) + ' ' + shellQuote(ocGwStub) + ' "$@"\n', { mode: 0o755 });
    const ocGwEnv = { ...ocGwHome.env, PATH: ocGwBinDir + path.delimiter + ocGwHome.env.PATH, OPENCLAW_STATE_DIR: ocGwStateDir };
    const ocGwLauncher = makeFakeLauncher(ocGwHome.root, 'oc-gw-brain', {
      whoami: ENVELOPES.memoryWriterFull,
      connection: { status: 'installed', verified: true, mcp_url: 'https://brain.example.test/mcp', client_id: 'oc-gw-1' },
    });
    // --config-plan --level 2 on remote OpenClaw must be refused before mutating disk
    const rOcCfgPlan = install(REPO, ['--yes', '--harness', 'openclaw', '--install-profile', 'remote', '--gbrain-bin', ocGwLauncher.binPath, '--config-plan', '--level', '2', '--json', '--no-schedule'], ocGwEnv);
    expect(rOcCfgPlan.status).not.toBe(0);
    expect(fs.existsSync(ocGwHome.paths.state)).toBe(false);
    // Initial remote gateway install, then upgrade WITHOUT repeating --gbrain-bin or --install-profile remote
    const rOcGwInit = install(REPO, ['--yes', '--harness', 'openclaw', '--install-profile', 'remote', '--gbrain-bin', ocGwLauncher.binPath, '--no-schedule'], ocGwEnv);
    expect(rOcGwInit.status, rOcGwInit.out).toBe(0);
    const rOcGwUpg = install(REPO, ['--yes', '--harness', 'openclaw', '--no-schedule'], ocGwEnv);
    expect(rOcGwUpg.status, rOcGwUpg.out).toBe(0);
    const ocGwStAfter = readJson(ocGwHome.paths.state);
    expect(ocGwStAfter.install_profile).toBe('remote');
    expect(ocGwStAfter.harnesses.openclaw.standalone_workspace).toBeUndefined();

    // 6. Hermes gbrain-split uninstall on remote profile completes cleanly without looping when no local GBrain artifacts exist
    const hHome = makeBaseMachine('remote-hermes-split-uninst');
    const hBinDir = path.join(hHome.root, 'h-bin');
    const hDir = path.join(hHome.root, 'hermes-home');
    fs.mkdirSync(hBinDir, { recursive: true });
    fs.mkdirSync(hDir, { recursive: true });
    fs.writeFileSync(path.join(hBinDir, 'hermes'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "hermes-agent 0.9.0"; exit 0; fi\nexit 0\n', { mode: 0o755 });
    // Pre-existing GBrain marker in Hermes config.yaml causes gbrain_coexistence: 'gbrain-split'
    fs.writeFileSync(path.join(hDir, 'config.yaml'), '# gbrain:turn-rule:begin\nhooks:\n  pre_llm_call: []\n# gbrain:turn-rule:end\n');
    const hEnv = { ...hHome.env, PATH: hBinDir + path.delimiter + hHome.env.PATH, HERMES_HOME: hDir };
    const hLauncher = makeFakeLauncher(hHome.root, 'h-brain', {
      whoami: ENVELOPES.memoryWriterFull,
      connection: { status: 'installed', verified: true, mcp_url: 'https://brain.example.test/mcp', client_id: 'h-1' },
    });
    const rHInit = install(REPO, ['--yes', '--harness', 'hermes', '--install-profile', 'remote', '--gbrain-bin', hLauncher.binPath, '--no-schedule'], hEnv);
    expect(rHInit.status, rHInit.out).toBe(0);
    const hState = readJson(hHome.paths.state);
    expect(hState.install_profile).toBe('remote');
    expect(hState.harnesses.hermes.gbrain_coexistence).toBe('gbrain-split');
    const rHUn = gskills(['uninstall', '--yes'], hEnv);
    expect(rHUn.status, rHUn.out).toBe(0);
    expect(fs.existsSync(hHome.paths.state)).toBe(false);

    // 7. canReuseCachedRemote allows reuse for receiptless remote launchers (explicit remote_receipt_id: null)
    const { canReuseCachedRemote } = require('../../lib/install/gbrain.mjs');
    const receiptlessState = {
      install_profile: 'remote',
      gbrain_bin: ocGwLauncher.binPath,
      remote_connection_id: 'live-conn-digest',
      remote_receipt_id: null,
      remote_capabilities: { capabilities_status: 'verified', available_operations: ['query'] },
    };
    expect(canReuseCachedRemote(receiptlessState, { bin: ocGwLauncher.binPath, connection: null })).toBe(true);
    expect(canReuseCachedRemote(receiptlessState, { bin: ocGwLauncher.binPath, connection: { mcp_url: 'https://new.example.test/mcp', client_id: 'c1' } })).toBe(false);

    // 8. OpenClaw --install-profile gbrain without gbrain on PATH reports GSKILLS_GBRAIN_MISSING (not standalone workspace GSKILLS_USAGE)
    const ocNoGbHome = makeBaseMachine('oc-gbrain-missing');
    const ocNoGbBin = path.join(ocNoGbHome.root, 'oc-bin');
    const ocNoGbState = path.join(ocNoGbHome.root, 'oc-state');
    const ocNoGbWs = path.join(ocNoGbHome.root, 'oc-ws');
    fs.mkdirSync(ocNoGbBin, { recursive: true });
    fs.mkdirSync(ocNoGbState, { recursive: true });
    fs.mkdirSync(ocNoGbWs, { recursive: true });
    fs.writeFileSync(path.join(ocNoGbBin, 'openclaw'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "openclaw 2026.5.1"; exit 0; fi\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "agents" ]; then echo ' + JSON.stringify(JSON.stringify({ defaults: { workspace: ocNoGbWs } })) + '; exit 0; fi\necho "{}"\n', { mode: 0o755 });
    const ocNoGbEnv = { ...ocNoGbHome.env, PATH: ocNoGbBin + path.delimiter + ocNoGbHome.env.PATH, OPENCLAW_STATE_DIR: ocNoGbState };
    const rOcNoGb = install(REPO, ['--yes', '--harness', 'openclaw', '--install-profile', 'gbrain', '--json', '--no-schedule'], ocNoGbEnv);
    expect(rOcNoGb.status).toBe(1);
    expect(jsonError(rOcNoGb).code).toBe('GSKILLS_GBRAIN_MISSING');

    // 9. Legacy pre-remote_receipt_id state preserves receipt identity across --allow-cached-remote upgrade
    const legacyStatePath = rotHome.paths.state;
    const legacyState = readJson(legacyStatePath);
    legacyState.remote_connection_id = legacyState.remote_receipt_id;
    delete legacyState.remote_receipt_id;
    writeJson(legacyStatePath, legacyState);
    fs.writeFileSync(connPath, JSON.stringify({ status: 'installed', verified: true, endpoint: 'https://brain-a.example.test/mcp', client_id: 'p-1' }, null, 2));
    const rLegacyCached = install(REPO, ['--yes', '--harness', 'codex', '--install-profile', 'remote', '--gbrain-bin', rotLauncher.binPath, '--allow-cached-remote', '--json', '--no-schedule'], rotHome.env);
    expect(rLegacyCached.status, rLegacyCached.out).toBe(0);
    const legacyAfter = readJson(legacyStatePath);
    expect(legacyAfter.remote_receipt_id).toBe(legacyState.remote_connection_id);
    expect(canReuseCachedRemote(legacyAfter, { bin: rotLauncher.binPath, connection: { endpoint: 'https://brain-a.example.test/mcp', client_id: 'p-1' } })).toBe(true);
    expect(canReuseCachedRemote(legacyAfter, { bin: rotLauncher.binPath, connection: null })).toBe(false);

    // 10. Standalone/remote Hermes uninstall with leftover local GBrain artifacts and deleted ~/.gbrain/config.json recovers with --force
    const fHome = makeBaseMachine('hermes-force-missing-gbrain');
    const fBinDir = path.join(fHome.root, 'f-bin');
    const fDir = path.join(fHome.root, 'hermes-home');
    fs.mkdirSync(fBinDir, { recursive: true });
    fs.mkdirSync(fDir, { recursive: true });
    fs.writeFileSync(path.join(fBinDir, 'hermes'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "hermes-agent 0.9.0"; exit 0; fi\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(fDir, 'config.yaml'), '# gbrain:turn-rule:begin\nhooks:\n  pre_llm_call: []\n# gbrain:turn-rule:end\n');
    const fEnv = { ...fHome.env, PATH: fBinDir + path.delimiter + fHome.env.PATH, HERMES_HOME: fDir };
    expect(install(REPO, ['--yes', '--harness', 'codex,hermes', '--standalone', '--no-schedule'], fEnv).status).toBe(0);
    const fSt = readJson(fHome.paths.state);
    fSt.gbrain_pins = { 'hermes-user': ['qr-code'] };
    fSt.harnesses.hermes.gbrain_coexistence = 'standalone';
    fSt.harnesses.hermes.gbrain_reindex_pending = true;
    fSt.harnesses.hermes.owned = { ...(fSt.harnesses.hermes.owned ?? {}), gbrain_resolver_dirs_added: ['/tmp/old-dir'] };
    writeJson(fHome.paths.state, fSt);
    // Per-harness uninstall without --force preserves gbrain_resolver_dirs_added (even when gbrain_coexistence !== 'gbrain-split') and hints --force
    const rFPerH = gskills(['uninstall', '--harness', 'hermes', '--yes'], fEnv);
    expect(rFPerH.status).not.toBe(0);
    expect(rFPerH.out).toContain('--force');
    expect(readJson(fHome.paths.state).pending_detach?.hermes?.owned?.gbrain_resolver_dirs_added).toEqual(['/tmp/old-dir']);
    // Full uninstall without --force keeps pending_detach.hermes AND gbrain_pins and surfaces --force hint
    const rFNoForce = gskills(['uninstall', '--yes'], fEnv);
    expect(rFNoForce.status).not.toBe(0);
    expect(rFNoForce.out).toContain('--force');
    expect(fs.existsSync(fHome.paths.state)).toBe(true);
    const fStAfterNoForce = readJson(fHome.paths.state);
    expect(fStAfterNoForce.gbrain_pins?.['hermes-user']).toEqual(['qr-code']);
    const keptHermesRec = fStAfterNoForce.harnesses?.hermes ?? fStAfterNoForce.pending_detach?.hermes;
    expect(keptHermesRec?.owned?.gbrain_resolver_dirs_added).toEqual(['/tmp/old-dir']);
    // With --force, recovers cleanly when local ~/.gbrain/config.json is absent
    const rFForce = gskills(['uninstall', '--force', '--yes'], fEnv);
    expect(rFForce.status, rFForce.out).toBe(0);
    expect(fs.existsSync(fHome.paths.state)).toBe(false);

    // 11 (#3, #4, #7). Same-commit online sync: Object.hasOwn clears stale gbrain_root/binding fields, reindex failure preserves remote_probe: 'unverified', and concurrent profile switch under install.lock is never clobbered
    const sHome = makeBaseMachine('sync-p3-hardening');
    const sLauncher = makeFakeLauncher(sHome.root, 'sync-p3-brain', {
      whoamiError: { status: 1, stderr: 'fetch failed: ECONNREFUSED' },
      connection: { status: 'installed', verified: false, mcp_url: 'https://brain-sync.example.test/mcp', client_id: 'sync-1' },
    });
    const sUnverified = install(unvOrigin, [
      '--yes', '--harness', 'codex', '--install-profile', 'remote',
      '--gbrain-bin', sLauncher.binPath, '--sync-channel', 'main', '--no-schedule',
    ], sHome.env);
    expect(sUnverified.status, sUnverified.out).toBe(0);
    expect(readJson(sHome.paths.state).remote_probe).toBe('unverified');
    // Bring launcher online with NO connection receipt and NO url/client_id on whoami -> probeResult has remote_connection_id: null, remote_receipt_id: null
    const noIdWhoami = { ...ENVELOPES.memoryWriterFull };
    delete noIdWhoami.mcp_url;
    delete noIdWhoami.url;
    delete noIdWhoami.client_id;
    delete noIdWhoami.principal;
    delete noIdWhoami.agent;
    delete noIdWhoami.subject;
    fs.rmSync(path.join(sLauncher.launcherRoot, '.gbrain', 'harness-connection.json'), { force: true });
    fs.writeFileSync(sLauncher.cfgFile, JSON.stringify({ whoami: noIdWhoami }, null, 2));
    const sSt0 = readJson(sHome.paths.state);
    expect(sSt0.remote_connection_id).toBeTruthy();
    const codexCatDir = path.join(sSt0.resolver_state_root ?? sHome.paths.gskills, 'skill-index', sSt0.harnesses?.codex?.catalog ?? 'codex-user');
    expect(fs.existsSync(codexCatDir)).toBe(true);
    // Block reindex by replacing the catalog directory with a regular file (making index rebuild return ok: false)
    const savedCatBackup = path.join(sHome.root, 'codex-cat-backup');
    fs.renameSync(codexCatDir, savedCatBackup);
    fs.writeFileSync(codexCatDir, 'not-a-directory');
    const rFailIdx = gskills(['sync', '--channel', 'main', '--origin', unvOrigin, '--json'], sHome.env);
    expect([0, 4]).toContain(rFailIdx.status);
    const sStAfterFail = readJson(sHome.paths.state);
    expect(sStAfterFail.remote_probe).toBe('unverified');
    // Stale remote_connection_id and remote_receipt_id were cleared to null via Object.hasOwn (never kept stale via ??)
    expect(sStAfterFail.remote_connection_id).toBeNull();
    expect(sStAfterFail.remote_receipt_id).toBeNull();
    // Restore real catalog dir and re-run sync: reindex retries and flips remote_probe to 'verified'
    fs.rmSync(codexCatDir, { force: true });
    fs.renameSync(savedCatBackup, codexCatDir);
    const rOkIdx = gskills(['sync', '--channel', 'main', '--origin', unvOrigin, '--json'], sHome.env);
    expect([0, 4]).toContain(rOkIdx.status);
    expect(readJson(sHome.paths.state).remote_probe).toBe('verified');

    // Concurrent profile switch during sync probe: fake gbrain flips state.json to standalone mid-probe; sync must not clobber it back
    const rHome = makeBaseMachine('sync-p3-concurrent-race');
    const rLauncher = makeFakeLauncher(rHome.root, 'sync-race-brain', {
      whoami: ENVELOPES.memoryWriterFull,
      connection: { status: 'installed', verified: true, mcp_url: 'https://brain-race.example.test/mcp', client_id: 'race-1' },
    });
    expect(install(unvOrigin, [
      '--yes', '--harness', 'codex', '--install-profile', 'remote',
      '--gbrain-bin', rLauncher.binPath, '--sync-channel', 'main', '--no-schedule',
    ], rHome.env).status).toBe(0);
    // Wrap the launcher so during sync's whoami probe it simulates a concurrent profile switch to standalone
    const raceBin = path.join(rHome.root, 'race-gbrain');
    const raceFlipJs = path.join(rHome.root, 'flip-state.mjs');
    fs.writeFileSync(raceFlipJs, [
      'import fs from "node:fs";',
      'const p = process.env.RACE_FLIP_STATE;',
      'const s = JSON.parse(fs.readFileSync(p, "utf8"));',
      's.install_profile = "standalone";',
      's.installed_at = "2099-01-01T00:00:00.000Z";',
      'delete s.remote_probe;',
      'fs.writeFileSync(p, JSON.stringify(s, null, 2));',
    ].join('\n') + '\n');
    fs.writeFileSync(raceBin, [
      '#!/bin/sh',
      'if [ "$1" = "whoami" ] && [ -n "$RACE_FLIP_STATE" ]; then',
      '  node ' + JSON.stringify(raceFlipJs),
      'fi',
      'exec ' + JSON.stringify(rLauncher.binPath) + ' "$@"',
    ].join('\n') + '\n', { mode: 0o755 });
    const rSt0 = readJson(rHome.paths.state);
    rSt0.gbrain_bin = raceBin;
    rSt0.remote_probe = 'unverified';
    writeJson(rHome.paths.state, rSt0);
    const rRace = gskills(['sync', '--channel', 'main', '--origin', unvOrigin, '--json'], { ...rHome.env, RACE_FLIP_STATE: rHome.paths.state });
    expect([0, 4]).toContain(rRace.status);
    const rStAfter = readJson(rHome.paths.state);
    expect(rStAfter.install_profile).toBe('standalone');
    expect(rStAfter.installed_at).toBe('2099-01-01T00:00:00.000Z');
    expect(rStAfter.remote_probe).toBeUndefined();
  });
});
