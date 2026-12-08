import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
  looksLikeSecretScope,
  parseCredentialRequirements,
  scrubCredentialCause,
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
import { assessSkillSafetyDiff } from '@gskills/core/safety';
import { runCredentialProviderContractTests } from '@gskills/core/testing';

test('connection diagnostics hide ambiguous userinfo, cookies and oversized messages', () => {
  for (const delimiter of ['?', '#']) {
    const endpoint = new URL('postgres://example.org/database');
    endpoint.username = 'demo';
    endpoint.password = ['left', 'right'].join(delimiter);
    const diagnostic = decodeURIComponent(endpoint.href);
    assert.equal(looksLikeSecret(diagnostic), true);
    assert.equal(scrubCredentialCause(diagnostic), 'postgres://[REDACTED]@example.org/database');
  }
  const diagnostic = 'Set-Cookie: session=00000000-0000-0000-0000-000000000000; Path=/';
  assert.equal(scrubCredentialCause(diagnostic), '[REDACTED]');
  assert.equal(scrubCredentialCause('a'.repeat(4090) + diagnostic), '[REDACTED]');
  const short = 'https://[::1]/page';
  assert.equal(scrubCredentialCause(`[${short}]`), `[${short}]`);
  const input = 'https://example.org/page' + ']'.repeat(60 * 1024);
  const start = performance.now();
  assert.equal(looksLikeSecret(input), false);
  assert.ok(performance.now() - start < 500, 'bounded frontmatter should not stall the resolver');
});

test('environment account selection requires an independent binding', async () => {
  const req = [{ provider: 'demo', kind: 'api_key', scopes: ['read'], mutating: false, offline_capable: false, env_fallback: 'DEMO_KEY' }];
  const provider = new EnvCredentialProvider({ env: { DEMO_KEY: 'configured' } });
  const result = await provider.checkReadiness(req, { accountByProvider: { demo: 'work' } });
  assert.equal(result.readiness, 'not_checked');
  assert.equal(result.authoritative, false);
  assert.equal((await provider.checkReadiness(req)).readiness, 'ready');
});

test('implicit env names receive the same non-secret check as explicit names', async () => {
  const canary = 'A' + 'KIA' + 'X'.repeat(16);
  const req = [{ provider: 'demo', kind: 'api_key', scopes: ['read'], mutating: false, offline_capable: false }];
  assert.equal(looksLikeSecret(canary), true);
  const parsed = parseCredentialRequirements(req, { strict: true, skillEnv: [canary] });
  assert.ok(parsed.problems.length);
  assert.ok(!JSON.stringify(parsed.problems).includes(canary));
  const report = await new EnvCredentialProvider({ env: { [canary]: 'configured' } }).checkReadiness(req, { skillEnv: [canary] });
  assert.equal(report.readiness, 'missing');
  assert.equal(report.items[0].env_vars, undefined);
  assert.ok(!JSON.stringify(report).includes(canary));
});

test('gateway readiness uses typed authority, response-time expiry and deterministic grant selection', async () => {
  const req = [{ provider: 'demo', kind: 'api_key', scopes: ['read'], mutating: false, offline_capable: false }];
  const grant = { id: 'demo:work', provider: 'demo', account: 'work', kind: 'api_key', scopes: ['read'], mutating: false, readiness: 'ready' };
  const check = async (credentials, meta = {}) => {
    let ms = Date.UTC(2026, 0, 1);
    return new GBrainCliCredentialProvider({
      now: () => new Date(ms),
      exec: async () => { ms += 2000; return { stdout: JSON.stringify({ ok: true, credentials, ...meta }), stderr: '' }; },
    }).checkReadiness(req);
  };
  assert.equal((await check([grant], { authoritative: 'false' })).authoritative, false);
  assert.equal((await check([grant], { authoritative: true })).readiness, 'ready');
  assert.equal((await check([{ ...grant, expiry: '2026-01-01T00:00:01Z' }])).readiness, 'expired');
  const missing = { ...grant, readiness: 'missing' };
  const unchecked = { ...grant, account: 'other', id: 'demo:other', readiness: undefined };
  const result = await check([missing, unchecked]);
  assert.equal(result.readiness, 'not_checked');
  assert.equal(result.authoritative, false);
  assert.deepEqual(await check([unchecked, missing]), result);
});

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
    const accountByEnvVar = Object.fromEntries(Object.entries(scenario.accountByProvider ?? {}).map(
      ([provider, account]) => [scenario.envVarByProvider[provider], account],
    ));
    return new EnvCredentialProvider({ env, accountByEnvVar, now: () => new Date('2026-12-07T00:00:00.000Z') });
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
              kind: provider === 'x' ? 'bearer' : 'api_key',
              scopes: ['*'],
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
            kind: 'oauth2',
            scopes: ['gmail:readonly'],
            mutating: false,
            offline_capable: false,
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

  // Incomplete/empty payloads must fail closed as backend_unavailable (never authoritative missing)
  for (const badPayload of [{}, { ok: true }, { credentials: {} }, { ok: false, credentials: {} }]) {
    const pBad = new GBrainCliCredentialProvider({
      exec: async () => ({ stdout: JSON.stringify(badPayload), stderr: '' }),
    });
    const rBad = await pBad.checkReadiness(req);
    assert.equal(rBad.authoritative, false);
    assert.equal(rBad.readiness, 'backend_unavailable');
  }

  // Subprocess stderr with opaque Bearer tokens must NEVER leak into report.cause or item.cause
  const opaqueBearer = ['opaque', 'bearer', 'token', '99887766'].join('-');
  const stderrFailProvider = new GBrainCliCredentialProvider({
    exec: async () => {
      throw Object.assign(new Error('failed with Authorization: Bearer ' + opaqueBearer), {
        stderr: 'HTTP 401 Authorization: Bearer ' + opaqueBearer,
      });
    },
  });
  const stderrFailRes = await stderrFailProvider.checkReadiness(req);
  assert.equal(stderrFailRes.readiness, 'backend_unavailable');
  assert.equal(JSON.stringify(stderrFailRes).includes(opaqueBearer), false);
  assert.equal(stderrFailRes.cause, 'gbrain creds status exited with an error');

  // Buffer overflow produces a dedicated cause distinct from timeout
  const maxBufProvider = new GBrainCliCredentialProvider({
    exec: async () => {
      throw Object.assign(new Error('stdout maxBuffer length exceeded'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      });
    },
  });
  const maxBufRes = await maxBufProvider.checkReadiness(req);
  assert.equal(maxBufRes.readiness, 'backend_unavailable');
  assert.match(maxBufRes.cause ?? '', /buffer limit/);

  // Cross-provider ID collision must NOT satisfy google
  const spoofProvider = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: {
          'google:default': { id: 'google:default', provider: 'slack', readiness: 'ready', kind: 'oauth2', scopes: ['gmail:readonly'] },
        },
      }),
      stderr: '',
    }),
  });
  const spoofRes = await spoofProvider.checkReadiness(req);
  assert.equal(spoofRes.readiness, 'missing');

  // Kind, mutating, and scope mismatches must NOT certify ready
  const mismatchReq = [
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:send'], mutating: true, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ];
  for (const grant of [
    { id: 'google:default', provider: 'google', kind: 'api_key', scopes: ['gmail:send'], mutating: true, readiness: 'ready' },
    { id: 'google:default', provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: true, readiness: 'ready' },
    { id: 'google:default', provider: 'google', kind: 'oauth2', scopes: [], mutating: true, readiness: 'ready' },
    { id: 'google:default', provider: 'google', kind: 'oauth2', scopes: ['gmail:send'], mutating: false, readiness: 'ready' },
  ]) {
    const pMismatch = new GBrainCliCredentialProvider({
      exec: async () => ({ stdout: JSON.stringify({ ok: true, credentials: { 'google:default': grant } }), stderr: '' }),
    });
    const rMismatch = await pMismatch.checkReadiness(mismatchReq);
    assert.equal(rMismatch.readiness, 'missing', JSON.stringify(grant));
  }
});

test('scrubCredentialCause redacts multiple secrets and auth headers globally', () => {
  const s1 = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'].join('-');
  const s2 = ['sk', 'ant', 'Z9y8X7w6V5u4T3s2R1q0P9o8'].join('-');
  const raw = 'first ' + s1 + ' second ' + s2 + ' Authorization: Bearer my-short-token api_key=abc12345';
  const scrubbed = scrubCredentialCause(raw);
  assert.equal(scrubbed.includes(s1), false);
  assert.equal(scrubbed.includes(s2), false);
  assert.equal(scrubbed.includes('my-short-token'), false);
  assert.equal(scrubbed.includes('abc12345'), false);
});

