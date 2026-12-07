import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CREDENTIALS_CONTRACT_VERSION,
  CompositeCredentialProvider,
  CredentialError,
  EnvCredentialProvider,
  GBrainCliCredentialProvider,
  PROVIDER_SLUG_RE,
  aggregateReadiness,
  looksLikeSecret,
  parseCredentialRequirements,
} from '@gskills/core/credentials';
import {
  MAX_YAML_DEPTH,
  MAX_YAML_FRONTMATTER_BYTES,
  YamlAliasBoundError,
  YamlLimitError,
  extractFrontmatter,
  loadBoundedYaml,
  parseSkillDoc,
} from '@gskills/core/yaml';
import { ResolverError } from '@gskills/core/resolver';
import { runCredentialProviderContractTests } from '@gskills/core/testing';

test('PROVIDER_SLUG_RE allows 1-char slug "x" and rejects invalid slugs', () => {
  for (const ok of ['x', 'exa', 'google_gemini', 'aws_s3', 'backblaze_b2', 'my-provider-1']) {
    assert.equal(PROVIDER_SLUG_RE.test(ok), true, ok);
  }
  for (const bad of ['', 'X', '1abc', '_lead', '-lead', 'has space', 'a'.repeat(49)]) {
    assert.equal(PROVIDER_SLUG_RE.test(bad), false, bad);
  }
});

test('parseCredentialRequirements validates schema, multi-provider explicit env_fallback, and rejects secret literals', () => {
  const valid = parseCredentialRequirements(
    [
      {
        provider: 'x',
        kind: 'bearer',
        scopes: ['tweets:read'],
        mutating: false,
        offline_capable: true,
        via: 'direct',
        env_fallback: 'X_BEARER_TOKEN',
      },
    ],
    { strict: true },
  );
  assert.deepEqual(valid.problems, []);
  assert.equal(valid.credentials.length, 1);
  assert.equal(valid.credentials[0].provider, 'x');

  // Round-2 Amendment #5: multi-provider skills require explicit env_fallback
  const multiMissingFallback = parseCredentialRequirements(
    [
      { provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true },
      { provider: 'firecrawl', kind: 'api_key', scopes: ['scrape:read'], mutating: false, offline_capable: true },
    ],
    { skillEnv: ['EXA_API_KEY', 'FIRECRAWL_API_KEY'], strict: true },
  );
  assert.equal(multiMissingFallback.problems.length, 2);
  assert.match(multiMissingFallback.problems[0], /explicit env_fallback/);

  // Single-provider implicit env_fallback allowed when skillEnv has exactly 1 var
  const singleImplicit = parseCredentialRequirements(
    [{ provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true }],
    { skillEnv: ['EXA_API_KEY'], strict: true },
  );
  assert.deepEqual(singleImplicit.problems, []);

  // Reject secret-looking literals
  const fakeToken = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'].join('-');
  assert.equal(looksLikeSecret(fakeToken), true);
  const withSecret = parseCredentialRequirements(
    [{ provider: 'exa', kind: 'api_key', scopes: [fakeToken], mutating: false, offline_capable: false, env_fallback: 'EXA_API_KEY' }],
    { strict: true },
  );
  assert.ok(withSecret.problems.some((p) => p.includes('secret')));

  // Connector requires env_fallback: null or omitted
  const badConnector = parseCredentialRequirements(
    [{ provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: 'GOOGLE_TOKEN' }],
    { strict: true },
  );
  assert.ok(badConnector.problems.some((p) => p.includes('null or omitted')));
});

