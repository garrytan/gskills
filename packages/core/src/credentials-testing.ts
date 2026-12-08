import assert from 'node:assert/strict';
import {
  CREDENTIALS_CONTRACT_VERSION,
  CREDENTIAL_LOCATIONS,
  PROVIDER_SLUG_RE,
  READINESS_STATES,
  type CredentialProvider,
  type CredentialRequirement,
} from './credentials.js';

export interface CredentialProviderScenario {
  /** Secret entries seeded as configured in this scenario (provider -> canary secret string). */
  configured: Record<string, string>;
  /** Optional blank/whitespace entries to verify blank-as-unset handling (provider -> whitespace string). */
  blank?: Record<string, string>;
  /** Optional expired provider names (if the backend supports expiry). */
  expired?: string[];
  /** Optional provider -> env var name mapping for env-backed providers. */
  envVarByProvider: Record<string, string>;
  /** Optional per-provider account overrides (provider -> account). */
  accountByProvider?: Record<string, string>;
  /** When true, simulate an unavailable/unreachable backend. */
  backendUnavailable?: boolean;
}

export type CredentialProviderTestFactory = (
  scenario: CredentialProviderScenario,
) => CredentialProvider | Promise<CredentialProvider>;

export interface ContractTestResult {
  passed: string[];
  providerName: string;
}

const VALID_READINESS = new Set<string>(READINESS_STATES);
const VALID_LOCATIONS = new Set<string>(CREDENTIAL_LOCATIONS);

function assertSecretFree(report: unknown, canaries: readonly string[], label: string): void {
  const serialized = JSON.stringify(report);
  for (const canary of canaries) {
    if (!canary || !canary.trim()) continue;
    assert.equal(
      serialized.includes(canary),
      false,
      `${label}: CredentialReadinessReport must NEVER contain raw secret values`,
    );
  }
}

function assertReportShape(report: Awaited<ReturnType<CredentialProvider['checkReadiness']>>, label: string): void {
  assert.equal(report.contract_version, CREDENTIALS_CONTRACT_VERSION, `${label}: contract_version must be 1`);
  assert.equal(typeof report.provider_name, 'string', `${label}: provider_name must be a string`);
  assert.ok(report.provider_name.trim().length > 0, `${label}: provider_name must be non-empty`);
  assert.equal(typeof report.authoritative, 'boolean', `${label}: authoritative must be boolean`);
  assert.ok(VALID_READINESS.has(report.readiness), `${label}: invalid readiness ${report.readiness}`);
  assert.ok(!Number.isNaN(Date.parse(report.checked_at)), `${label}: checked_at must be ISO-8601`);
  assert.ok(Array.isArray(report.items), `${label}: items must be an array`);
  for (const item of report.items) {
    assert.equal(typeof item.grant_id, 'string', `${label}: grant_id must be a string`);
    assert.ok(item.grant_id.trim().length > 0, `${label}: grant_id must be non-empty`);
    assert.match(item.provider, PROVIDER_SLUG_RE, `${label}: invalid provider ${item.provider}`);
    assert.equal(typeof item.account, 'string', `${label}: account must be a string`);
    assert.ok(item.account.trim().length > 0, `${label}: account must be non-empty`);
    assert.ok(VALID_READINESS.has(item.readiness), `${label}: invalid item readiness ${item.readiness}`);
    assert.ok(VALID_LOCATIONS.has(item.location), `${label}: invalid item location ${item.location}`);
    assert.ok(!Number.isNaN(Date.parse(item.checked_at)), `${label}: item checked_at must be ISO-8601`);
  }
}

/**
 * Reusable conformance suite for any `CredentialProvider` implementation.
 * Uses only `node:assert/strict` so it runs inside `node --test`, `bun test`,
 * Vitest, or Jest with zero test-runner coupling.
 */