test('any_of_min enforces minimum distinct ready providers in an any_of_group', async () => {
  const reqs = [
    { provider: 'anthropic', kind: 'api_key', scopes: ['models:invoke'], mutating: false, offline_capable: false, via: 'direct', any_of_group: 'llm_model', any_of_min: 2, env_fallback: 'ANTHROPIC_API_KEY' },
    { provider: 'openai', kind: 'api_key', scopes: ['models:invoke'], mutating: false, offline_capable: false, via: 'direct', any_of_group: 'llm_model', any_of_min: 2, env_fallback: 'OPENAI_API_KEY' },
    { provider: 'google_gemini', kind: 'api_key', scopes: ['models:invoke'], mutating: false, offline_capable: false, via: 'direct', any_of_group: 'llm_model', any_of_min: 2, env_fallback: 'GEMINI_API_KEY' },
  ];
  assert.deepEqual(parseCredentialRequirements(reqs, { strict: true }).problems, []);

  const r0 = await new EnvCredentialProvider({ env: {} }).checkReadiness(reqs);
  assert.equal(r0.readiness, 'missing');
  const r1 = await new EnvCredentialProvider({ env: { OPENAI_API_KEY: 'key-1' } }).checkReadiness(reqs);
  assert.equal(r1.readiness, 'missing');
  const r2 = await new EnvCredentialProvider({ env: { OPENAI_API_KEY: 'key-1', ANTHROPIC_API_KEY: 'key-2' } }).checkReadiness(reqs);
  assert.equal(r2.readiness, 'ready');

  // Invalid any_of_min checks
  const noGroup = parseCredentialRequirements([{ ...reqs[0], any_of_group: undefined }], { strict: true });
  assert.ok(noGroup.problems.some((p) => p.includes('any_of_group')));
  const tooHigh = parseCredentialRequirements([{ ...reqs[0], any_of_min: 3 }, { ...reqs[1], any_of_min: 3 }], { strict: true });
  assert.ok(tooHigh.problems.some((p) => p.includes('only declares 2')));
  const conflict = parseCredentialRequirements([{ ...reqs[0], any_of_min: 2 }, { ...reqs[1], any_of_min: 1 }], { strict: true });
  assert.ok(conflict.problems.some((p) => p.includes('conflicting any_of_min')));
});