test('EnvCredentialProvider passes full contract suite and handles blank-as-unset, implicit single-provider, and connectors', async () => {
  const result = await runCredentialProviderContractTests((scenario) => {
    const env = {};
    for (const [provider, secret] of Object.entries(scenario.configured)) {
      const varName = scenario.envVarByProvider[provider];
      if (varName) env[varName] = secret;
    }
    for (const [provider, blankVal] of Object.entries(scenario.blank ?? {})) {
      const varName = scenario.envVarByProvider[provider];
      if (varName) env[varName] = blankVal;
    }
    return new EnvCredentialProvider({ env, now: () => new Date('2026-12-07T00:00:00.000Z') });
  });
  assert.equal(result.providerName, 'env');
  assert.ok(result.passed.includes('any_of_group'));
  assert.ok(result.passed.includes('single_char_provider_and_account'));

  // Implicit single-provider fallback via ctx.skillEnv
  const p = new EnvCredentialProvider({ env: { EXA_API_KEY: 'present-value' } });
  const r = await p.checkReadiness(
    [{ provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true }],
    { skillEnv: ['EXA_API_KEY'] },
  );
  assert.equal(r.readiness, 'ready');
  assert.equal(r.items[0].location, 'local_env');
  assert.equal(JSON.stringify(r).includes('present-value'), false);

  // Connector stays not_checked in standalone EnvCredentialProvider (never falsely ready)
  const connReport = await p.checkReadiness([
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(connReport.readiness, 'not_checked');
  assert.equal(connReport.items[0].readiness, 'not_checked');
  assert.equal(connReport.items[0].location, 'none');

  // Invalid requirement throws CredentialError extending ResolverError
  await assert.rejects(
    p.checkReadiness([{ provider: 'INVALID', kind: 'api_key', scopes: ['x'], mutating: false, offline_capable: false }]),
    (err) => err instanceof CredentialError && err instanceof ResolverError && err.code === 'credential_invalid_requirement',
  );
});

test('GBrainCliCredentialProvider passes contract suite, strips unexpected secret fields, and degrades gracefully on errors/timeouts', async () => {
  const result = await runCredentialProviderContractTests(
    (scenario) =>
      new GBrainCliCredentialProvider({
        now: () => new Date('2026-12-07T00:00:00.000Z'),
        exec: async () => {
          if (scenario.backendUnavailable) {
            const err = Object.assign(new Error('spawn gbrain ENOENT'), { code: 'ENOENT' });
            throw err;
          }
          const credentials = {};
          for (const [provider, secret] of Object.entries(scenario.configured)) {
            const account = scenario.accountByProvider?.[provider] ?? 'default';
            const id = provider + ':' + account;
            credentials[id] = {
              id,
              provider,
              account,
              kind: 'api_key',
              scopes: ['read'],
              grant_generation: 3,
              readiness: 'ready',
              // Deliberately inject a raw secret field to prove strict allowlist stripping!
              secret: { token: secret },
              access_token: secret,
            };
          }
          return {
            stdout: JSON.stringify({
              ok: true,
              authoritative: true,
              checked_at: '2026-12-07T00:00:00.000Z',
              credentials,
            }),
            stderr: '',
          };
        },
      }),
    { testBackendUnavailable: true },
  );
  assert.equal(result.providerName, 'gbrain-cli');
  assert.ok(result.passed.includes('backend_unavailable'));

  const req = [
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ];

  // Timeout -> backend_unavailable
  const timeoutProvider = new GBrainCliCredentialProvider({
    timeoutMs: 120,
    exec: async () => {
      throw Object.assign(new Error('timed out'), { killed: true, code: 'ETIMEDOUT' });
    },
  });
  const timeoutRes = await timeoutProvider.checkReadiness(req);
  assert.equal(timeoutRes.authoritative, false);
  assert.equal(timeoutRes.readiness, 'backend_unavailable');
  assert.match(timeoutRes.cause ?? '', /timed out/);

  // Malformed JSON -> backend_unavailable
  const badJsonProvider = new GBrainCliCredentialProvider({
    exec: async () => ({ stdout: 'not-json', stderr: '' }),
  });
  const badJsonRes = await badJsonProvider.checkReadiness(req);
  assert.equal(badJsonRes.authoritative, false);
  assert.equal(badJsonRes.readiness, 'backend_unavailable');

  // Expired entry -> expired with grant_generation
  const expiredProvider = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        authoritative: true,
        checked_at: '2026-12-07T00:00:00.000Z',
        credentials: {
          'google:owner@example.com': {
            id: 'google:owner@example.com',
            provider: 'google',
            account: 'owner@example.com',
            grant_generation: 7,
            readiness: 'expired',
          },
        },
      }),
      stderr: '',
    }),
  });
  const expiredRes = await expiredProvider.checkReadiness(req);
  assert.equal(expiredRes.readiness, 'expired');
  assert.equal(expiredRes.items[0].grant_id, 'google:owner@example.com');
  assert.equal(expiredRes.items[0].grant_generation, 7);
});