export async function runCredentialProviderContractTests(
  factory: CredentialProviderTestFactory,
  opts: { testBackendUnavailable?: boolean } = {},
): Promise<ContractTestResult> {
  const passed: string[] = [];
  const envVarByProvider = {
    exa: 'EXA_API_KEY',
    firecrawl: 'FIRECRAWL_API_KEY',
    assemblyai: 'ASSEMBLYAI_API_KEY',
    deepgram: 'DEEPGRAM_API_KEY',
    groq: 'GROQ_API_KEY',
    x: 'X_BEARER_TOKEN',
  };
  const canaryExa = ['canary', 'secret', 'exa', '9f8e7d6c5b4a'].join('-');
  const canaryGroq = ['canary', 'secret', 'groq', '1a2b3c4d5e6f'].join('-');
  const canaryX = ['canary', 'secret', 'x', 'a1b2c3d4e5f6'].join('-');
  const allCanaries = [canaryExa, canaryGroq, canaryX];

  const reqExa: CredentialRequirement = {
    provider: 'exa',
    kind: 'api_key',
    scopes: ['search:read'],
    mutating: false,
    offline_capable: true,
    via: 'direct',
    env_fallback: 'EXA_API_KEY',
  };
  const reqFirecrawl: CredentialRequirement = {
    provider: 'firecrawl',
    kind: 'api_key',
    scopes: ['scrape:read'],
    mutating: false,
    offline_capable: true,
    via: 'direct',
    env_fallback: 'FIRECRAWL_API_KEY',
  };

  // 1. Empty requirements -> not_required
  const pEmpty = await factory({ configured: {}, envVarByProvider });
  const providerName = pEmpty.name;
  const rEmpty = await pEmpty.checkReadiness([]);
  assertReportShape(rEmpty, 'empty');
  assert.equal(rEmpty.readiness, 'not_required');
  assert.equal(rEmpty.items.length, 0);
  passed.push('empty_not_required');

  // 2. Single ready requirement + zero-secret guarantee
  const pReady = await factory({ configured: { exa: canaryExa }, envVarByProvider });
  const rReady = await pReady.checkReadiness([reqExa]);
  assertReportShape(rReady, 'single_ready');
  assert.equal(rReady.readiness, 'ready');
  assert.equal(rReady.items[0]?.readiness, 'ready');
  assert.equal(rReady.items[0]?.grant_id, 'exa:default');
  assertSecretFree(rReady, allCanaries, 'single_ready');
  passed.push('single_ready_and_secret_free');

  // 3. Single missing requirement + clean secret-free fix (no literal export VAR=<key> trap)
  const pMissing = await factory({ configured: {}, envVarByProvider });
  const rMissing = await pMissing.checkReadiness([reqExa]);
  assertReportShape(rMissing, 'single_missing');
  assert.equal(rMissing.readiness, 'missing');
  assert.equal(rMissing.items[0]?.readiness, 'missing');
  assert.ok(rMissing.items[0]?.fix && rMissing.items[0].fix.length > 0, 'missing item must provide fix guidance');
  assert.equal(/\bexport\s+[A-Z0-9_]+=/i.test(rMissing.items[0]!.fix!), false, 'fix must not print literal export VAR=... trap');
  passed.push('single_missing');

  // 4. Blank/whitespace-only secret treated as missing
  const pBlank = await factory({ configured: {}, blank: { exa: '   \t  ' }, envVarByProvider });
  const rBlank = await pBlank.checkReadiness([reqExa]);
  assertReportShape(rBlank, 'blank_as_unset');
  assert.equal(rBlank.readiness, 'missing');
  passed.push('blank_as_unset');

  // 5. any_of_group satisfied when any one member is ready, missing when all are missing
  const groupReqs: CredentialRequirement[] = [
    {
      provider: 'assemblyai',
      kind: 'api_key',
      scopes: ['audio:transcribe'],
      mutating: false,
      offline_capable: true,
      via: 'direct',
      any_of_group: 'transcription',
      env_fallback: 'ASSEMBLYAI_API_KEY',
    },
    {
      provider: 'deepgram',
      kind: 'api_key',
      scopes: ['audio:transcribe'],
      mutating: false,
      offline_capable: true,
      via: 'direct',
      any_of_group: 'transcription',
      env_fallback: 'DEEPGRAM_API_KEY',
    },
    {
      provider: 'groq',
      kind: 'api_key',
      scopes: ['audio:transcribe'],
      mutating: false,
      offline_capable: true,
      via: 'direct',
      any_of_group: 'transcription',
      env_fallback: 'GROQ_API_KEY',
    },
  ];
  const pGroupHit = await factory({ configured: { groq: canaryGroq }, envVarByProvider });
  const rGroupHit = await pGroupHit.checkReadiness(groupReqs);
  assertReportShape(rGroupHit, 'any_of_group_hit');
  assert.equal(rGroupHit.readiness, 'ready');
  assertSecretFree(rGroupHit, allCanaries, 'any_of_group_hit');

  const pGroupMiss = await factory({ configured: {}, envVarByProvider });
  const rGroupMiss = await pGroupMiss.checkReadiness(groupReqs);
  assertReportShape(rGroupMiss, 'any_of_group_miss');
  assert.equal(rGroupMiss.readiness, 'missing');
  passed.push('any_of_group');

  // 5b. any_of_min >= 2 requires at least N distinct ready providers in the group
  const minTwoReqs: CredentialRequirement[] = [
    { ...reqExa, any_of_group: 'multi_lab', any_of_min: 2 },
    { ...reqFirecrawl, any_of_group: 'multi_lab', any_of_min: 2 },
    {
      provider: 'groq',
      kind: 'api_key',
      scopes: ['models:invoke'],
      mutating: false,
      offline_capable: true,
      via: 'direct',
      any_of_group: 'multi_lab',
      any_of_min: 2,
      env_fallback: 'GROQ_API_KEY',
    },
  ];
  const pMinOne = await factory({ configured: { exa: canaryExa }, envVarByProvider });
  const rMinOne = await pMinOne.checkReadiness(minTwoReqs);
  assertReportShape(rMinOne, 'any_of_min_one_of_two');
  assert.equal(rMinOne.readiness, 'missing');
  assertSecretFree(rMinOne, allCanaries, 'any_of_min_one_of_two');

  const pMinTwo = await factory({ configured: { exa: canaryExa, groq: canaryGroq }, envVarByProvider });
  const rMinTwo = await pMinTwo.checkReadiness(minTwoReqs);
  assertReportShape(rMinTwo, 'any_of_min_two_of_two');
  assert.equal(rMinTwo.readiness, 'ready');
  assertSecretFree(rMinTwo, allCanaries, 'any_of_min_two_of_two');
  passed.push('any_of_min');

  // 6. Optional requirement missing -> overall not_required
  const rOpt = await pMissing.checkReadiness([{ ...reqFirecrawl, optional: true }]);
  assertReportShape(rOpt, 'optional_missing');
  assert.equal(rOpt.readiness, 'not_required');
  assert.equal(rOpt.items[0]?.optional, true);
  assert.equal(rOpt.items[0]?.readiness, 'missing');
  passed.push('optional_requirement');

  // 7. Single-char provider slug ("x") & account qualification
  const reqX: CredentialRequirement = {
    provider: 'x',
    kind: 'bearer',
    scopes: ['tweets:read'],
    mutating: false,
    offline_capable: true,
    via: 'direct',
    env_fallback: 'X_BEARER_TOKEN',
  };
  const pAcct = await factory({
    configured: { x: canaryX },
    envVarByProvider,
    accountByProvider: { x: 'work' },
  });
  const rAcct = await pAcct.checkReadiness([reqX], { accountByProvider: { x: 'work' } });
  assertReportShape(rAcct, 'account_qualified');
  assert.equal(rAcct.readiness, 'ready');
  assert.equal(rAcct.items[0]?.grant_id, 'x:work');
  assert.equal(rAcct.items[0]?.account, 'work');
  assertSecretFree(rAcct, allCanaries, 'account_qualified');
  passed.push('single_char_provider_and_account');

  // 8. Optional backend_unavailable check
  if (opts.testBackendUnavailable) {
    const pDown = await factory({ configured: {}, envVarByProvider, backendUnavailable: true });
    const rDown = await pDown.checkReadiness([reqExa]);
    assertReportShape(rDown, 'backend_unavailable');
    assert.equal(rDown.authoritative, false);
    assert.equal(rDown.readiness, 'backend_unavailable');
    assert.equal(rDown.items[0]?.readiness, 'backend_unavailable');
    passed.push('backend_unavailable');
  }

  return { passed, providerName };
}