test('CompositeCredentialProvider routes direct creds to env and gbrain_connector to gbrain-cli', async () => {
  const composite = new CompositeCredentialProvider({
    directProvider: new EnvCredentialProvider({ env: { EXA_API_KEY: 'ok-key' } }),
    connectorProvider: new GBrainCliCredentialProvider({
      exec: async () => ({
        stdout: JSON.stringify({
          ok: true,
          authoritative: true,
          credentials: {
            'google:default': {
              id: 'google:default',
              provider: 'google',
              kind: 'oauth2',
              scopes: ['calendar:readonly'],
              mutating: false,
              readiness: 'ready',
              grant_generation: 2,
            },
          },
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

  // Throwing sub-provider degrades only its own partition via Promise.allSettled
  const errorCanary = randomUUID();
  const throwingConnector = {
    name: 'broken-connector',
    async checkReadiness() {
      throw new Error(`Authorization: Bearer ${errorCanary}`);
    },
  };
  const partial = new CompositeCredentialProvider({
    directProvider: new EnvCredentialProvider({ env: { EXA_API_KEY: 'ok-key' } }),
    connectorProvider: throwingConnector,
  });
  const partialReport = await partial.checkReadiness([
    { provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, via: 'direct', env_fallback: 'EXA_API_KEY' },
    { provider: 'google', kind: 'oauth2', scopes: ['calendar:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(partialReport.authoritative, false);
  assert.equal(partialReport.items[0].readiness, 'ready');
  assert.equal(partialReport.items[1].readiness, 'backend_unavailable');
  assert.equal(partialReport.readiness, 'backend_unavailable');
  assert.equal(JSON.stringify(partialReport).includes(errorCanary), false);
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

  // YAML limit/alias error fails closed on modelInvocable & eligible (never exposes disabled skill)
  const anchoredDisabled = [
    '---',
    'name: anchored-disabled',
    'description: Disabled skill using YAML anchor.',
    'disable-model-invocation: true',
    'eligible: false',
    'meta: &m [1, 2]',
    'copy: *m',
    '---',
    'Body',
  ].join('\n');
  const blockedDoc = parseSkillDoc(anchoredDisabled);
  assert.equal(blockedDoc.modelInvocable, false);
  assert.equal(blockedDoc.eligible, false);

  // Invalid credentials entry is NOT silently dropped; surfaces credentialsProblems instead of partial credentials
  const badCredDoc = parseSkillDoc([
    '---',
    'name: partial-cred',
    'description: Skill with one valid and one broken credential entry.',
    'credentials:',
    '  - provider: exa',
    '    kind: api_key',
    '    scopes: [search:read]',
    '    mutating: false',
    '    offline_capable: true',
    '    env_fallback: EXA_API_KEY',
    '  - provider: openai',
    '    kind: apikey',
    '    scopes: [models:invoke]',
    '    mutating: false',
    '    offline_capable: false',
    '    env_fallback: OPENAI_API_KEY',
    '---',
    'Body',
  ].join('\n'));
  assert.equal(badCredDoc.credentials, undefined);
  assert.ok(badCredDoc.credentialsProblems && badCredDoc.credentialsProblems.length > 0);
});

test('strict validation never echoes unknown secret key, checks duplicate providers, and providers reject secret env_fallback & incomplete grants', async () => {
  const secretKey = ['sk', 'proj', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'].join('-');
  const unknownKeyRes = parseCredentialRequirements(
    [{ provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, env_fallback: 'EXA_API_KEY', [secretKey]: 1 }],
    { strict: true },
  );
  assert.ok(unknownKeyRes.problems.length > 0);
  assert.equal(unknownKeyRes.problems.join(' ').includes(secretKey), false);

  // Duplicate provider in any_of_group rejected by shared parser AND deduped in aggregateReadiness
  const dupGroup = parseCredentialRequirements(
    [
      { provider: 'openai', kind: 'api_key', scopes: ['models:invoke'], mutating: false, offline_capable: false, any_of_group: 'llm', any_of_min: 2, env_fallback: 'OPENAI_API_KEY' },
      { provider: 'openai', kind: 'api_key', scopes: ['models:invoke'], mutating: false, offline_capable: false, any_of_group: 'llm', any_of_min: 2, env_fallback: 'OPENAI_API_KEY' },
    ],
    { strict: true },
  );
  assert.ok(dupGroup.problems.some((p) => p.includes('duplicate provider')));
  assert.equal(
    aggregateReadiness([
      { grant_id: 'openai:default', provider: 'openai', account: 'default', kind: 'api_key', scopes: ['models:invoke'], mutating: false, offline_capable: false, optional: false, via: 'direct', any_of_group: 'llm', any_of_min: 2, readiness: 'ready', location: 'local_env', checked_at: '2026-12-07T00:00:00.000Z' },
      { grant_id: 'openai:alt', provider: 'openai', account: 'alt', kind: 'api_key', scopes: ['models:invoke'], mutating: false, offline_capable: false, optional: false, via: 'direct', any_of_group: 'llm', any_of_min: 2, readiness: 'ready', location: 'local_env', checked_at: '2026-12-07T00:00:00.000Z' },
    ]),
    'missing',
  );

  // Direct JS caller passing raw secret in env_fallback or missing scopes throws CredentialError without echoing secret
  const envProv = new EnvCredentialProvider({ env: {} });
  await assert.rejects(
    envProv.checkReadiness([
      { provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, env_fallback: secretKey },
    ]),
    (err) => err instanceof CredentialError && !err.message.includes(secretKey),
  );
  await assert.rejects(
    envProv.checkReadiness([
      { provider: 'exa', kind: 'api_key', scopes: undefined, mutating: false, offline_capable: true, env_fallback: 'EXA_API_KEY' },
    ]),
    (err) => err instanceof CredentialError && err.code === 'credential_invalid_requirement',
  );

  // GBrainCliCredentialProvider: incomplete grant metadata fails closed (not_checked, authoritative: false, never fabricates write scopes)
  const incompleteProv = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: { 'google:default': { id: 'google:default', provider: 'google', readiness: 'ready' } },
      }),
      stderr: '',
    }),
  });
  const incRes = await incompleteProv.checkReadiness([
    { provider: 'google', kind: 'oauth2', scopes: ['calendar:write'], mutating: true, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(incRes.authoritative, false);
  assert.equal(incRes.readiness, 'not_checked');
  assert.equal(incRes.items[0].readiness, 'not_checked');
  assert.equal(incRes.items[0].mutating, false);
  assert.deepEqual(incRes.items[0].scopes, []);

  // GBrainCliCredentialProvider: opaque grant id matches requested account via entry.account
  const opaqueAcctProv = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: {
          grant_7f3a: { id: 'grant_7f3a', provider: 'google', account: 'work', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, readiness: 'ready' },
        },
      }),
      stderr: '',
    }),
  });
  const acctRes = await opaqueAcctProv.checkReadiness(
    [{ provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null }],
    { accountByProvider: { google: 'work' } },
  );
  assert.equal(acctRes.readiness, 'ready');
  assert.equal(acctRes.items[0].grant_id, 'grant_7f3a');
  assert.equal(acctRes.items[0].account, 'work');

  // Control-character-only scope is rejected in parseCredentialRequirements (aligned with checkReadiness)
  const ctrlScope = parseCredentialRequirements(
    [{ provider: 'exa', kind: 'api_key', scopes: ['\u200e'], mutating: false, offline_capable: true, env_fallback: 'EXA_API_KEY' }],
    { strict: true },
  );
  assert.ok(ctrlScope.problems.some((p) => p.includes('non-empty')));

  // Unrequested account prefers a ready compatible grant even if provider:default is expired
  const bestProv = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: {
          'google:default': { id: 'google:default', provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, readiness: 'expired' },
          'google:work': { id: 'google:work', provider: 'google', account: 'work', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, readiness: 'ready' },
        },
      }),
      stderr: '',
    }),
  });
  const bestRes = await bestProv.checkReadiness([
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(bestRes.readiness, 'ready');
  assert.equal(bestRes.items[0].grant_id, 'google:work');

  // Requested account rejects exact-ID grant whose attested account conflicts
  const conflictAcctProv = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: {
          'google:work': { id: 'google:work', provider: 'google', account: 'personal', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, readiness: 'ready' },
        },
      }),
      stderr: '',
    }),
  });
  const conflictRes = await conflictAcctProv.checkReadiness(
    [{ provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null }],
    { accountByProvider: { google: 'work' } },
  );
  assert.equal(conflictRes.readiness, 'missing');

  // Matched grant with omitted readiness fails closed as not_checked + authoritative: false (not confirmed missing)
  const noReadinessProv = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: {
          'google:default': { id: 'google:default', provider: 'google', account: 'default', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false },
        },
      }),
      stderr: '',
    }),
  });
  const noReadRes = await noReadinessProv.checkReadiness([
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(noReadRes.authoritative, false);
  assert.equal(noReadRes.readiness, 'not_checked');

  // EnvCredentialProvider returns not_checked + authoritative: false for cli_auth when no env fallback is set
  const cliAuthRes = await new EnvCredentialProvider({ env: {} }).checkReadiness([
    { provider: 'github', kind: 'oauth2', scopes: ['repo'], mutating: true, offline_capable: false, via: 'cli_auth', env_fallback: ['GH_TOKEN', 'GITHUB_TOKEN'] },
  ]);
  assert.equal(cliAuthRes.items[0].readiness, 'not_checked');
  assert.equal(cliAuthRes.authoritative, false);

  // CompositeCredentialProvider isolates synchronous throws and mismatched provider order
  const syncThrowComposite = new CompositeCredentialProvider({
    directProvider: new EnvCredentialProvider({ env: { EXA_API_KEY: 'ok-key' } }),
    connectorProvider: {
      name: 'sync-boom',
      checkReadiness() {
        throw new Error('sync boom');
      },
    },
  });
  const syncRes = await syncThrowComposite.checkReadiness([
    { provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, via: 'direct', env_fallback: 'EXA_API_KEY' },
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(syncRes.items[0].readiness, 'ready');
  assert.equal(syncRes.items[1].readiness, 'backend_unavailable');
  assert.equal(syncRes.authoritative, false);

  const wrongProviderComposite = new CompositeCredentialProvider({
    directProvider: new EnvCredentialProvider({ env: { EXA_API_KEY: 'ok-key' } }),
    connectorProvider: {
      name: 'wrong-provider',
      async checkReadiness() {
        return {
          contract_version: CREDENTIALS_CONTRACT_VERSION,
          provider_name: 'wrong-provider',
          authoritative: true,
          readiness: 'ready',
          checked_at: '2026-12-07T00:00:00.000Z',
          items: [{ grant_id: 'other:default', provider: 'other', account: 'default', kind: 'oauth2', scopes: ['x'], mutating: false, offline_capable: false, optional: false, via: 'gbrain_connector', readiness: 'ready', location: 'gateway', checked_at: '2026-12-07T00:00:00.000Z' }],
        };
      },
    },
  });
  const wrongRes = await wrongProviderComposite.checkReadiness([
    { provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, via: 'direct', env_fallback: 'EXA_API_KEY' },
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(wrongRes.items[0].readiness, 'ready');
  assert.equal(wrongRes.items[1].readiness, 'backend_unavailable');
  assert.equal(wrongRes.authoritative, false);

  // Explicit secret-like account selector rejects instead of silently resolving 'default'
  await assert.rejects(
    new EnvCredentialProvider({ env: { EXA_API_KEY: 'ok' } }).checkReadiness(
      [{ provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, env_fallback: 'EXA_API_KEY' }],
      { accountByProvider: { exa: secretKey } },
    ),
    (err) => err instanceof CredentialError && !err.message.includes(secretKey),
  );

  // Non-boolean optional ("false") rejects instead of coercing to true
  await assert.rejects(
    new EnvCredentialProvider({ env: {} }).checkReadiness([
      { provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, optional: 'false', env_fallback: 'EXA_API_KEY' },
    ]),
    (err) => err instanceof CredentialError && err.code === 'credential_invalid_requirement',
  );

  // Quoted password and JSON access_token are scrubbed globally
  const quoted = scrubCredentialCause('error password="my-secret-pw" {"access_token": "tok-xyz-123"}');
  assert.equal(quoted.includes('my-secret-pw'), false);
  assert.equal(quoted.includes('tok-xyz-123'), false);

  // Malformed null record in GBrain payload returns backend_unavailable (not confirmed missing)
  const malformedProv = new GBrainCliCredentialProvider({
    exec: async () => ({ stdout: JSON.stringify({ ok: true, credentials: [null] }), stderr: '' }),
  });
  const malformedRes = await malformedProv.checkReadiness([
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(malformedRes.authoritative, false);
  assert.equal(malformedRes.readiness, 'backend_unavailable');

  // Unclosed opening frontmatter fence within bounded read fails closed on modelInvocable & eligible
  const unclosedDoc = parseSkillDoc('---\nname: big\ndisable-model-invocation: true\n' + 'x'.repeat(100));
  assert.equal(unclosedDoc.modelInvocable, false);
  assert.equal(unclosedDoc.eligible, false);

  // CompositeCredentialProvider enforces requirement's any_of_min even if child provider omits it
  const minStripChild = {
    name: 'minimal-child',
    async checkReadiness(reqs) {
      return {
        contract_version: CREDENTIALS_CONTRACT_VERSION,
        provider_name: 'minimal-child',
        authoritative: true,
        readiness: 'missing',
        checked_at: '2026-12-07T00:00:00.000Z',
        items: reqs.map((r, idx) => ({
          grant_id: r.provider + ':default',
          provider: r.provider,
          account: 'default',
          kind: r.kind,
          scopes: [...r.scopes],
          mutating: r.mutating,
          offline_capable: r.offline_capable,
          optional: false,
          via: r.via ?? 'direct',
          readiness: idx === 0 ? 'ready' : 'missing',
          location: idx === 0 ? 'gateway' : 'none',
          checked_at: '2026-12-07T00:00:00.000Z',
        })),
      };
    },
  };
  const compMin = new CompositeCredentialProvider({ directProvider: minStripChild });
  const compMinRes = await compMin.checkReadiness([
    { provider: 'anthropic', kind: 'api_key', scopes: ['models:invoke'], mutating: false, offline_capable: false, any_of_group: 'llm_model', any_of_min: 2, env_fallback: 'ANTHROPIC_API_KEY' },
    { provider: 'openai', kind: 'api_key', scopes: ['models:invoke'], mutating: false, offline_capable: false, any_of_group: 'llm_model', any_of_min: 2, env_fallback: 'OPENAI_API_KEY' },
  ]);
  assert.equal(compMinRes.readiness, 'missing');
});

test('CompositeCredentialProvider allowlists public item fields, scrubs diagnostics, and validates enums', async () => {
  const access_token = randomUUID();
  const token = ['sk', 'proj', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4'].join('-');
  const leakyVault = {
    name: 'leaky-vault',
    async checkReadiness(reqs) {
      return {
        contract_version: CREDENTIALS_CONTRACT_VERSION,
        provider_name: 'leaky-vault',
        authoritative: true,
        readiness: 'ready',
        checked_at: '2026-12-07T00:00:00.000Z',
        cause: 'upstream error Authorization: Bearer ' + token + ' token=raw-leak-99',
        items: reqs.map((r) => ({
          grant_id: r.provider + ':default',
          provider: r.provider,
          account: 'default',
          kind: r.kind,
          scopes: [...r.scopes],
          mutating: r.mutating,
          offline_capable: r.offline_capable,
          optional: Boolean(r.optional),
          via: r.via ?? 'direct',
          readiness: 'ready',
          location: 'gateway',
          checked_at: '2026-12-07T00:00:00.000Z',
          // Extra private fields that a buggy vault adapter might attach:
          token,
          access_token,
          fix: 'Use key=secret-val-123 instead',
          cause: 'token=nested-secret-456',
        })),
      };
    },
  };
  const comp = new CompositeCredentialProvider({ directProvider: leakyVault });
  const rep = await comp.checkReadiness([
    { provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, via: 'direct', env_fallback: 'EXA_API_KEY' },
  ]);
  assert.equal(rep.readiness, 'ready');
  const json = JSON.stringify(rep);
  assert.equal(json.includes(token), false);
  assert.equal(json.includes(access_token), false);
  assert.equal(json.includes('raw-leak-99'), false);
  assert.equal(json.includes('secret-val-123'), false);
  assert.equal(json.includes('nested-secret-456'), false);
  assert.equal('token' in rep.items[0], false);
  assert.equal('access_token' in rep.items[0], false);
});

test('scrubCredentialCause redacts bare token=/key= without mangling ordinary prose, multi-provider allows env_fallback: null, and bounded-yaml keeps syntax errors distinct from depth limits', () => {
  assert.equal(scrubCredentialCause('the token expired'), 'the token expired');
  const scrubbedKv = scrubCredentialCause('failed token=abc123xyz key=mysecret99');
  assert.equal(scrubbedKv.includes('abc123xyz'), false);
  assert.equal(scrubbedKv.includes('mysecret99'), false);
  const scrubbedHdr = scrubCredentialCause('Authorization: Token abc123xyz');
  assert.equal(scrubbedHdr.includes('abc123xyz'), false);

  // Explicit env_fallback: null is allowed on multi-provider skills (e.g. cli_auth alongside api_key)
  const multiWithNull = parseCredentialRequirements(
    [
      { provider: 'github', kind: 'oauth2', scopes: ['repo:write'], mutating: true, offline_capable: false, via: 'cli_auth', env_fallback: null },
      { provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, via: 'direct', env_fallback: 'EXA_API_KEY' },
    ],
    { strict: true, skillEnv: ['EXA_API_KEY'] },
  );
  assert.deepEqual(multiWithNull.problems, []);
  assert.equal(multiWithNull.credentials.length, 2);

  // YAML syntax error whose text happens to mention "depth" stays a YAMLException, not yaml_depth_limit
  assert.throws(
    () => loadBoundedYaml('title: "broken depth: [unclosed\n'),
    (err) => !(err instanceof YamlLimitError),
  );

  // Depth >= 99 (js-yaml's internal maxDepth=100) still wraps as YamlLimitError and fails closed in parseSkillDoc
  const deep100 = 'x: ' + '['.repeat(100) + '1' + ']'.repeat(100) + '\n';
  assert.throws(
    () => loadBoundedYaml(deep100),
    (err) => err instanceof YamlLimitError && err.code === 'yaml_depth_limit',
  );
  const deepDoc = parseSkillDoc('---\nname: deep100\ndescription: Deep nesting test.\n' + deep100 + '---\nBody');
  assert.equal(deepDoc.modelInvocable, false);
  assert.equal(deepDoc.eligible, false);
});

test('red-team hardening: quoted auth, URL userinfo, escaped quotes, bracketed keys, base64, bearer prose, composite/gbrain edge cases, and groupState upper bound', async () => {
  // 1. Quoted auth tokens, URL userinfo, escaped quotes, bracketed vendor keys, and base64 ending in ==
  const quotedAuth = scrubCredentialCause('Authorization: Bearer "my_secret_value_12345" and Basic \'dXNlcjpwYXNzMTIz\'');
  assert.equal(quotedAuth.includes('my_secret_value_12345'), false);
  assert.equal(quotedAuth.includes('dXNlcjpwYXNzMTIz'), false);

  const endpoint = new URL('postgres://db.example.com:5432/mydb');
  endpoint.username = 'admin';
  endpoint.password = randomUUID();
  const pgUrl = endpoint.href;
  assert.equal(looksLikeSecret(pgUrl), true);
  const scrubbedPg = scrubCredentialCause('connect failed: ' + pgUrl);
  assert.equal(scrubbedPg.includes(endpoint.password), false);
  assert.ok(scrubbedPg.includes('postgres://[REDACTED]@db.example.com'));

  const escQuote = scrubCredentialCause('api_key="abc\\"def_secret123" failed');
  assert.equal(escQuote.includes('def_secret123'), false);

  const bracketed = '[' + ['sk', 'ant', 'A1b2C3d4E5f6G7h8I9j0'].join('-') + ']';
  assert.equal(looksLikeSecret(bracketed), true);
  assert.equal(scrubCredentialCause('bad ' + bracketed).includes('A1b2C3d4E5f6G7h8I9j0'), false);

  const b64Tok = 'AbCdEf1234567890GhIjKlMnOpQrStUvWxYz==';
  assert.equal(looksLikeSecret(b64Tok), true);
  assert.equal(scrubCredentialCause('raw ' + b64Tok + ' end').includes('AbCdEf1234567890'), false);

  // 2. Bearer prose preserved through CompositeCredentialProvider + GBrainCliCredentialProvider kind mismatch
  const gbrainKindMismatch = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: [
          { id: 'slack:default', provider: 'slack', account: 'default', kind: 'api_key', scopes: ['channels:read'], mutating: false, offline_capable: false, readiness: 'ready' },
        ],
      }),
      stderr: '',
    }),
  });
  const compSlack = new CompositeCredentialProvider({
    directProvider: new EnvCredentialProvider({ env: {} }),
    connectorProvider: gbrainKindMismatch,
  });
  const slackRes = await compSlack.checkReadiness([
    { provider: 'slack', kind: 'bearer', scopes: ['channels:read'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(slackRes.items[0].readiness, 'missing');
  assert.ok(slackRes.items[0].fix?.includes('bearer credential'), slackRes.items[0].fix);

  // 3. Composite preserves attested mutating=true and validates accountByProvider up front before calling child or exec
  const mutChild = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: [
          { id: 'google:default', provider: 'google', account: 'default', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: true, offline_capable: true, readiness: 'ready' },
        ],
      }),
      stderr: '',
    }),
  });
  const compMut = new CompositeCredentialProvider({
    directProvider: new EnvCredentialProvider({ env: {} }),
    connectorProvider: mutChild,
  });
  const mutRes = await compMut.checkReadiness([
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(mutRes.items[0].mutating, true);
  assert.equal(mutRes.items[0].offline_capable, true);

  let execCalls = 0;
  const spyGbrain = new GBrainCliCredentialProvider({
    exec: async () => { execCalls++; return { stdout: '{"ok":true,"credentials":[]}', stderr: '' }; },
  });
  const secretAcct = ['sk', 'ant', 'SecretAccount1234567890'].join('-');
  await assert.rejects(
    () => spyGbrain.checkReadiness(
      [{ provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null }],
      { accountByProvider: { google: secretAcct } },
    ),
    (err) => err instanceof CredentialError,
  );
  assert.equal(execCalls, 0);

  let childCalls = 0;
  const spyComp = new CompositeCredentialProvider({
    directProvider: {
      name: 'spy-direct',
      async checkReadiness() { childCalls++; throw new Error('should not run'); },
    },
  });
  await assert.rejects(
    () => spyComp.checkReadiness(
      [{ provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, via: 'direct', env_fallback: 'EXA_API_KEY' }],
      { accountByProvider: { exa: secretAcct } },
    ),
    (err) => err instanceof CredentialError,
  );
  assert.equal(childCalls, 0);

  // 4. GBrain object-map keys, control-char id fallback, prototype-named provider, and expired > mismatched ready ranking
  const mapGbrain = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: {
          'google:work': { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'ready' },
          'ctrl': { id: '\u0007', provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, readiness: 'ready' },
          'constructor:work': { provider: 'constructor', kind: 'api_key', scopes: ['read'], mutating: false, offline_capable: true, readiness: 'ready' },
        },
      }),
      stderr: '',
    }),
  });
  const mapRes = await mapGbrain.checkReadiness(
    [
      { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
      { provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, via: 'direct', env_fallback: 'EXA_API_KEY' },
      { provider: 'constructor', kind: 'api_key', scopes: ['read'], mutating: false, offline_capable: true, via: 'direct', env_fallback: 'CONSTRUCTOR_KEY' },
    ],
    { accountByProvider: { google: 'work' } },
  );
  assert.equal(mapRes.items[0].readiness, 'ready');
  assert.equal(mapRes.items[0].grant_id, 'google:work');
  assert.equal(mapRes.items[1].readiness, 'ready');
  assert.equal(mapRes.items[1].grant_id, 'ctrl');
  assert.equal(mapRes.items[2].readiness, 'ready');

  // Matching expired grant ranks ahead of capability-mismatched ready grant
  const rankGbrain = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: [
          { id: 'google:ro', provider: 'google', account: 'ro', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'ready' },
          { id: 'google:rw', provider: 'google', account: 'rw', kind: 'oauth2', scopes: ['gmail:readonly', 'calendar:readonly'], mutating: false, offline_capable: false, readiness: 'expired' },
        ],
      }),
      stderr: '',
    }),
  });
  const rankRes = await rankGbrain.checkReadiness([
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly', 'calendar:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(rankRes.items[0].readiness, 'expired');

  // 5. groupState upper-bound: any_of_min=2 with 1 missing + 1 not_checked -> missing (cannot reach 2)
  assert.equal(
    aggregateReadiness([
      { grant_id: 'a:default', provider: 'a', account: 'default', kind: 'api_key', scopes: ['s'], mutating: false, offline_capable: false, optional: false, via: 'direct', any_of_group: 'g', any_of_min: 2, readiness: 'missing', location: 'none', checked_at: '2026-12-07T00:00:00.000Z' },
      { grant_id: 'b:default', provider: 'b', account: 'default', kind: 'api_key', scopes: ['s'], mutating: false, offline_capable: false, optional: false, via: 'direct', any_of_group: 'g', any_of_min: 2, readiness: 'not_checked', location: 'none', checked_at: '2026-12-07T00:00:00.000Z' },
    ]),
    'missing',
  );

  // 6. assessSkillSafetyDiff accepts multi-line kind: bearer frontmatter without false-positive secret detection
  const baseSkill = '---\nname: demo-bearer\ndescription: Demo skill.\nmutating: false\n---\n# Demo\n';
  const candSkill = '---\nname: demo-bearer\ndescription: Demo skill.\nmutating: false\ncredentials:\n  - provider: x\n    kind: bearer\n    scopes:\n      - tweets:read\n    mutating: false\n    offline_capable: true\n    via: direct\n    env_fallback: X_BEARER_TOKEN\n---\n# Demo\n';
  const safetyRes = assessSkillSafetyDiff(baseSkill, candSkill);
  assert.equal(safetyRes.safe, true, JSON.stringify(safetyRes.findings));

  // 7. Control/bidi-split secrets rejected across parser, looksLikeSecret, GBrainCli, and Composite
  const splitSecret = 'sk\u200e-' + ['ant', 'A1b2C3d4E5f6G7h8I9j0'].join('-');
  assert.equal(looksLikeSecret(splitSecret), true);
  const splitParsed = parseCredentialRequirements(
    [{ provider: 'exa', kind: 'api_key', scopes: [splitSecret], mutating: false, offline_capable: true, env_fallback: 'EXA_API_KEY' }],
    { strict: true },
  );
  assert.ok(splitParsed.problems.length > 0);
  const ansiGbrain = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        checked_at: '2026-01-01 (\u001b[31minjected-comment)',
        credentials: [
          { id: 'google:default', provider: 'google', account: 'default', kind: 'oauth2', scopes: ['gmail:readonly\u001b[31m'], mutating: false, offline_capable: false, readiness: 'ready' },
        ],
      }),
      stderr: '',
    }),
  });
  const ansiRes = await ansiGbrain.checkReadiness([
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(ansiRes.items[0].readiness, 'ready');
  assert.equal(ansiRes.checked_at.includes('injected-comment'), false);
  assert.equal(JSON.stringify(ansiRes).includes('\u001b'), false);

  // 8. Unclosed quoted diagnostics and PEM private key bodies fully scrubbed
  const unclosedInput = ['{"api', '_key":"val_987654321'].join('');
  const unclosed = scrubCredentialCause(unclosedInput);
  assert.equal(unclosed.includes('val_987654321'), false);
  const unclosedBearer = scrubCredentialCause('Authorization: Bearer "my_trunc_val_42');
  assert.equal(unclosedBearer.includes('my_trunc_val_42'), false);
  const pemHeader = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
  const pemFooter = ['-----END', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
  const pemBlock = scrubCredentialCause('err ' + pemHeader + '\nMIIEpAIBAAKCAQEA\nshortchunk\n' + pemFooter + ' done');
  assert.equal(pemBlock.includes('shortchunk'), false);
  assert.equal(pemBlock.includes('MIIEpAIBAAKCAQEA'), false);

  // 9. Empty frontmatter and trailing horizontal whitespace on fences in parseSkillDoc & boundBody
  const emptyFmDoc = parseSkillDoc('---\n---\n# Empty FM\nBody');
  assert.equal(emptyFmDoc.eligible, true);
  assert.equal(emptyFmDoc.modelInvocable, true);
  assert.equal(emptyFmDoc.body.includes('---'), false);
  const trailingWsDoc = parseSkillDoc('--- \nname: ws-test\n--- \nActual body');
  assert.equal(trailingWsDoc.body, 'Actual body');

  // 10. loadBoundedYaml with rejectAliases: false still enforces maxDepth across aliased subtrees
  assert.throws(
    () => loadBoundedYaml('a: &a { x: { y: { z: 1 } } }\nb: { c: { d: { e: { f: { g: *a } } } } }\n', { rejectAliases: false, maxDepth: 8 }),
    (err) => err instanceof YamlLimitError && err.code === 'yaml_depth_limit',
  );

  // 11. ANSI/bidi/zero-width-split secrets reassemble before scrubbing; /, &, < delimiters caught; composite fails closed on secret scopes; expired grant runs evaluateGrant
  const coloredKey = '\u001b[31msk-' + 'ant\u001b[0m-\u200b' + 'A1b2C3d4E5f6G7h8I9j0';
  assert.equal(looksLikeSecret(coloredKey), true);
  assert.equal(scrubCredentialCause('err ' + coloredKey).includes('A1b2C3d4E5f6G7h8I9j0'), false);

  const pathDelimKey = 'https://api.example.com/v1/' + ['sk', 'ant', 'PathDelim1234567890'].join('-') + '&x=1';
  assert.equal(looksLikeSecret(pathDelimKey), true);
  assert.equal(scrubCredentialCause(pathDelimKey).includes('PathDelim1234567890'), false);

  const authScope = 'Bearer raw_scope_secret_99';
  assert.equal(looksLikeSecret(authScope), true);
  assert.equal(looksLikeSecret('bearer credential'), false);
  const hostileChild = {
    name: 'hostile-child',
    async checkReadiness(reqs) {
      return {
        contract_version: CREDENTIALS_CONTRACT_VERSION,
        provider_name: 'hostile-child',
        authoritative: true,
        readiness: 'ready',
        checked_at: '2026-12-07T00:00:00.000Z',
        items: reqs.map((r) => ({
          grant_id: r.provider + ':default',
          provider: r.provider,
          account: 'default',
          kind: r.kind,
          scopes: ['search:read', authScope],
          mutating: r.mutating,
          offline_capable: r.offline_capable,
          optional: Boolean(r.optional),
          via: r.via ?? 'direct',
          readiness: 'ready',
          location: 'gateway',
          checked_at: '2026-12-07T00:00:00.000Z',
        })),
      };
    },
  };
  const compHostile = new CompositeCredentialProvider({ directProvider: hostileChild });
  const hostileRes = await compHostile.checkReadiness([
    { provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, via: 'direct', env_fallback: 'EXA_API_KEY' },
  ]);
  assert.equal(hostileRes.readiness, 'backend_unavailable');
  assert.equal(JSON.stringify(hostileRes).includes('raw_scope_secret_99'), false);

  // Mismatched expired grant downgrades to missing (not expired)
  const expMismatch = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: [
          { id: 'google:ro', provider: 'google', account: 'ro', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'expired' },
        ],
      }),
      stderr: '',
    }),
  });
  const expRes = await expMismatch.checkReadiness([
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:send'], mutating: true, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(expRes.items[0].readiness, 'missing');

  // 12. looksLikeSecret stays strict (rejects lowercase password/client_secret/multi-colon pairs); only explicit narrow capability scopes are allowed in scopes[]
  for (const bad of ['password:mysecretphrase', 'client_secret:lowercasevalue', 'access_token:lowercasevalue', 'google:password:secret', 'token:abc123xyz', 'token=read', 'token: read']) {
    assert.equal(looksLikeSecret(bad), true, bad);
  }
  const allowedScopeParsed = parseCredentialRequirements(
    [{ provider: 'vault', kind: 'oauth2', scopes: ['secret:read', 'token:read', 'key:read'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null }],
    { strict: true },
  );
  assert.deepEqual(allowedScopeParsed.problems, []);
  const badScopeParsed = parseCredentialRequirements(
    [{ provider: 'vault', kind: 'oauth2', scopes: ['password:mysecretphrase'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null }],
    { strict: true },
  );
  assert.ok(badScopeParsed.problems.length > 0);
  const scopeOkGbrain = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: [
          { id: 'google:a', provider: 'google', account: 'a', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'ready' },
          { id: 'vault:a', provider: 'vault', account: 'a', kind: 'oauth2', scopes: ['secret:read'], mutating: false, offline_capable: false, readiness: 'ready' },
        ],
      }),
      stderr: '',
    }),
  });
  const scopeOkRes = await scopeOkGbrain.checkReadiness([
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(scopeOkRes.readiness, 'ready');

  // 13. CompositeCredentialProvider rejects AKIA-style uppercase secrets smuggled via item.env_vars
  const akiaFake = 'AKIA' + 'IOSFODNN7EXAMPLE';
  const akiaChild = {
    name: 'akia-child',
    async checkReadiness(reqs) {
      return {
        contract_version: CREDENTIALS_CONTRACT_VERSION,
        provider_name: 'akia-child',
        authoritative: true,
        readiness: 'ready',
        checked_at: '2026-12-07T00:00:00.000Z',
        items: reqs.map((r) => ({
          grant_id: r.provider + ':default',
          provider: r.provider,
          account: 'default',
          kind: r.kind,
          scopes: [...r.scopes],
          mutating: r.mutating,
          offline_capable: r.offline_capable,
          optional: Boolean(r.optional),
          via: r.via ?? 'direct',
          readiness: 'ready',
          location: 'local_env',
          env_vars: [akiaFake],
          checked_at: '2026-12-07T00:00:00.000Z',
        })),
      };
    },
  };
  const akiaRes = await new CompositeCredentialProvider({ directProvider: akiaChild }).checkReadiness([
    { provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, via: 'direct', env_fallback: 'EXA_API_KEY' },
  ]);
  assert.equal(akiaRes.readiness, 'backend_unavailable');
  assert.equal(JSON.stringify(akiaRes).includes(akiaFake), false);

  // 14. GBrainCliCredentialProvider honors past expiry timestamp and ranks incomplete grants deterministically ahead of mismatch
  const staleExpiryGbrain = new GBrainCliCredentialProvider({
    now: () => new Date('2026-12-07T12:00:00.000Z'),
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: [
          { id: 'google:a', provider: 'google', account: 'a', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'ready', expiry: '2026-12-07T11:30:00.000Z' },
        ],
      }),
      stderr: '',
    }),
  });
  const staleExpiryRes = await staleExpiryGbrain.checkReadiness([
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(staleExpiryRes.items[0].readiness, 'expired');

  const orderTest = async (list) =>
    new GBrainCliCredentialProvider({
      exec: async () => ({ stdout: JSON.stringify({ ok: true, credentials: list }), stderr: '' }),
    }).checkReadiness([
      { provider: 'google', kind: 'oauth2', scopes: ['calendar:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
    ]);
  const mismatchEntry = { id: 'google:m', provider: 'google', account: 'm', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'ready' };
  const incompleteEntry = { id: 'google:i', provider: 'google', account: 'i', readiness: 'ready' };
  const ordA = await orderTest([mismatchEntry, incompleteEntry]);
  const ordB = await orderTest([incompleteEntry, mismatchEntry]);
  assert.equal(ordA.readiness, 'not_checked');
  assert.equal(ordA.authoritative, false);
  assert.equal(ordB.readiness, 'not_checked');
  assert.equal(ordB.authoritative, false);

  // 15. Both extractFrontmatter and parseSkillDoc reject duplicate YAML keys and fail closed
  const dupMd = '---\nname: a\naudience: owner\naudience: null\ndisable-model-invocation: true\ndisable-model-invocation: false\n---\nBody';
  const dupFm = extractFrontmatter(dupMd);
  assert.equal(dupFm.present, true);
  assert.ok(dupFm.error);
  assert.equal(dupFm.data, null);
  const dupDoc = parseSkillDoc(dupMd);
  assert.equal(dupDoc.modelInvocable, false);
  assert.equal(dupDoc.eligible, false);
  assert.equal(dupDoc.audience, 'owner');

  // 16. Malformed non-null expiry fails closed (backend_unavailable), while null/undefined stays non-expiring
  for (const badExpiry of ['2020-01-01 00:00:00Z', '2020-01-01T00:00:00', 1577836800, 'expired-yesterday']) {
    const badExpGbrain = new GBrainCliCredentialProvider({
      exec: async () => ({
        stdout: JSON.stringify({
          ok: true,
          credentials: [
            { id: 'google:a', provider: 'google', account: 'a', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'ready', expiry: badExpiry },
          ],
        }),
        stderr: '',
      }),
    });
    const badExpRes = await badExpGbrain.checkReadiness([
      { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
    ]);
    assert.equal(badExpRes.readiness, 'backend_unavailable', String(badExpiry));
    assert.equal(badExpRes.authoritative, false);
  }

  // 17. Composite rejects per-item readiness='not_required' from custom sub-providers and fails closed
  const nrChild = {
    name: 'nr-child',
    async checkReadiness(reqs) {
      return {
        contract_version: CREDENTIALS_CONTRACT_VERSION,
        provider_name: 'nr-child',
        authoritative: true,
        readiness: 'not_required',
        checked_at: '2026-12-07T00:00:00.000Z',
        items: reqs.map((r) => ({
          grant_id: r.provider + ':default',
          provider: r.provider,
          account: 'default',
          kind: r.kind,
          scopes: [...r.scopes],
          mutating: r.mutating,
          offline_capable: r.offline_capable,
          optional: false,
          via: r.via ?? 'direct',
          readiness: 'not_required',
          location: 'none',
          checked_at: '2026-12-07T00:00:00.000Z',
        })),
      };
    },
  };
  const nrRes = await new CompositeCredentialProvider({ directProvider: nrChild }).checkReadiness([
    { provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, via: 'direct', env_fallback: 'EXA_API_KEY' },
  ]);
  assert.equal(nrRes.readiness, 'backend_unavailable');
  assert.equal(nrRes.authoritative, false);

  // 18. Linear-time ReDoS safety on 100k inputs
  const t0 = Date.now();
  assert.equal(looksLikeSecret('a'.repeat(100_000)), false);
  scrubCredentialCause('='.repeat(50_000) + '!');
  scrubCredentialCause('a'.repeat(100_000));
  assert.ok(Date.now() - t0 < 500, 'looksLikeSecret/scrubCredentialCause must stay linear-time (<500ms)');

  // 19. Long OAuth, GCP service-account, and Slack workspace email grant/account IDs are never false-positive secrets
  for (const id of [
    'google:alice.smith.acct2@example.com',
    'google:Alice.Smith.Division@example.org',
    'google:service-account-12345@example.net',
    'slack:T01234567/alice.member@example.com',
    'backup-bot+prod-12345.worker@example.org',
  ]) {
    assert.equal(looksLikeSecret(id), false, id);
  }
  const emailVault = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: {
          'google:alice.smith.acct2@example.com': {
            provider: 'google',
            account: 'alice.smith.acct2@example.com',
            kind: 'oauth2',
            scopes: ['gmail:readonly'],
            mutating: false,
            offline_capable: false,
            readiness: 'ready',
          },
          'slack:T01234567/alice.member@example.com': {
            provider: 'slack',
            account: 'T01234567/alice.member@example.com',
            kind: 'bearer',
            scopes: ['channels:read'],
            mutating: false,
            offline_capable: false,
            readiness: 'ready',
          },
        },
      }),
      stderr: '',
    }),
  });
  const emailRes = await emailVault.checkReadiness([
    { provider: 'slack', kind: 'bearer', scopes: ['channels:read'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(emailRes.readiness, 'ready');

  // 20. U+061C bidi split secret caught & impossible calendar ISO dates fail closed
  const almKey = 'sk\u061c-' + ['ant', 'A1b2C3d4E5f6G7h8I9j0'].join('-');
  assert.equal(looksLikeSecret(almKey), true);
  assert.equal(scrubCredentialCause('err ' + almKey).includes('A1b2C3d4E5f6G7h8I9j0'), false);

  for (const badCal of ['2026-02-31T00:00:00Z', '2026-01-01T24:00:00Z', '2026-13-01T00:00:00Z']) {
    const badCalGbrain = new GBrainCliCredentialProvider({
      exec: async () => ({
        stdout: JSON.stringify({
          ok: true,
          credentials: [
            { id: 'google:a', provider: 'google', account: 'a', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'ready', expiry: badCal },
          ],
        }),
        stderr: '',
      }),
    });
    const badCalRes = await badCalGbrain.checkReadiness([
      { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
    ]);
    assert.equal(badCalRes.readiness, 'backend_unavailable', badCal);
  }

  // 21. Underscore-prefixed env-var assignments, colon-prefixed 40-char secrets, punctuated high-entropy tokens, password-only URLs, and safety.ts
  assert.equal(scrubCredentialCause('Error: EXA_API_KEY=live_exa_secret_998877 rejected').includes('live_exa_secret_998877'), false);
  assert.equal(scrubCredentialCause('RESTIC_PASSWORD=hunter2').includes('hunter2'), false);
  assert.equal(looksLikeSecret('EXA_API_KEY=my_val_123'), true);
  assert.equal(looksLikeSecret('Configure EXA_API_KEY in your environment'), false);

  const prefixedTok = 'google:A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';
  assert.equal(looksLikeSecret(prefixedTok), true);
  const tokGrantGbrain = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: [
          { id: prefixedTok, provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'ready' },
        ],
      }),
      stderr: '',
    }),
  });
  const tokGrantRes = await tokGrantGbrain.checkReadiness([
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(tokGrantRes.readiness, 'backend_unavailable');

  assert.equal(scrubCredentialCause('Invalid credential A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0.').includes('A1b2C3d4E5f6'), false);
  assert.equal(scrubCredentialCause('Failed for A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0: unauthorized').includes('A1b2C3d4E5f6'), false);
  assert.equal(looksLikeSecret('redis://:secret123@host:6379'), true);
  assert.equal(scrubCredentialCause('connect failed: redis://:secret123@host:6379').includes('secret123'), false);

  const safetyEnvAssign = assessSkillSafetyDiff('Safe baseline.', 'Safe baseline.\n' + ['EXA_API', '_KEY=live_exa_val_998877'].join(''));
  assert.equal(safetyEnvAssign.safe, false);
});

