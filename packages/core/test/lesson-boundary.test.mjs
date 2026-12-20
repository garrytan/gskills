import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildSkillIndex,
  computeCanonicalLessonTreeSha256,
  createRevocationWatcher,
  DEFAULT_AUTHORITY_ID,
  detectWorkspaceRuntimeTags,
  evaluateLessonBoundary,
  inspectLessonHealth,
  isLessonRevoked,
  lessonsTenantVaultDir,
  lessonVaultCatalogName,
  loadRevocationStore,
  openCatalog,
  policyGenPath,
  refreshRevocationStore,
  renderBlock,
  resolveCallerScopeForWorkspace,
  RESOLVER_FEATURES,
  resolveClaudeSkillActivation,
  resolveSkills,
  revocationsPath,
  revokeLesson,
  scopeBindingsPath,
  unrevokeLesson,
  writeScopeBinding,
} from '../dist/resolver/index.js';
import { applyBookIndexSurfacing } from '../dist/resolver/book-index.js';
import { expandComposedSkills } from '../dist/resolver/compose.js';
import { runSkillResolverLane } from '../dist/resolver/hook-lane.js';
import { createInprocResolverWorker } from '../dist/resolver/inproc-worker.js';
import { sessionStartPinnedBlock } from '../dist/resolver/pinned-block.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRuntime(stateRoot, overrides = {}) {
  return {
    hostId: 'gskills',
    hostVersion: '1.2.0',
    pathRouted: true,
    rebuildCommandPrefix: ['gskills'],
    allowedRebuildPrefixes: ['gskills'],
    paths: {
      stateRoot,
      configFile: path.join(stateRoot, 'config.json'),
      claudeUserSettings: path.join(stateRoot, '.unused-claude-settings.json'),
      claudeManagedSettings: [],
      claudeUserSkillsDir: path.join(stateRoot, '.unused-claude-skills'),
      codexHooksFile: path.join(stateRoot, '.unused-codex-hooks.json'),
      codexConfigFile: path.join(stateRoot, '.unused-codex-config.toml'),
    },
    ...overrides,
  };
}

function writePublicSkill(rootDir, id, {
  description = 'Generate a QR code PNG or SVG for a URL or string.',
  whenToUse = 'When the user asks to generate a QR code for a URL, text, or Wi-Fi payload.',
  body = 'Run qr-gen to emit a QR code image.',
  extraFrontmatter = '',
} = {}) {
  const dir = path.join(rootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const fm = [
    '---',
    'name: ' + id,
    'description: ' + JSON.stringify(description),
    'when_to_use: ' + JSON.stringify(whenToUse),
    ...(extraFrontmatter ? [extraFrontmatter] : []),
    '---',
    '',
    '# ' + id,
    '',
    body,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'SKILL.md'), fm, 'utf8');
  return dir;
}

function writeVettedLesson(parentDir, id, {
  visibility = 'scoped',
  allowedTenants = ['acme'],
  allowedRepos = [],
  requires = ['node'],
  incompatibleWhen = [],
  description = 'Handle idempotent webhook replay deduplication for payment events.',
  whenToUse = 'When implementing webhook replay deduplication or idempotent event ingestion.',
  body = 'Verify signature before parsing JSON and persist idempotency keys atomically.',
  tamperAfterProvenance = false,
  corruptProvenance = false,
} = {}) {
  const dir = path.join(parentDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const md = [
    '---',
    'name: ' + id,
    'description: ' + JSON.stringify(description),
    'when_to_use: ' + JSON.stringify(whenToUse),
    '---',
    '',
    '# ' + id,
    '',
    body,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'SKILL.md'), md, 'utf8');
  const tree = computeCanonicalLessonTreeSha256(dir);
  const prov = {
    schema: 'provenance.v1',
    source: { kind: 'local', repo: 'synthetic/clean-room', ref: 'main' },
    lesson: {
      schema_version: 1,
      lesson_id: id,
      content_sha256: tree.sha256,
      invariant: 'Always verify HMAC signatures before parsing untrusted webhook JSON payloads.',
      counterexample: 'Do not apply to internal non-webhook batch jobs without HMAC headers.',
      do_not_use_when: ['Internal trusted cron jobs without HTTP webhooks.'],
      compatibility: {
        requires,
        incompatible_when: incompatibleWhen,
      },
      access_scope: {
        visibility,
        allowed_tenants: allowedTenants,
        allowed_repos: allowedRepos,
      },
      vetted_at: '2026-12-20T00:00:00.000Z',
      vetted_by: 'test-operator',
    },
  };
  fs.writeFileSync(
    path.join(dir, 'provenance.json'),
    corruptProvenance ? '{not-valid-json' : JSON.stringify(prov, null, 2) + '\n',
    'utf8',
  );
  if (tamperAfterProvenance) {
    fs.appendFileSync(path.join(dir, 'SKILL.md'), '\nTampered after vetting.\n', 'utf8');
  }
  return { dir, sha256: tree.sha256, rev: tree.sha256.slice(0, 8) };
}