test('CompositeCredentialProvider routes direct creds to env and gbrain_connector to gbrain-cli', async () => {
  const composite = new CompositeCredentialProvider({
    directProvider: new EnvCredentialProvider({ env: { EXA_API_KEY: 'ok-key' } }),
    connectorProvider: new GBrainCliCredentialProvider({
      exec: async () => ({
        stdout: JSON.stringify({
          ok: true,
          authoritative: true,
          credentials: { 'google:default': { id: 'google:default', provider: 'google', readiness: 'ready', grant_generation: 2 } },
        }),
        stderr: '',
      }),
    }),
  });
  const report = await composite.checkReadiness([
    { provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, via: 'direct', env_fallback: 'EXA_API_KEY' },
    { provider: 'google', kind: 'oauth2', scopes: ['calendar:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(report.contract_version, CREDENTIALS_CONTRACT_VERSION);
  assert.equal(report.readiness, 'ready');
  assert.equal(report.items[0].location, 'local_env');
  assert.equal(report.items[1].location, 'gateway');
  assert.equal(aggregateReadiness(report.items), 'ready');
});

test('loadBoundedYaml enforces 64 KiB cap, depth <= 8, and rejects aliases without false-positives on block scalars', () => {
  // Block scalar with * and & parses cleanly
  const ok = loadBoundedYaml('name: demo\ndescription: |\n  Use *emphasis* & check **bold** text.\n');
  assert.equal(ok.name, 'demo');
  assert.match(ok.description, /\*emphasis\*/);

  // Anchor/alias rejected immediately
  assert.throws(
    () => loadBoundedYaml('a: &ref [1, 2]\nb: *ref\n'),
    (err) => err instanceof YamlAliasBoundError && err instanceof YamlLimitError && err.code === 'yaml_alias_rejected',
  );

  // 64 KiB size cap
  const oversized = 'name: ' + 'a'.repeat(MAX_YAML_FRONTMATTER_BYTES + 16) + '\n';
  assert.throws(
    () => loadBoundedYaml(oversized),
    (err) => err instanceof YamlLimitError && err.code === 'yaml_size_limit',
  );

  // Nesting depth > 8 rejected
  let deep = 'k1:\n';
  for (let i = 2; i <= MAX_YAML_DEPTH + 1; i++) deep += '  '.repeat(i - 1) + 'k' + i + ':\n';
  deep += '  '.repeat(MAX_YAML_DEPTH + 1) + 'leaf: 1\n';
  assert.throws(
    () => loadBoundedYaml(deep),
    (err) => err instanceof YamlLimitError && err.code === 'yaml_depth_limit',
  );

  // Depth === 8 accepted (root + k1..k7 = 8 nested objects)
  let depth8 = 'k1:\n';
  for (let i = 2; i < MAX_YAML_DEPTH; i++) depth8 += '  '.repeat(i - 1) + 'k' + i + ':\n';
  depth8 += '  '.repeat(MAX_YAML_DEPTH - 1) + 'leaf: 1\n';
  assert.ok(loadBoundedYaml(depth8));
});

test('extractFrontmatter and parseSkillDoc parse credentials, mutating, pin-line, proactive and large >64 KiB bodies', () => {
  const bigBody = '# Big Skill\n\n' + 'x'.repeat(70 * 1024);
  const md = [
    '---',
    'name: demo-skill',
    'description: >',
    '  A multi-line folded description for testing.',
    'triggers:',
    '  - "run demo skill"',
    'mutating: true',
    'proactive: session-start',
    'pin-line: Always check demo state first.',
    'env:',
    '  - EXA_API_KEY',
    'credentials:',
    '  - provider: exa',
    '    kind: api_key',
    '    scopes:',
    '      - search:read',
    '    mutating: false',
    '    offline_capable: true',
    '    via: direct',
    '    env_fallback: EXA_API_KEY',
    '---',
    '',
    bigBody,
  ].join('\n');

  const extracted = extractFrontmatter(md);
  assert.equal(extracted.present, true);
  assert.equal(extracted.error, undefined);
  assert.equal(extracted.data.name, 'demo-skill');
  assert.ok(extracted.body.length > 70 * 1024);

  const doc = parseSkillDoc(md);
  assert.equal(doc.name, 'demo-skill');
  assert.equal(doc.mutating, true);
  assert.equal(doc.proactive, 'session-start');
  assert.equal(doc.pinLine, 'Always check demo state first.');
  assert.deepEqual(doc.env, ['EXA_API_KEY']);
  assert.equal(doc.credentials?.length, 1);
  assert.equal(doc.credentials?.[0].provider, 'exa');
  assert.equal(doc.credentials?.[0].offline_capable, true);
  assert.equal(doc.description, 'A multi-line folded description for testing.');
});