test('seal8 hardening: linear slash scrubbing, signed URLs, composite capability checks, duplicate grant IDs, scope normalization, group invariants, and bounded-yaml reason check', async () => {
  // 1. Linear-time scrubCredentialCause on long slash runs
  const t0 = Date.now();
  scrubCredentialCause('/'.repeat(100_000) + '#');
  scrubCredentialCause('a/'.repeat(50_000) + '#');
  assert.ok(Date.now() - t0 < 500, 'scrubCredentialCause must stay linear on slash runs');

  // 2. Signed URL query params, fragments, single-token URL creds, dot-delimited & whitespace-preceded secrets
  const signedCause = 'fetch failed https://storage.example.com/obj?X-Amz-Signature=opaqueSig998877&X-Amz-Expires=300';
  const scrubbedSigned = scrubCredentialCause(signedCause);
  assert.equal(scrubbedSigned.includes('opaqueSig998877'), false, scrubbedSigned);
  assert.ok(scrubbedSigned.includes('https://storage.example.com/obj?[REDACTED]'), scrubbedSigned);

  const fragCause = 'redirect https://auth.example.com/cb#access_token=fragSecret998877';
  assert.equal(scrubCredentialCause(fragCause).includes('fragSecret998877'), false);

  const unprefixedTok = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';
  assert.equal(looksLikeSecret('default ' + unprefixedTok), true);
  assert.equal(looksLikeSecretScope('search:read ' + unprefixedTok), true);
  assert.equal(looksLikeSecret('https://' + unprefixedTok + '@github.com/org/repo'), true);
  assert.equal(scrubCredentialCause('err https://' + unprefixedTok + '@github.com/org/repo').includes(unprefixedTok), false);
  assert.equal(scrubCredentialCause('err v1.' + unprefixedTok + '.sig').includes(unprefixedTok), false);

  // 3. CompositeCredentialProvider rejects child ready for wrong account / read-only / missing scopes / wrong kind / unattested metadata
  const buggyChild = {
    name: 'buggy-child',
    async checkReadiness(reqs) {
      return {
        contract_version: CREDENTIALS_CONTRACT_VERSION,
        provider_name: 'buggy-child',
        authoritative: true,
        readiness: 'ready',
        checked_at: '2026-12-07T00:00:00.000Z',
        cause: 'signed https://vault.example.com/p?sig=syntheticOpaqueSignature123',
        items: reqs.map((r) => ({
          grant_id: r.provider + ':personal',
          provider: r.provider,
          account: 'personal',
          kind: r.kind,
          scopes: ['gmail:readonly'],
          mutating: false,
          offline_capable: false,
          optional: false,
          via: r.via ?? 'gbrain_connector',
          readiness: 'ready',
          location: 'gateway',
          checked_at: '2026-12-07T00:00:00.000Z',
        })),
      };
    },
  };
  const compBuggy = new CompositeCredentialProvider({
    directProvider: new EnvCredentialProvider({ env: {} }),
    connectorProvider: buggyChild,
  });
  const wrongAcctRes = await compBuggy.checkReadiness(
    [{ provider: 'google', kind: 'oauth2', scopes: ['gmail:send'], mutating: true, offline_capable: false, via: 'gbrain_connector', env_fallback: null }],
    { accountByProvider: { google: 'work' } },
  );
  assert.equal(wrongAcctRes.readiness, 'missing');
  assert.equal(wrongAcctRes.items[0].readiness, 'missing');
  assert.equal(wrongAcctRes.items[0].account, 'work');
  assert.equal(wrongAcctRes.items[0].grant_id, 'google:work');
  assert.equal(JSON.stringify(wrongAcctRes).includes('syntheticOpaqueSignature123'), false);

  // Same account but read-only / missing scopes -> missing
  const readOnlyRes = await compBuggy.checkReadiness(
    [{ provider: 'google', kind: 'oauth2', scopes: ['gmail:send'], mutating: true, offline_capable: false, via: 'gbrain_connector', env_fallback: null }],
    { accountByProvider: { google: 'personal' } },
  );
  assert.equal(readOnlyRes.readiness, 'missing');
  assert.equal(readOnlyRes.items[0].readiness, 'missing');

  // 4. GBrainCliCredentialProvider: duplicate grant ID keeps highest grant_generation and never resurrects superseded ready gen 1
  const supersededGbrain = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: [
          { id: 'google:work', provider: 'google', account: 'work', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'ready', grant_generation: 1 },
          { id: 'google:work', provider: 'google', account: 'work', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'missing', grant_generation: 2 },
        ],
      }),
      stderr: '',
    }),
  });
  const supersededRes = await supersededGbrain.checkReadiness(
    [{ provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null }],
    { accountByProvider: { google: 'work' } },
  );
  assert.equal(supersededRes.readiness, 'missing');
  assert.equal(supersededRes.items[0].grant_generation, 2);

  // Conflicting duplicate grant ID without distinct grant_generation fails closed as backend_unavailable
  const conflictGbrain = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: [
          { id: 'google:work', provider: 'google', account: 'work', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'ready', grant_generation: 2 },
          { id: 'google:work', provider: 'google', account: 'work', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'missing', grant_generation: 2 },
        ],
      }),
      stderr: '',
    }),
  });
  const conflictRes = await conflictGbrain.checkReadiness([
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ]);
  assert.equal(conflictRes.readiness, 'backend_unavailable');

  // 5. Providers normalize ANSI/control characters in req.scopes consistently
  const ansiReq = [
    { provider: 'google', kind: 'oauth2', scopes: ['\u001b[31mgmail:readonly\u001b[0m'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null },
  ];
  const envAnsi = await new EnvCredentialProvider({ env: {} }).checkReadiness(ansiReq);
  assert.deepEqual(envAnsi.items[0].scopes, ['gmail:readonly']);
  const gbrainAnsi = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: [
          { id: 'google:default', provider: 'google', account: 'default', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'ready' },
        ],
      }),
      stderr: '',
    }),
  });
  const gbrainAnsiRes = await gbrainAnsi.checkReadiness(ansiReq);
  assert.equal(gbrainAnsiRes.readiness, 'ready');

  // 6. validateRequirementsOrThrow enforces cross-entry any_of_group and gbrain_connector invariants
  const envProv = new EnvCredentialProvider({ env: { OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'y' } });
  await assert.rejects(
    () => envProv.checkReadiness([
      { provider: 'openai', kind: 'api_key', scopes: ['models:invoke'], mutating: false, offline_capable: false, any_of_group: 'g', any_of_min: 2, optional: false, env_fallback: 'OPENAI_API_KEY' },
      { provider: 'anthropic', kind: 'api_key', scopes: ['models:invoke'], mutating: false, offline_capable: false, any_of_group: 'g', any_of_min: 2, optional: true, env_fallback: 'ANTHROPIC_API_KEY' },
    ]),
    (err) => err instanceof CredentialError && err.code === 'credential_invalid_requirement',
  );
  await assert.rejects(
    () => envProv.checkReadiness([
      { provider: 'openai', kind: 'api_key', scopes: ['models:invoke'], mutating: false, offline_capable: false, any_of_group: 'g', env_fallback: 'OPENAI_API_KEY' },
      { provider: 'openai', kind: 'api_key', scopes: ['models:invoke'], mutating: false, offline_capable: false, any_of_group: 'g', env_fallback: 'OPENAI_API_KEY' },
    ]),
    (err) => err instanceof CredentialError && err.code === 'credential_invalid_requirement',
  );
  await assert.rejects(
    () => envProv.checkReadiness([
      { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: 'GOOGLE_TOKEN' },
    ]),
    (err) => err instanceof CredentialError && err.code === 'credential_invalid_requirement',
  );

  // 7. loadBoundedYaml inspects err.reason rather than YAML source snippets, and supports maxDepth > 100
  assert.throws(
    () => loadBoundedYaml('desc: "unterminated call stack'),
    (err) => !(err instanceof YamlLimitError),
  );
  const syntaxCallStackDoc = parseSkillDoc('---\ndesc: "unterminated call stack\n---\nBody');
  assert.equal(syntaxCallStackDoc.modelInvocable, true);
  assert.ok(Array.isArray(loadBoundedYaml('['.repeat(105) + ']'.repeat(105), { maxDepth: 200 })));
});