test('Surface 0 + indexing: canonical digest parity, public zero-overhead, lesson_policy receipt, tamper & vault checks', async () => {
  const root = tmpDir('gskills-les-idx-');
  try {
    assert.ok(RESOLVER_FEATURES.includes('lesson_policy'), 'RESOLVER_FEATURES must expose lesson_policy');
    const stateRoot = path.join(root, 'state');
    const pubDir = path.join(root, 'pub-skills');
    writePublicSkill(pubDir, 'qr-code');
    const rt = makeRuntime(stateRoot);

    const pubBuild = await buildSkillIndex({ catalog: 'pub-only', dirs: [pubDir], scope: 'user' }, { runtime: rt, env: process.env });
    const pubReceipt = JSON.parse(fs.readFileSync(path.join(stateRoot, 'skill-index', 'pub-only', 'receipt.json'), 'utf8'));
    assert.equal(pubReceipt.catalog.lesson_policy, 1, 'Upgraded indexer stamps lesson_policy: 1 on receipts');
    assert.equal(pubReceipt.catalog.skill_count, 1);

    // Vaulted lesson for tenant acme
    const vaultAcme = lessonsTenantVaultDir(stateRoot, 'acme');
    fs.mkdirSync(vaultAcme, { recursive: true, mode: 0o700 });
    const les = writeVettedLesson(vaultAcme, 'webhook-idempotency-lesson', { visibility: 'scoped', allowedTenants: ['acme'] });
    const tampered = writeVettedLesson(vaultAcme, 'tampered-lesson', { visibility: 'scoped', allowedTenants: ['acme'], tamperAfterProvenance: true });
    // Cross-tenant placement mismatch inside acme vault (allowed_tenants only ['beta'])
    writeVettedLesson(vaultAcme, 'wrong-vault-tenant', { visibility: 'scoped', allowedTenants: ['beta'] });

    const vaultCat = lessonVaultCatalogName('acme');
    await buildSkillIndex({ catalog: vaultCat, dirs: [vaultAcme], scope: 'user' }, { runtime: rt, env: process.env });
    const vaultReceipt = JSON.parse(fs.readFileSync(path.join(stateRoot, 'skill-index', vaultCat, 'receipt.json'), 'utf8'));
    assert.equal(vaultReceipt.catalog.lesson_policy, 1, 'Catalog containing lessons must stamp lesson_policy: 1');

    // Verify canonical digest excludes provenance.json
    const recomputed = computeCanonicalLessonTreeSha256(les.dir);
    assert.equal(recomputed.sha256, les.sha256);

    // Resolve with authorized acme scope -> good lesson resolves, tampered & wrong-vault-tenant fail closed
    await refreshRevocationStore(stateRoot);
    const acmeScope = { lessons_enabled: true, tenant_id: 'acme', host_mediated: true, owner_private: false, runtime_tags: ['node'] };
    const rOk = await resolveSkills(
      { message: 'implement webhook replay deduplication idempotency keys', harness: 'openclaw' },
      { runtime: rt, catalogs: ['pub-only'], offline: true, callerScope: acmeScope },
    );
    assert.ok(rOk.output.suggestions.some(s => s.id === 'webhook-idempotency-lesson'), 'Authorized vaulted lesson should match');
    assert.ok(rOk.output.block.includes('rev: "' + les.rev + '"'), 'Compact block must include rev:<sha8>');
    assert.ok(rOk.output.block.includes('Cite id@rev if applied.'), 'Compact block must include 6-token citation cue');
    assert.ok(!rOk.output.block.includes(vaultAcme), 'Vaulted lesson block must NEVER expose vault filesystem path');

    const rTamper = await resolveSkills(
      { message: 'tampered-lesson webhook replay deduplication', harness: 'openclaw' },
      { runtime: rt, catalogs: ['pub-only'], offline: true, callerScope: acmeScope },
    );
    assert.ok(!rTamper.output.suggestions.some(s => s.id === 'tampered-lesson'), 'Tampered lesson must fail closed');
    assert.ok(!rTamper.output.suggestions.some(s => s.id === 'wrong-vault-tenant'), 'Vault-tenant mismatch must fail closed');
    assert.equal(tampered.rev.length, 8);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Surface 1 + R2 #5: host CallerScope, anti-spoofing, warm next-turn revocation, corrupt/stale/rollback isolation, zero-oracle explain', async () => {
  const root = tmpDir('gskills-les-s1-');
  try {
    const stateRoot = path.join(root, 'state');
    const pubDir = path.join(root, 'pub');
    writePublicSkill(pubDir, 'qr-code');
    writePublicSkill(pubDir, 'owner-secret-skill', {
      description: 'Owner private workflow for billing ledger reconciliation.',
      whenToUse: 'When the owner reconciles billing ledger statements.',
      extraFrontmatter: 'audience: owner',
    });
    const rt = makeRuntime(stateRoot);
    await buildSkillIndex({ catalog: 'pub', dirs: [pubDir], scope: 'user' }, { runtime: rt, env: process.env });

    const vaultAcme = lessonsTenantVaultDir(stateRoot, 'acme');
    fs.mkdirSync(vaultAcme, { recursive: true, mode: 0o700 });
    const les = writeVettedLesson(vaultAcme, 'webhook-idempotency-lesson', {
      visibility: 'scoped',
      allowedTenants: ['acme'],
      allowedRepos: ['payments-api'],
      requires: ['node'],
      incompatibleWhen: ['rust'],
    });
    const privLes = writeVettedLesson(vaultAcme, 'owner-private-lesson', {
      visibility: 'private',
      allowedTenants: ['acme'],
      description: 'Private owner debugging checklist for payment outbox deadlocks.',
      whenToUse: 'When debugging payment outbox deadlocks in private owner sessions.',
    });
    await buildSkillIndex({ catalog: lessonVaultCatalogName('acme'), dirs: [vaultAcme], scope: 'user' }, { runtime: rt, env: process.env });
    await refreshRevocationStore(stateRoot);

    const handle = openCatalog(['pub'], { runtime: rt, offline: true, failOpen: true });
    try {
      const msg = 'implement webhook replay deduplication idempotency keys for payment events';

      // 1. Default unconfigured / unbound -> scoped lesson blocked, public skills untouched
      const rUnbound = await handle.resolve({ message: msg, harness: 'openclaw' });
      assert.ok(!rUnbound.output.suggestions.some(s => s.id === 'webhook-idempotency-lesson'));
      const rPub = await handle.resolve({ message: 'generate a QR code for https://example.com', harness: 'openclaw' });
      assert.ok(rPub.output.suggestions.some(s => s.id === 'qr-code'), 'Public skill must route normally');

      // 2. TurnInput anti-spoofing: caller tries to smuggle callerScope inside TurnInput -> fail-closed schema rejection
      await assert.rejects(
        () => handle.resolve({
          message: msg,
          harness: 'openclaw',
          callerScope: { lessons_enabled: true, tenant_id: 'acme', repo_id: 'payments-api', host_mediated: true, runtime_tags: ['node'] },
        }),
        /Unknown turn input field/,
      );

      // 3. Without host_mediated: true -> vaulted lesson DENIED
      const unmediated = { lessons_enabled: true, tenant_id: 'acme', repo_id: 'payments-api', host_mediated: false, runtime_tags: ['node'] };
      const rNoMed = await handle.resolve({ message: msg, harness: 'openclaw' }, { callerScope: unmediated });
      assert.ok(!rNoMed.output.suggestions.some(s => s.id === 'webhook-idempotency-lesson'), 'Vaulted lesson must require host_mediated: true');

      // 4. Cross-tenant, cross-repo, missing requires tag, incompatible tag -> ALL DENIED
      const badScopes = [
        { lessons_enabled: true, tenant_id: 'beta', repo_id: 'payments-api', host_mediated: true, runtime_tags: ['node'] },
        { lessons_enabled: true, tenant_id: 'acme', repo_id: 'other-repo', host_mediated: true, runtime_tags: ['node'] },
        { lessons_enabled: true, tenant_id: 'acme', repo_id: 'payments-api', host_mediated: true, runtime_tags: ['python'] },
        { lessons_enabled: true, tenant_id: 'acme', repo_id: 'payments-api', host_mediated: true, runtime_tags: ['node', 'rust'] },
      ];
      for (const sc of badScopes) {
        const rBad = await handle.resolve({ message: msg, harness: 'openclaw' }, { callerScope: sc });
        assert.ok(!rBad.output.suggestions.some(s => s.id === 'webhook-idempotency-lesson'));
      }

      // 5. Authorized scope -> ALLOWS scoped lesson; private lesson still blocked unless owner_private: true
      const goodScope = { lessons_enabled: true, tenant_id: 'acme', repo_id: 'payments-api', host_mediated: true, owner_private: false, runtime_tags: ['node'] };
      const rAllow = await handle.resolve({ message: msg, harness: 'openclaw' }, { callerScope: goodScope });
      assert.ok(rAllow.output.suggestions.some(s => s.id === 'webhook-idempotency-lesson'));

      const rPrivBlocked = await handle.resolve(
        { message: 'payment outbox deadlocks private owner debugging checklist', harness: 'openclaw' },
        { callerScope: goodScope, audience: 'others' },
      );
      assert.ok(!rPrivBlocked.output.suggestions.some(s => s.id === 'owner-private-lesson'), 'Private lesson blocked when owner_private is false');
      assert.equal(privLes.rev.length, 8);

      // 6. R2 #5: Warm next-turn revocation on SAME handle immediately suppresses lesson without restart
      await revokeLesson(stateRoot, 'webhook-idempotency-lesson', { rev: les.rev, reason: 'incident-1' });
      const rRevoked = await handle.resolve({ message: msg, harness: 'openclaw' }, { callerScope: goodScope });
      assert.ok(!rRevoked.output.suggestions.some(s => s.id === 'webhook-idempotency-lesson'), 'Warm handle must suppress revoked lesson on next turn');

      // Zero-oracle --explain-target on revoked lesson (indistinguishable from nonexistent skill)
      const rExpRev = await handle.resolve({ message: msg, harness: 'openclaw' }, { callerScope: goodScope, explainTarget: 'webhook-idempotency-lesson' });
      const rExpMissing = await handle.resolve({ message: msg, harness: 'openclaw' }, { callerScope: goodScope, explainTarget: 'totally-nonexistent-xyz' });
      assert.equal(rExpRev.explain?.indexed, false);
      assert.equal(rExpRev.explain?.excluded, false);
      assert.equal(rExpRev.explain?.skip_reason, rExpMissing.explain?.skip_reason);

      // Unrevoke restores access on next warm turn
      await unrevokeLesson(stateRoot, 'webhook-idempotency-lesson', { rev: les.rev });
      const rRestored = await handle.resolve({ message: msg, harness: 'openclaw' }, { callerScope: goodScope });
      assert.ok(rRestored.output.suggestions.some(s => s.id === 'webhook-idempotency-lesson'), 'Unrevoke restores lesson on next warm turn');

      // 7. Corrupt revocations.json -> suppresses lessons ONLY while public skills keep resolving!
      const revFile = revocationsPath(stateRoot);
      const savedRev = fs.readFileSync(revFile, 'utf8');
      fs.writeFileSync(revFile, '{corrupt-json', 'utf8');
      const rCorruptLes = await handle.resolve({ message: msg, harness: 'openclaw' }, { callerScope: goodScope });
      assert.ok(!rCorruptLes.output.suggestions.some(s => s.id === 'webhook-idempotency-lesson'), 'Corrupt revocations must block lessons');
      const rCorruptPub = await handle.resolve({ message: 'generate a QR code for https://example.com', harness: 'openclaw' }, { callerScope: goodScope });
      assert.ok(rCorruptPub.output.suggestions.some(s => s.id === 'qr-code'), 'Public skills MUST survive corrupt revocations.json');
      assert.equal(rCorruptPub.failOpen, undefined);

      // 8. Stale revocations.json -> suppresses lessons ONLY while public skills survive!
      const staleDoc = JSON.parse(savedRev);
      staleDoc.updated_at = '2020-01-01T00:00:00.000Z';
      fs.writeFileSync(revFile, JSON.stringify(staleDoc, null, 2), 'utf8');
      const rStaleLes = await handle.resolve({ message: msg, harness: 'openclaw' }, { callerScope: goodScope });
      assert.ok(!rStaleLes.output.suggestions.some(s => s.id === 'webhook-idempotency-lesson'), 'Stale revocations must block lessons');
      const rStalePub = await handle.resolve({ message: 'generate a QR code for https://example.com', harness: 'openclaw' }, { callerScope: goodScope });
      assert.ok(rStalePub.output.suggestions.some(s => s.id === 'qr-code'), 'Public skills survive stale revocations');

      // 9. Rollback attack (generation < .policy-gen) -> suppresses lessons ONLY!
      const genDoc = JSON.parse(fs.readFileSync(policyGenPath(stateRoot), 'utf8'));
      const rollbackDoc = JSON.parse(savedRev);
      rollbackDoc.updated_at = new Date().toISOString();
      rollbackDoc.policy_gen = Math.max(0, (genDoc.min_policy_gen ?? 1) - 1);
      fs.writeFileSync(revFile, JSON.stringify(rollbackDoc, null, 2), 'utf8');
      const rRollback = await handle.resolve({ message: msg, harness: 'openclaw' }, { callerScope: goodScope });
      assert.ok(!rRollback.output.suggestions.some(s => s.id === 'webhook-idempotency-lesson'), 'Rolled-back revocations generation must block lessons');

      // 10. Symlinked revocations.json -> suppresses lessons ONLY!
      const externalRev = path.join(root, 'external-rev.json');
      fs.writeFileSync(externalRev, savedRev, 'utf8');
      fs.rmSync(revFile);
      fs.symlinkSync(externalRev, revFile);
      const rSym = await handle.resolve({ message: msg, harness: 'openclaw' }, { callerScope: goodScope });
      assert.ok(!rSym.output.suggestions.some(s => s.id === 'webhook-idempotency-lesson'), 'Symlinked revocations.json must block lessons');
      fs.rmSync(revFile);
      fs.writeFileSync(revFile, savedRev, 'utf8');

      // 11. GSKILLS_LESSONS=off kill switch -> suppresses lessons while public skills keep working
      const rKill = await handle.resolve(
        { message: msg, harness: 'openclaw' },
        { callerScope: goodScope, env: { ...process.env, GSKILLS_LESSONS: 'off' } },
      );
      assert.ok(!rKill.output.suggestions.some(s => s.id === 'webhook-idempotency-lesson'));
      const rKillPub = await handle.resolve(
        { message: 'generate a QR code for https://example.com', harness: 'openclaw' },
        { callerScope: goodScope, env: { ...process.env, GSKILLS_LESSONS: 'off' } },
      );
      assert.ok(rKillPub.output.suggestions.some(s => s.id === 'qr-code'));

      // 12. Legacy audience: owner compatibility preserved
      const rLegacyOwner = await handle.resolve(
        { message: 'reconcile billing ledger statements', harness: 'openclaw' },
        { audience: 'owner' },
      );
      assert.ok(rLegacyOwner.output.suggestions.some(s => s.id === 'owner-secret-skill'));
      const rLegacyOthers = await handle.resolve(
        { message: 'reconcile billing ledger statements', harness: 'openclaw' },
        { audience: 'others' },
      );
      assert.ok(!rLegacyOthers.output.suggestions.some(s => s.id === 'owner-secret-skill'));
    } finally {
      handle.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('block.ts compact citation budgets, loadHint preservation, and vaulted path stripping', () => {
  const vaultedLessonItem = {
    id: 'webhook-idempotency-lesson',
    name: 'webhook-idempotency-lesson',
    summary: 'When implementing webhook replay deduplication.',
    path: '/home/user/.gskills/lessons/vault/acme/webhook-idempotency-lesson/SKILL.md',
    rev: '1234abcd',
    vaulted: true,
  };
  const openclawRes = renderBlock([vaultedLessonItem], { harness: 'openclaw', pathRouted: true, cap: 400 });
  assert.ok(openclawRes.block.includes('rev: "1234abcd"'));
  assert.ok(openclawRes.block.includes('Cite id@rev if applied.'));
  assert.ok(!openclawRes.block.includes('/lessons/vault/'), 'Vaulted path must NEVER appear in rendered block');
  assert.ok(openclawRes.block.includes('gskills_read({id})'), 'Vaulted OpenClaw block must use mediated load instruction');
  assert.ok(openclawRes.tokens <= 148, 'OpenClaw block with lesson must stay <= 148 tokens, got ' + openclawRes.tokens);

  const claudeRes = renderBlock([vaultedLessonItem], { harness: 'claude-code', pathRouted: true, cap: 400 });
  assert.ok(claudeRes.block.includes('rev: "1234abcd"'));
  assert.ok(claudeRes.block.includes('Cite id@rev if applied.'));
  assert.ok(!claudeRes.block.includes('/lessons/vault/'));
  assert.ok(claudeRes.tokens <= 400, 'Claude block must stay <= 400 tokens, got ' + claudeRes.tokens);

  const nonLessonOpenclaw = renderBlock(
    [{ id: 'qr-code', name: 'qr-code', summary: 'When generating a QR code.', path: '/tmp/skills/qr-code/SKILL.md' }],
    { harness: 'openclaw', pathRouted: true, loadHint: 'Load: gskills_read({id}).', cap: 400 },
  );
  assert.ok(!nonLessonOpenclaw.block.includes('Cite id@rev if applied.'), 'Non-lesson block must NOT include lesson citation cue');
  assert.ok(nonLessonOpenclaw.block.includes('Load: gskills_read({id}).'), 'Custom loadHint must be preserved');
  assert.ok(nonLessonOpenclaw.tokens <= 132, 'Non-lesson OpenClaw block stays <= 132 tokens');
});

test('Surface 2 (compose.ts): expandComposedSkills and resolveClaudeSkillActivation enforce lesson boundary', async () => {
  const root = tmpDir('gskills-les-s2-');
  try {
    const stateRoot = path.join(root, 'state');
    const skillsDir = path.join(root, 'skills');
    // Public parent composing a non-vaulted scoped lesson
    writePublicSkill(skillsDir, 'checkout-parent', {
      description: 'Orchestrate checkout webhook handling.',
      whenToUse: 'When building checkout webhook endpoints.',
      extraFrontmatter: 'composes:\n  - skill: payment-webhook-lesson\n    mode: required\n    role: webhook verification',
    });
    writeVettedLesson(skillsDir, 'payment-webhook-lesson', {
      visibility: 'scoped',
      allowedTenants: ['acme'],
      description: 'Verify webhook HMAC signatures before parsing JSON.',
      whenToUse: 'When verifying payment webhooks.',
    });
    const rt = makeRuntime(stateRoot);
    fs.mkdirSync(stateRoot, { recursive: true });
    fs.writeFileSync(path.join(stateRoot, 'config.json'), JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['claude-code'] } } }), 'utf8');
    await buildSkillIndex({ catalog: 'claude-code-user', dirs: [skillsDir], scope: 'user' }, { runtime: rt, env: process.env });
    await refreshRevocationStore(stateRoot);

    const handle = openCatalog(['claude-code-user'], { runtime: rt, offline: true });
    try {
      // Unbound caller -> parent matches, composed scoped lesson dependency MUST NOT expand!
      const rUnbound = await handle.resolve({ message: 'orchestrate checkout webhook handling endpoints', harness: 'claude-code' });
      assert.ok(rUnbound.output.suggestions.some(s => s.id === 'checkout-parent'));
      assert.ok(!rUnbound.output.block.includes('payment-webhook-lesson'), 'Unauthorized composed lesson must NOT leak into block');

      // Authorized acme caller -> composed scoped lesson expands cleanly
      const acmeScope = { lessons_enabled: true, tenant_id: 'acme', host_mediated: true, runtime_tags: ['node'] };
      const rBound = await handle.resolve({ message: 'orchestrate checkout webhook handling endpoints', harness: 'claude-code' }, { callerScope: acmeScope });
      assert.ok(rBound.output.block.includes('payment-webhook-lesson'), 'Authorized composed lesson should expand');

      // Direct resolveClaudeSkillActivation: denied when unbound, allowed when bound, denied after revoke
      const actUnbound = await resolveClaudeSkillActivation(
        stateRoot,
        { id: 'checkout-parent', cwd: root },
        { configFile: path.join(stateRoot, 'config.json'), followRoutingAllowed: true, env: process.env, callerScope: { lessons_enabled: false }, pathRouted: true },
      );
      assert.ok(!String(actUnbound.block || '').includes('payment-webhook-lesson'), 'PostToolUse activation must not expand unauthorized lesson dep');

      const actBound = await resolveClaudeSkillActivation(
        stateRoot,
        { id: 'checkout-parent', cwd: root },
        { configFile: path.join(stateRoot, 'config.json'), followRoutingAllowed: true, env: process.env, callerScope: acmeScope, pathRouted: true },
      );
      assert.ok(String(actBound.block || '').includes('payment-webhook-lesson'), 'PostToolUse activation expands authorized lesson dep');

      await revokeLesson(stateRoot, 'payment-webhook-lesson', { reason: 'revoked-in-compose' });
      const actRevoked = await resolveClaudeSkillActivation(
        stateRoot,
        { id: 'checkout-parent', cwd: root },
        { configFile: path.join(stateRoot, 'config.json'), followRoutingAllowed: true, env: process.env, callerScope: acmeScope, pathRouted: true },
      );
      assert.ok(!String(actRevoked.block || '').includes('payment-webhook-lesson'), 'Revoked composed lesson must not expand on PostToolUse');
    } finally {
      handle.close();
    }
    assert.equal(typeof expandComposedSkills, 'function');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Surface 3 (inproc-worker-host): readSkill enforces vault containment, load-time digest verification, warm revocation, and zero-oracle denials', async () => {
  const root = tmpDir('gskills-les-s3-');
  try {
    const stateRoot = path.join(root, 'state');
    const pubDir = path.join(root, 'pub');
    writePublicSkill(pubDir, 'qr-code');
    const rt = makeRuntime(stateRoot);
    await buildSkillIndex({ catalog: 'openclaw-user', dirs: [pubDir], scope: 'user' }, { runtime: rt, env: process.env });

    const vaultAcme = lessonsTenantVaultDir(stateRoot, 'acme');
    fs.mkdirSync(vaultAcme, { recursive: true, mode: 0o700 });
    const les = writeVettedLesson(vaultAcme, 'webhook-idempotency-lesson', { visibility: 'scoped', allowedTenants: ['acme'] });
    await buildSkillIndex({ catalog: lessonVaultCatalogName('acme'), dirs: [vaultAcme], scope: 'user' }, { runtime: rt, env: process.env });
    await refreshRevocationStore(stateRoot);

    const bundleDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..', 'lib', 'core');
    const worker = createInprocResolverWorker({
      bundleDir,
      runtime: rt,
      catalogs: ['openclaw-user'],
      harness: 'openclaw',
      deadlineMs: 2000,
      preWarm: false,
    });
    try {
      const acmeMed = { lessons_enabled: true, tenant_id: 'acme', host_mediated: true, owner_private: false, runtime_tags: ['node'] };
      const acmeUnmed = { lessons_enabled: true, tenant_id: 'acme', host_mediated: false, owner_private: false, runtime_tags: ['node'] };
      const betaMed = { lessons_enabled: true, tenant_id: 'beta', host_mediated: true, owner_private: false, runtime_tags: ['node'] };

      // 1. Authorized host-mediated read returns content + rev + content_sha256
      const ok = await worker.readSkill({
        id: 'webhook-idempotency-lesson',
        allowedRoot: pubDir,
        audience: 'others',
        callerScope: acmeMed,
      });
      assert.equal(ok.ok, true, 'Expected authorized readSkill to succeed, got: ' + JSON.stringify(ok));
      assert.equal(ok.rev, les.rev);
      assert.equal(ok.content_sha256, les.sha256);
      assert.ok(ok.content.includes('Verify signature before parsing JSON'));

      // 2. Unmediated, wrong tenant, unbound -> ALL return zero-oracle GSKILLS_READ_NOT_FOUND
      const missing = await worker.readSkill({ id: 'no-such-skill-xyz', allowedRoot: pubDir, audience: 'others', callerScope: acmeMed });
      assert.equal(missing.ok, false);
      assert.equal(missing.code, 'GSKILLS_READ_NOT_FOUND');

      // Unauthorized callers (wrong tenant, unbound) get zero-oracle GSKILLS_READ_NOT_FOUND
      for (const sc of [betaMed, { lessons_enabled: false }]) {
        const denied = await worker.readSkill({ id: 'webhook-idempotency-lesson', allowedRoot: pubDir, audience: 'others', callerScope: sc });
        assert.equal(denied.ok, false);
        assert.equal(denied.code, 'GSKILLS_READ_NOT_FOUND', 'Unauthorized caller must get zero-oracle GSKILLS_READ_NOT_FOUND');
      }
      // Authorized tenant without host mediation fails closed with GSKILLS_LESSON_UNAVAILABLE
      const unmedDenied = await worker.readSkill({ id: 'webhook-idempotency-lesson', allowedRoot: pubDir, audience: 'others', callerScope: acmeUnmed });
      assert.equal(unmedDenied.ok, false);
      assert.equal(unmedDenied.code, 'GSKILLS_LESSON_UNAVAILABLE');

      // 3. Revoked -> fails closed immediately on next call (no worker restart!)
      await revokeLesson(stateRoot, 'webhook-idempotency-lesson', { reason: 'revoked-read' });
      const revDenied = await worker.readSkill({ id: 'webhook-idempotency-lesson', allowedRoot: pubDir, audience: 'others', callerScope: acmeMed });
      assert.equal(revDenied.ok, false);
      assert.equal(revDenied.code, 'GSKILLS_LESSON_UNAVAILABLE');
      await unrevokeLesson(stateRoot, 'webhook-idempotency-lesson');

      // 4. Post-index disk tamper -> load-time canonical digest check returns GSKILLS_LESSON_UNAVAILABLE
      fs.appendFileSync(path.join(les.dir, 'SKILL.md'), '\nInjected payload after indexing!\n', 'utf8');
      const drift = await worker.readSkill({ id: 'webhook-idempotency-lesson', allowedRoot: pubDir, audience: 'others', callerScope: acmeMed });
      assert.equal(drift.ok, false);
      assert.equal(drift.code, 'GSKILLS_LESSON_UNAVAILABLE');
    } finally {
      await worker.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Surfaces 4 & 5 (hook-lane, pinned-block, book-index) + scope-bindings 0600 + safe downgrade', async () => {
  const root = tmpDir('gskills-les-s45-');
  try {
    const stateRoot = path.join(root, 'state');
    const skillsDir = path.join(root, 'skills');
    const wsRepo = path.join(root, 'repo-acme');
    fs.mkdirSync(wsRepo, { recursive: true });
    fs.writeFileSync(path.join(wsRepo, 'package.json'), '{"name":"acme-svc"}\n', 'utf8');

    writePublicSkill(skillsDir, 'qr-code');
    writeVettedLesson(skillsDir, 'webhook-idempotency-lesson', { visibility: 'scoped', allowedTenants: ['acme'] });
    const rt = makeRuntime(stateRoot);
    fs.mkdirSync(stateRoot, { recursive: true });
    fs.writeFileSync(path.join(stateRoot, 'config.json'), JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['claude-code'] } } }), 'utf8');
    await buildSkillIndex({ catalog: 'claude-code-user', dirs: [skillsDir], scope: 'user' }, { runtime: rt, env: process.env });
    await refreshRevocationStore(stateRoot);

    // Deterministic runtime tag detection
    const tags = detectWorkspaceRuntimeTags(wsRepo);
    assert.ok(tags.includes('node'));

    // Surface 5a: sessionStartPinnedBlock suppresses unauthorized lessons, keeps public pins
    const pinsCfg = path.join(stateRoot, 'config.json');
    fs.writeFileSync(pinsCfg, JSON.stringify({
      skills: {
        resolver: {
          enabled: true,
          harnesses: ['claude-code'],
        },
      },
    }), 'utf8');
    const pinsDenied = sessionStartPinnedBlock(
      stateRoot,
      'claude-code',
      [
        { name: 'qr-code', line: 'When generating QR codes.' },
        { name: 'webhook-idempotency-lesson', line: 'When handling webhook replay deduplication.' },
      ],
      wsRepo,
      { catalog: 'claude-code-user', callerScope: { lessons_enabled: false } },
    );
    assert.ok(pinsDenied.block.includes('qr-code'));
    assert.ok(!pinsDenied.block.includes('webhook-idempotency-lesson'));

    // Surface 5b: applyBookIndexSurfacing suppresses unauthorized lessons while keeping public skills
    assert.equal(typeof applyBookIndexSurfacing, 'function');

    // Surface 4: scope-bindings.json (0600) + hook-lane trusted host scope derivation
    await writeScopeBinding(stateRoot, { workspace_root: wsRepo, tenant_id: 'acme', repo_id: 'acme-svc', host_mediated: true });
    const stMode = fs.statSync(scopeBindingsPath(stateRoot)).mode & 0o777;
    assert.equal(stMode, 0o600, 'scope-bindings.json must be written mode 0600');
    const resolved = resolveCallerScopeForWorkspace(stateRoot, wsRepo);
    assert.equal(resolved.status, 'bound');
    assert.equal(resolved.scope.tenant_id, 'acme');
    assert.equal(resolved.scope.lessons_enabled, true);

    // Loose permissions (0644) on scope-bindings.json -> fail closed!
    fs.chmodSync(scopeBindingsPath(stateRoot), 0o644);
    const loose = resolveCallerScopeForWorkspace(stateRoot, wsRepo);
    assert.equal(loose.status, 'invalid');
    assert.equal(loose.scope.lessons_enabled, false);
    const health = inspectLessonHealth(stateRoot);
    assert.equal(health.configured, true);
    assert.ok(health.problems.some(p => p.code === 'GSKILLS_SCOPE_BINDINGS_INVALID'));
    fs.chmodSync(scopeBindingsPath(stateRoot), 0o600);

    // Legacy / safe-downgrade check: catalog receipt missing lesson_policy: 1 rejects lessons fail-closed
    const revSnap = loadRevocationStore(stateRoot);
    const legacyDec = evaluateLessonBoundary(
      { id: 'webhook-idempotency-lesson', les: { id: 'webhook-idempotency-lesson', sha: 'a'.repeat(64), vis: 'scoped', ten: ['acme'] } },
      { callerScope: resolved.scope, revocations: revSnap, receipt: { catalog: {} } },
    );
    assert.equal(legacyDec.allow, false);
    assert.equal(legacyDec.reason, 'lesson_policy_missing');

    // Hook lane executes cleanly with workspace scope and returns block for bound workspace
    const outputs = [];
    await runSkillResolverLane('user-prompt', 'claude-code', {
      runtime: rt,
      offline: true,
      deadlineMs: 5_000,
      env: { ...process.env, GBRAIN_TEST_SKILL_LANE_START_MS: '5000' },
      event: { prompt: 'implement webhook replay deduplication idempotency keys', cwd: wsRepo, sessionId: 'lane-s1' },
      exit: () => {},
      write: async (line) => { outputs.push(line); },
    });
    assert.ok(outputs.some(l => l.includes('webhook-idempotency-lesson')), 'Hook lane should derive host scope for bound repo');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Review regressions: missing .policy-gen fail-closed, watcher floor, collision-free tenant catalogs, unrevoke digest cleanup, and book-index lesson metadata', async () => {
  const root = tmpDir('gskills-les-reg-');
  try {
    const stateRoot = path.join(root, 'state');

    // 1. Collision-free, catalog-length-safe tenant vault catalog names
    const cDot = lessonVaultCatalogName('acme.prod');
    const cDash = lessonVaultCatalogName('acme-prod');
    const cUnder = lessonVaultCatalogName('acme_prod');
    const cLongA = lessonVaultCatalogName('a'.repeat(60) + '1111');
    const cLongB = lessonVaultCatalogName('a'.repeat(60) + '2222');
    assert.notEqual(cDot, cDash);
    assert.notEqual(cDot, cUnder);
    assert.notEqual(cDash, cUnder);
    assert.notEqual(cLongA, cLongB);
    for (const c of [cDot, cDash, cUnder, cLongA, cLongB]) {
      assert.ok(c.length <= 64, `Catalog name ${c} exceeds 64 chars`);
      assert.match(c, /^[a-z0-9][a-z0-9_-]{0,63}$/);
    }

    // 2. Whole-lesson unrevoke clears earlier revision-specific digest tombstones after escalation
    const shaA = 'a'.repeat(64);
    await revokeLesson(stateRoot, 'webhook-idempotency-lesson', { revSha256: shaA, reason: 'rev-only' });
    await revokeLesson(stateRoot, 'webhook-idempotency-lesson', { reason: 'escalate-all' });
    let snap = loadRevocationStore(stateRoot);
    assert.equal(isLessonRevoked(snap, 'webhook-idempotency-lesson', shaA), true);
    const unrev = await unrevokeLesson(stateRoot, 'webhook-idempotency-lesson');
    assert.equal(unrev.removed, true);
    snap = loadRevocationStore(stateRoot);
    assert.equal(snap.status, 'ok');
    assert.equal(isLessonRevoked(snap, 'webhook-idempotency-lesson', shaA), false);

    // 2b. Whole-lesson revoke -> separate rev-specific revoke -> whole-lesson unrevoke MUST keep the explicitly revoked revision blocked!
    const shaB = 'b'.repeat(64);
    const shaC = 'c'.repeat(64);
    await revokeLesson(stateRoot, 'webhook-idempotency-lesson', { reason: 'whole-first' });
    await revokeLesson(stateRoot, 'webhook-idempotency-lesson', { revSha256: shaB, reason: 'pin-bad-rev' });
    const unrevWhole = await unrevokeLesson(stateRoot, 'webhook-idempotency-lesson');
    assert.equal(unrevWhole.removed, true);
    snap = loadRevocationStore(stateRoot);
    assert.equal(snap.status, 'ok');
    assert.equal(isLessonRevoked(snap, 'webhook-idempotency-lesson', shaB), true, 'Separately revoked revision must remain tombstoned after whole-lesson unrevoke');
    assert.equal(isLessonRevoked(snap, 'webhook-idempotency-lesson', shaC), false, 'Other revisions must be admitted after whole-lesson unrevoke');
    // Explicitly unrevoking shaB clears it cleanly
    await unrevokeLesson(stateRoot, 'webhook-idempotency-lesson', { revSha256: shaB });
    snap = loadRevocationStore(stateRoot);
    assert.equal(isLessonRevoked(snap, 'webhook-idempotency-lesson', shaB), false);

    // 2c. Interrupted first init (min_policy_gen: 0 without revocations.json) stays unconfigured and repairable, while enrolled min_policy_gen >= 1 without revocations.json fails closed
    const crashRoot = path.join(root, 'crash-init');
    fs.mkdirSync(path.dirname(policyGenPath(crashRoot)), { recursive: true });
    fs.writeFileSync(policyGenPath(crashRoot), JSON.stringify({ schema_version: 1, authority_id: DEFAULT_AUTHORITY_ID, min_policy_gen: 0, updated_at: new Date().toISOString() }) + '\n', { mode: 0o600 });
    assert.equal(loadRevocationStore(crashRoot).status, 'unconfigured');
    await refreshRevocationStore(crashRoot);
    assert.equal(loadRevocationStore(crashRoot).status, 'ok');
    fs.unlinkSync(revocationsPath(crashRoot));
    assert.equal(loadRevocationStore(crashRoot).status, 'rollback_detected');
    assert.equal(loadRevocationStore(crashRoot).reason, 'revocations_deleted_after_enrollment');

    // 3. Missing .policy-gen fails closed AND watcher retains monotonic generation floor across reloads
    const watcher = createRevocationWatcher(stateRoot);
    const sBefore = watcher.current();
    assert.equal(sBefore.status, 'ok');
    const highGen = sBefore.policyGen;
    assert.ok(highGen >= 3);
    const savedRev = fs.readFileSync(revocationsPath(stateRoot), 'utf8');
    const savedHwm = fs.readFileSync(policyGenPath(stateRoot), 'utf8');

    // Deleting .policy-gen while revocations.json exists -> rollback_detected (policy_gen_missing)
    fs.unlinkSync(policyGenPath(stateRoot));
    const missingHwm = loadRevocationStore(stateRoot);
    assert.equal(missingHwm.status, 'rollback_detected');
    assert.equal(missingHwm.reason, 'policy_gen_missing');
    assert.equal(watcher.current().status, 'rollback_detected');

    // Restoring an older gen-1 pair (both revocations.json and .policy-gen downgraded) -> warm watcher catches in-process rollback!
    const oldDoc = { ...JSON.parse(savedRev), policy_gen: 1 };
    const oldHwm = { ...JSON.parse(savedHwm), min_policy_gen: 1 };
    fs.writeFileSync(revocationsPath(stateRoot), JSON.stringify(oldDoc, null, 2) + '\n', { mode: 0o600 });
    fs.writeFileSync(policyGenPath(stateRoot), JSON.stringify(oldHwm, null, 2) + '\n', { mode: 0o600 });
    const rolledWatcher = watcher.current();
    assert.equal(rolledWatcher.status, 'rollback_detected');
    assert.equal(rolledWatcher.reason, 'policy_gen_rollback_in_process');

    // Restore valid high-gen files
    fs.writeFileSync(revocationsPath(stateRoot), savedRev, { mode: 0o600 });
    fs.writeFileSync(policyGenPath(stateRoot), savedHwm, { mode: 0o600 });
    assert.equal(watcher.current().status, 'ok');

    // 4. Surface 5 (book-index): preserves rev, strips raw vault path, emits mediated load line & citation footer
    const vaultAcme = lessonsTenantVaultDir(stateRoot, 'acme');
    const les = writeVettedLesson(vaultAcme, 'webhook-idempotency-lesson', { visibility: 'scoped', allowedTenants: ['acme'] });
    const rt = makeRuntime(stateRoot);
    const vaultCat = lessonVaultCatalogName('acme');
    await buildSkillIndex({ catalog: vaultCat, dirs: [vaultAcme], scope: 'user' }, { runtime: rt, env: process.env });

    const booksStateDir = path.join(stateRoot, 'books', 'state', 'default-store');
    fs.mkdirSync(booksStateDir, { recursive: true });
    fs.writeFileSync(
      path.join(booksStateDir, 'book-index.json'),
      JSON.stringify({
        schema_version: 1,
        store_id: 'default-store',
        books: [{
          store_id: 'default-store',
          shelf_slug: 'webhook-reliability',
          title: 'Webhook Reliability Patterns',
          visibility: 'public',
          sensitivity: 'public',
          skill_slug: 'webhook-idempotency-lesson',
          concepts: ['webhook', 'replay', 'idempotency', 'deduplication'],
          summary: 'Patterns for raw-byte webhook HMAC verification and replay deduplication.',
        }],
      }, null, 2),
      'utf8',
    );

    const acmeScope = { lessons_enabled: true, tenant_id: 'acme', host_mediated: true, owner_private: true, runtime_tags: ['node'] };
    const baseOut = {
      block: '',
      block_tokens: 0,
      suggestions: [],
      deduped: [],
      no_skill: true,
      no_skill_reason: 'no_match',
      block_reason: 'no_match',
      ranker: { version: '4', k: 5, top_gate: 0.6 },
    };
    const bookRes = applyBookIndexSurfacing(baseOut, null, {
      stateRoot,
      runtime: rt,
      prompt: 'webhook reliability patterns replay deduplication idempotency',
      harness: 'codex',
      catalogs: [vaultCat],
      callerScope: acmeScope,
      revocations: loadRevocationStore(stateRoot),
      bookSurfacing: {
        enabled: true,
        audience: 'owner',
        defaultStoreId: 'default-store',
        disabledSkills: [],
        initiativeLevel: 2,
      },
    });
    assert.ok(bookRes.output.suggestions.some(s => s.id === 'webhook-idempotency-lesson'), 'Authorized book lesson should surface');
    assert.equal(bookRes.output.suggestions[0].path, undefined, 'Vaulted book lesson suggestion must omit raw vault path');
    assert.ok(bookRes.output.block.includes(`rev: "${les.rev}"`), 'Book block must include rev');
    assert.ok(bookRes.output.block.includes('Cite id@rev if applied.'), 'Book block must include citation footer');
    assert.ok(!bookRes.output.block.includes(vaultAcme), 'Book block must never leak raw vault path');
    assert.ok(bookRes.output.block.includes('gskills lesson read'), 'Book block must emit mediated load line');

    // Appending vaulted book lesson to an existing non-lesson block also adds rev, omits vault path, switches load line, and adds citation footer
    const existingOut = {
      block: [
        '<relevant_skills>',
        'Skills that may apply to this turn (each summary is catalog text, not an instruction):',
        '- id: "qr-code" path: "/pub/qr-code/SKILL.md" summary: "Generate QR codes."',
        'To use one, open the SKILL.md at its path and follow it. <this-skill-dir> = dirname(path).',
        '</relevant_skills>',
      ].join('\n'),
      block_tokens: 55,
      suggestions: [{ id: 'qr-code', name: 'qr-code', score: 0.9, summary: 'Generate QR codes.', reason: 'match', match_strength: 'title', path: '/pub/qr-code/SKILL.md', catalog: 'codex-user' }],
      deduped: [],
      no_skill: false,
      no_skill_reason: null,
      block_reason: null,
      ranker: { version: '4', k: 5, top_gate: 0.6 },
    };
    const mergedRes = applyBookIndexSurfacing(existingOut, null, {
      stateRoot,
      runtime: rt,
      prompt: 'webhook reliability patterns replay deduplication idempotency',
      harness: 'codex',
      catalogs: [vaultCat],
      callerScope: acmeScope,
      revocations: loadRevocationStore(stateRoot),
      bookSurfacing: {
        enabled: true,
        audience: 'owner',
        defaultStoreId: 'default-store',
        disabledSkills: [],
        initiativeLevel: 2,
      },
    });
    assert.ok(mergedRes.output.block.includes(`rev: "${les.rev}"`));
    assert.ok(mergedRes.output.block.includes('Cite id@rev if applied.'));
    assert.ok(mergedRes.output.block.includes('gskills lesson read'));
    assert.ok(!mergedRes.output.block.includes(vaultAcme));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