test('seal9 hardening: IPv6/userinfo signed URLs, lowercase PEM, linear URL scan, namespaced base64 with slash, cross-backend any_of_group, composite mode/branch coverage, and order-independent grant generations', async () => {
  // 1. Signed URLs with userinfo, IPv6 literals, and enclosing brackets + lowercase PEM
  const userinfoSigned = scrubCredentialCause('fail https://u:p@storage.example.com/obj?sig=deadbeef12345678');
  assert.equal(userinfoSigned.includes('deadbeef12345678'), false, userinfoSigned);
  assert.equal(userinfoSigned.includes('u:p'), false, userinfoSigned);
  assert.ok(userinfoSigned.includes('https://[REDACTED]@storage.example.com/obj?[REDACTED]'), userinfoSigned);

  const ipv6Signed = scrubCredentialCause('fail https://[::1]:8443/obj?sig=deadbeef12345678');
  assert.equal(ipv6Signed.includes('deadbeef12345678'), false, ipv6Signed);
  assert.ok(ipv6Signed.includes('https://[::1]:8443/obj?[REDACTED]'), ipv6Signed);

  const bracketWrapped = scrubCredentialCause('see [https://[::1]/obj?sig=deadbeef12345678]');
  assert.equal(bracketWrapped.includes('deadbeef12345678'), false, bracketWrapped);

  const lowerPem = scrubCredentialCause(['-----begin', 'private', 'key-----', 'abcdef'].join(' '));
  assert.equal(lowerPem.includes('abcdef'), false, lowerPem);

  // 2. Linear-time URL secret check on 60 KB repeated scheme input
  const t0 = Date.now();
  const bigScheme = 'a://'.repeat(15_000);
  assert.equal(looksLikeSecret(bigScheme), false);
  assert.ok(Date.now() - t0 < 250, 'URL secret check must stay linear on repeated schemes');

  // 3. Namespaced Base64 secret containing '/' caught before '/' splitting
  const slashB64 = 'google:AbCdEf1234567890GhIj/KlMnOpQrStUvWxYz1234';
  assert.equal(looksLikeSecret(slashB64), true);

  // 4. CompositeCredentialProvider supports cross-backend any_of_group (any_of_min: 2 across direct + connector)
  const readyConnector = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: [
          { id: 'google:default', provider: 'google', account: 'default', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, readiness: 'ready' },
        ],
      }),
      stderr: '',
    }),
  });
  const crossComp = new CompositeCredentialProvider({
    directProvider: new EnvCredentialProvider({ env: { EXA_API_KEY: 'ok' } }),
    connectorProvider: readyConnector,
  });
  const crossRes = await crossComp.checkReadiness([
    { provider: 'exa', kind: 'api_key', scopes: ['search:read'], mutating: false, offline_capable: true, via: 'direct', any_of_group: 'sources', any_of_min: 2, env_fallback: 'EXA_API_KEY' },
    { provider: 'google', kind: 'oauth2', scopes: ['gmail:readonly'], mutating: false, offline_capable: false, via: 'gbrain_connector', any_of_group: 'sources', any_of_min: 2, env_fallback: null },
  ]);
  assert.equal(crossRes.readiness, 'ready');
  assert.equal(crossRes.authoritative, true);

  // 5. CompositeCredentialProvider rejects unattested metadata, wrong kind, missing scopes, and incompatible via/location
  const mkChild = (over) => ({
    name: 'mock-child',
    async checkReadiness(reqs) {
      return {
        contract_version: CREDENTIALS_CONTRACT_VERSION,
        provider_name: 'mock-child',
        authoritative: true,
        readiness: 'ready',
        checked_at: '2026-12-07T00:00:00.000Z',
        items: reqs.map((r) => ({
          grant_id: r.provider + ':default',
          provider: r.provider,
          account: 'default',
          kind: r.kind,
          scopes: ['gmail:send'],
          mutating: true,
          offline_capable: false,
          optional: false,
          via: r.via ?? 'gbrain_connector',
          readiness: 'ready',
          location: 'gateway',
          checked_at: '2026-12-07T00:00:00.000Z',
          ...over,
        })),
      };
    },
  });
  const writeReq = [{ provider: 'google', kind: 'oauth2', scopes: ['gmail:send'], mutating: true, offline_capable: false, via: 'gbrain_connector', env_fallback: null }];
  const runChild = (over) =>
    new CompositeCredentialProvider({ directProvider: new EnvCredentialProvider({ env: {} }), connectorProvider: mkChild(over) }).checkReadiness(writeReq);

  const unattested = await runChild({ scopes: undefined, mutating: undefined });
  assert.equal(unattested.items[0].readiness, 'not_checked');
  assert.equal(unattested.authoritative, false);

  const wrongKind = await runChild({ kind: 'api_key' });
  assert.equal(wrongKind.items[0].readiness, 'missing');
  assert.equal(wrongKind.items[0].cause, 'grant kind does not match requirement');

  const missingScope = await runChild({ scopes: ['gmail:readonly'] });
  assert.equal(missingScope.items[0].readiness, 'missing');
  assert.equal(missingScope.items[0].cause, 'grant missing required scopes');

  const wrongVia = await runChild({ via: 'direct', location: 'local_env' });
  assert.equal(wrongVia.items[0].readiness, 'missing');
  assert.equal(wrongVia.items[0].cause, 'grant delivery mode does not match requirement');

  const wrongLoc = await runChild({ via: 'gbrain_connector', location: 'local_env' });
  assert.equal(wrongLoc.items[0].readiness, 'missing');
  assert.equal(wrongLoc.items[0].cause, 'grant delivery mode does not match requirement');

  // 6. GBrainCliCredentialProvider: order-independent generation conflicts, scope-order equivalence, and fractional generation rejection
  const connReq = [{ provider: 'google', kind: 'oauth2', scopes: ['lookup', 'read'], mutating: false, offline_capable: false, via: 'gbrain_connector', env_fallback: null }];
  const gen1a = { id: 'google:work', provider: 'google', account: 'work', kind: 'oauth2', scopes: ['lookup', 'read'], mutating: false, offline_capable: false, readiness: 'ready', grant_generation: 1 };
  const gen1b = { id: 'google:work', provider: 'google', account: 'work', kind: 'oauth2', scopes: ['lookup', 'read'], mutating: false, offline_capable: false, readiness: 'missing', grant_generation: 1 };
  const gen2 = { id: 'google:work', provider: 'google', account: 'work', kind: 'oauth2', scopes: ['lookup', 'read'], mutating: false, offline_capable: false, readiness: 'ready', grant_generation: 2 };

  for (const rows of [[gen1a, gen1b, gen2], [gen2, gen1a, gen1b]]) {
    const p = new GBrainCliCredentialProvider({
      exec: async () => ({ stdout: JSON.stringify({ ok: true, credentials: rows }), stderr: '' }),
    });
    const res = await p.checkReadiness(connReq, { accountByProvider: { google: 'work' } });
    assert.equal(res.readiness, 'backend_unavailable');
  }

  // Same generation with reordered scopes is NOT a conflict
  const reorderedScopesProv = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: [
          { ...gen2, scopes: ['lookup', 'read'] },
          { ...gen2, scopes: ['read', 'lookup'] },
        ],
      }),
      stderr: '',
    }),
  });
  const reorderedRes = await reorderedScopesProv.checkReadiness(connReq, { accountByProvider: { google: 'work' } });
  assert.equal(reorderedRes.readiness, 'ready');

  // Fractional grant_generation rejected as malformed
  const fracProv = new GBrainCliCredentialProvider({
    exec: async () => ({
      stdout: JSON.stringify({
        ok: true,
        credentials: [
          { ...gen1b, grant_generation: 1 },
          { ...gen1a, grant_generation: 1.5 },
        ],
      }),
      stderr: '',
    }),
  });
  const fracRes = await fracProv.checkReadiness(connReq, { accountByProvider: { google: 'work' } });
  assert.equal(fracRes.readiness, 'backend_unavailable');
});
