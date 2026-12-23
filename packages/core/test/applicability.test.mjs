import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  ACTIVE_TASK_MAX_TURNS,
  ACTIVE_TASK_TTL_MS,
  APPLICABILITY_SIDECAR_FILE,
  BLOCK_TOKEN_CAP,
  OPENCLAW_CANONICAL_PATH_ROOT,
  RESOLVER_FEATURES,
  actorDigest,
  buildSkillIndex,
  classifyStandaloneAbstention,
  classifyTaskLifecycleIntent,
  compilePhraseMatcher,
  confirmSessionTaskRead,
  createInprocResolverWorker,
  evaluateCatalogDomainAndCommerceVeto,
  evaluateSkillApplicability,
  extractTopicHashes,
  extractTurnConstraints,
  formatFailureModeReason,
  getSessionActiveTask,
  hasCatalogCommerceIntent,
  hasNonActionFraming,
  isAnaphoricContinuationAttempt,
  isContextualAnaphoricFollowUp,
  isStatusFollowUpQuestion,
  isTransientInterruption,
  normalizePathForOpenclawBudget,
  openCatalog,
  parseApplicability,
  pickApplicabilityEnv,
  renderActiveTaskContextBlock,
  renderBlock,
  renderBlockGroups,
  renderMandatoryChecksBlock,
  resolveSkills,
  sessionKey,
  setSessionActiveTaskStatus,
  stripContrastiveNonActionClauses,
  stripInlineWorkspacePaths,
  validateWildcardPhrase,
  wantsSkipChecks,
} from '../dist/resolver/index.js';
import { runSkillResolverLane } from '../dist/resolver/hook-lane.js';
import { __setPickerTransportForTests } from '@gskills/core/testing';
import { recordHermesActivation, recordMandatoryCheckSkillActivation, recordPathSkillActivation } from '../dist/hooks.js';
import { observable } from '../dist/dormancy.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRuntime(home, extra = {}) {
  return {
    hostVersion: '1.2.0',
    rebuildCommandPrefix: ['gskills'],
    paths: { stateRoot: home, configFile: path.join(home, 'config.json') },
    ...extra,
  };
}

function writeSkill(root, slug, content) {
  const dir = path.join(root, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content.trimStart() + '\n', 'utf8');
  return path.join(dir, 'SKILL.md');
}

function buildSyntheticContinuityCatalog(skillsDir) {
  writeSkill(
    skillsDir,
    'doc-reader-flow',
    `---
name: doc-reader-flow
description: Capture and read licensed digital documents on reader-portal.example.test via aside browser automation.
triggers:
  - reader-portal.example.test
  - read licensed document on reader-portal
  - synthetic doc reader portal
guardrails:
  - Respect host pacing limits between page turns
  - Never auto-resume after explicit user pause or cancel
---
# Synthetic Document Reader Flow
Reads licensed digital documents on reader-portal.example.test.
`,
  );
  writeSkill(
    skillsDir,
    'library-catalog-sync',
    `---
name: library-catalog-sync
description: Sync synthetic library catalog metadata and reading list records into the local index.
triggers:
  - sync my synthetic library catalog
  - sync library catalog metadata
guardrails:
  - Update catalog metadata only without opening reader tabs
---
# Synthetic Library Catalog Sync
Synchronizes synthetic library metadata records.
`,
  );
  writeSkill(
    skillsDir,
    'owner-private-ops',
    `---
name: owner-private-ops
description: Owner-only private deployment ledger workflow on ops-portal.example.test.
audience: owner
triggers:
  - ops-portal.example.test
  - private deployment ledger
guardrails:
  - Owner session required for deployment ledger review
---
# Owner Private Ops
Private owner workflow.
`,
  );
  writeSkill(
    skillsDir,
    'mech-linkage-safety',
    `---
name: mech-linkage-safety
description: Mechanical folding chair linkage, hinge latch stop, and pinch clearance safety verification.
triggers:
  - folding chair
  - hinge linkage pinch clearance
  - latch stop failure check
failure_modes:
  - id: pinch-collapse
    signals:
      - hinge linkage
      - pinch clearance
      - latch stop
      - folding chair design
    invariant: Verify latch stop and finger pinch clearance before finalizing
anti_triggers:
  - "buy a *"
  - "buying *"
  - "best * under $"
  - "compare prices"
check_profile:
  class: mandatory_check
  label: Mech safety
  gate_ids:
    - safety.pinch_clearance
    - safety.latch_stop
---
# Mechanical Linkage Safety
Verifies pinch clearances and positive latch stops on folding mechanisms.
`,
  );
  writeSkill(
    skillsDir,
    'mech-statics-check',
    `---
name: mech-statics-check
description: Mechanical statics, tipping stability, and center of gravity margin verification.
triggers:
  - tipping stability margin
  - center of gravity statics
failure_modes:
  - id: tipping-margin
    signals:
      - tipping stability
      - center of gravity
      - static equilibrium
      - folding chair design
    invariant: Check tipping stability margin under off-center load
anti_triggers:
  - "buy a *"
  - "buying *"
check_profile:
  class: mandatory_check
  label: Statics check
  gate_ids:
    - statics.equilibrium
    - stability.tipping
---
# Mechanical Statics Check
Checks static equilibrium and tipping stability.
`,
  );
  // Competing benign skills to ensure realistic corpus IDF on generic terms like "aside" / "fetch" / "skill"
  for (let i = 1; i <= 12; i++) {
    writeSkill(
      skillsDir,
      `misc-utility-${i}`,
      `---
name: misc-utility-${i}
description: General workspace utility number ${i} for routine file inspection and aside host diagnostics.
triggers:
  - run utility check ${i}
---
# Misc Utility ${i}
General utility helper mentioning aside, host-alpha, fetch, download, skill, and status in passing.
`,
    );
  }
}

test('applicability grammar, wildcard validation, workspace path stripping, and negation-safe skip checks', () => {
  assert.ok(RESOLVER_FEATURES.includes('applicability_layer'));
  assert.equal(validateWildcardPhrase('buy a *', 64), null);
  assert.equal(validateWildcardPhrase('best * under $', 64), null);
  assert.notEqual(validateWildcardPhrase('* *', 64), null, 'must require at least one literal token');
  assert.notEqual(validateWildcardPhrase('buy*', 64), null, 'attached wildcard forbidden');

  // Block-only YAML + unquoted leading * rejection
  const flowBad = parseApplicability({ failure_modes: [{ id: 'a', signals: ['x y', 'z w'], invariant: 'inv' }] }, 'failure_modes: [{id: a}]');
  assert.ok(flowBad.problems.some((p) => p.includes('block YAML')));
  const starBad = parseApplicability({ anti_triggers: ['* chair'] }, 'anti_triggers:\n  - * chair');
  assert.ok(starBad.problems.some((p) => p.includes('quoted')));

  // Workspace paths stripped cleanly so filenames never trigger anti_triggers
  const stripped = stripInlineWorkspacePaths('Check ~/work/buy-a-chair/hinge.py and ./src/best-under/spec.ts for pinch clearance');
  assert.equal(stripped.includes('buy-a-chair'), false);
  assert.equal(stripped.includes('pinch clearance'), true);

  // Negation-safe wantsSkipChecks
  assert.equal(wantsSkipChecks('please skip checks for this draft'), true);
  assert.equal(wantsSkipChecks('run without safety checks'), true);
  assert.equal(wantsSkipChecks("don't skip checks on this hinge"), false);
  assert.equal(wantsSkipChecks('do not bypass mandatory checks'), false);
  assert.equal(wantsSkipChecks('never ship without safety checks'), false);

  // formatFailureModeReason preserves explicit/deprecated prefixes and trims invariant before [matched: ...]
  const reason = formatFailureModeReason(
    { id: 'pinch-collapse', invariant: 'Verify positive latch stop and finger pinch clearance across full range of motion', matched: ['hinge linkage', 'pinch clearance'], strong: true, rescueEligible: true, score: 3 },
    'named in the turn; triggers: hinge',
    { maxChars: 110 },
  );
  assert.ok(reason.startsWith('named in the turn; pinch-collapse: '));
  assert.ok(reason.endsWith('[matched: "hinge linkage", "pinch clearance"]'));
  assert.ok(reason.length <= 115);
});

test('3-layer bundled-only trust boundary, O_NOFOLLOW sidecar verification, tamper fail-closed, and pre-Slice-1 upgrade staleness', async () => {
  const root = tmpDir('gskills-app-trust-');
  const skillsDir = path.join(root, 'skills');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  buildSyntheticContinuityCatalog(skillsDir);

  try {
    // 1. Untrusted dir build (NO bundledSkillsTrust) MUST strip check_profile hard
    const untrustedRt = makeRuntime(path.join(home, 'untrusted'));
    await buildSkillIndex({ catalog: 'untrusted-cat', dirs: [skillsDir] }, { runtime: untrustedRt });
    const untrustedSidecar = JSON.parse(
      fs.readFileSync(path.join(untrustedRt.paths.stateRoot, 'skill-index', 'untrusted-cat', APPLICABILITY_SIDECAR_FILE), 'utf8'),
    );
    assert.equal(untrustedSidecar.skills['mech-linkage-safety']?.check_profile, undefined, 'untrusted dir must strip check_profile');
    assert.equal(untrustedSidecar.skills['mech-linkage-safety']?.trusted_bundled, undefined);

    // 2. Project scope build MUST strip check_profile even when bundledSkillsTrust names the dir
    const projectRt = makeRuntime(path.join(home, 'project'), { bundledSkillsTrust: { roots: [skillsDir] } });
    await buildSkillIndex({ catalog: 'project-cat', dirs: [skillsDir], scope: 'project' }, { runtime: projectRt });
    const projectSidecar = JSON.parse(
      fs.readFileSync(path.join(projectRt.paths.stateRoot, 'skill-index', 'project-cat', APPLICABILITY_SIDECAR_FILE), 'utf8'),
    );
    assert.equal(projectSidecar.skills['mech-linkage-safety']?.check_profile, undefined, 'project scope must strip check_profile');

    // 3. Layer 3 render-time boundary refuses untrusted, namesOnly, and project-scope items
    const deniedRender = renderMandatoryChecksBlock(
      [
        { id: 'spoof-1', label: 'Spoof', trusted_bundled: false },
        { id: 'spoof-2', label: 'NamesOnly', trusted_bundled: true, namesOnly: true },
        { id: 'spoof-3', label: 'Project', trusted_bundled: true, scope: 'project' },
      ],
      { harness: 'openclaw', cap: 400 },
    );
    assert.equal(deniedRender.block, '');
    assert.deepEqual(deniedRender.keptIds, []);

    // 4. Trusted bundled build admits check_profile and binds SHA-256 in receipt.json
    const trustedHome = path.join(home, 'trusted');
    const trustedRt = makeRuntime(trustedHome, { bundledSkillsTrust: { roots: [skillsDir] } });
    await buildSkillIndex({ catalog: 'trusted-cat', dirs: [skillsDir] }, { runtime: trustedRt });
    const catDir = path.join(trustedHome, 'skill-index', 'trusted-cat');
    const sidecarPath = path.join(catDir, APPLICABILITY_SIDECAR_FILE);
    const sidecarDoc = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
    assert.equal(sidecarDoc.skills['mech-linkage-safety']?.trusted_bundled, true);
    assert.equal(sidecarDoc.skills['mech-linkage-safety']?.check_profile?.class, 'mandatory_check');

    // 5. Same-size tamper of skills-applicability.json fails closed
    const origBytes = fs.readFileSync(sidecarPath);
    const tampered = Buffer.from(origBytes);
    const idx = tampered.indexOf('Mech safety');
    assert.ok(idx > 0);
    tampered.write('Xech safety', idx, 'utf8');
    fs.writeFileSync(sidecarPath, tampered);
    await assert.rejects(
      () => resolveSkills({ message: 'design a folding chair hinge linkage with pinch clearance' }, { runtime: trustedRt, catalogs: ['trusted-cat'], offline: true }),
      (e) => e?.code === 'skill_index_incompatible',
      'tampered sidecar must fail closed',
    );

    // 6. Symlinked skills-applicability.json fails closed (O_NOFOLLOW)
    const decoy = path.join(root, 'decoy.json');
    fs.writeFileSync(decoy, origBytes);
    fs.unlinkSync(sidecarPath);
    fs.symlinkSync(decoy, sidecarPath);
    await assert.rejects(
      () => resolveSkills({ message: 'design a folding chair hinge linkage with pinch clearance' }, { runtime: trustedRt, catalogs: ['trusted-cat'], offline: true }),
      (e) => e?.code === 'skill_index_incompatible',
      'symlinked sidecar must be rejected via O_NOFOLLOW',
    );

    // 7. Restore original and test pre-Slice-1 catalog (no catalog.applicability in receipt) degrades gracefully & marks stale
    fs.unlinkSync(sidecarPath);
    const recPath = path.join(catDir, 'receipt.json');
    const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
    delete rec.catalog.applicability;
    fs.writeFileSync(recPath, JSON.stringify(rec, null, 2) + '\n');
    const legacyRes = await resolveSkills(
      { message: 'reader-portal.example.test on aside' },
      { runtime: trustedRt, catalogs: ['trusted-cat'], offline: true },
    );
    assert.equal(legacyRes.output.suggestions[0]?.id, 'doc-reader-flow');
    assert.equal(legacyRes.output.meta.index_stale, true, 'pre-Slice-1 catalog missing applicability sidecar marks index_stale');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Check A shopping veto (Case 7), mixed-intent rescue, OpenClaw 142/76-tok envelope, skip-checks, opt-in hint, and Tier 2 telemetry', async () => {
  const root = tmpDir('gskills-app-checks-');
  const skillsDir = path.join(root, 'skills');
  const defaultOnlyDir = path.join(root, 'default-skills');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  buildSyntheticContinuityCatalog(skillsDir);
  writeSkill(
    defaultOnlyDir,
    'note-helper',
    `---
name: note-helper
description: Organize markdown meeting notes.
triggers:
  - organize meeting notes
---
# Note Helper
`,
  );

  const optInDesc = {
    schema_version: 1,
    sets: [
      {
        set: 'hardware',
        description: 'Mechanical & hardware safety design checks',
        representative_skill: 'mech-linkage-safety',
        failure_modes: [
          { id: 'pinch-collapse', signals: ['hinge linkage', 'pinch clearance', 'latch stop', 'cantilever load'], invariant: 'Verify latch stop and pinch clearance' },
        ],
        anti_triggers: ['buy a *', 'buying *', 'best * under $'],
      },
    ],
  };

  try {
    const rt = makeRuntime(home, { bundledSkillsTrust: { roots: [skillsDir] }, optInSetsDescriptor: optInDesc });
    await buildSkillIndex({ catalog: 'openclaw-main', dirs: [skillsDir] }, { runtime: rt });

    // Case 7: Shopping negative ("buy a folding chair") -> domain_abstained, NEVER leads with mechanics
    const shop = await resolveSkills(
      { message: 'buy a folding chair', harness: 'openclaw', session_id: 'shop-1' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, pathRouted: true },
    );
    assert.deepEqual(shop.output.suggestions, [], 'shopping query must never surface mechanics skills');
    assert.equal(shop.output.block_reason, 'domain_abstained');
    assert.equal(shop.output.no_skill_reason, 'domain_abstained');
    assert.ok(shop.output.vetoes?.some((v) => v.id === 'mech-linkage-safety' && v.reason === 'anti_trigger'));

    // Mixed intent (unconfirmed Turn 1): preserved in advisory <relevant_skills> (NEVER imperative <mandatory_checks> before read confirmation)
    const mixedUnconfirmed = await resolveSkills(
      { message: 'design a folding chair hinge linkage to build under $50 with latch stop, pinch clearance, and tipping stability', harness: 'openclaw', session_id: 'mixed-1' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, pathRouted: true },
    );
    assert.ok(mixedUnconfirmed.output.suggestions.some((s) => s.id === 'mech-linkage-safety'));
    assert.ok(mixedUnconfirmed.output.suggestions.some((s) => s.id === 'mech-statics-check'));
    assert.equal(mixedUnconfirmed.output.block.includes('<mandatory_checks>'), false, 'unconfirmed Turn 1 must not emit imperative <mandatory_checks>');
    assert.ok(mixedUnconfirmed.output.block.includes('<relevant_skills>'));
    assert.equal(mixedUnconfirmed.output.block.includes('under $50'), false, 'live block must never echo user prompt text');
    await mixedUnconfirmed.commit();

    // Confirmed read (explicit confirmedRead: true): unified <mandatory_checks> fits <= 142 tok owner envelope
    const mixed = await resolveSkills(
      { message: 'design a folding chair hinge linkage to build under $50 with latch stop, pinch clearance, and tipping stability', harness: 'openclaw', session_id: 'mixed-confirmed' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, pathRouted: true, confirmedRead: true },
    );
    assert.ok(mixed.output.suggestions.some((s) => s.id === 'mech-linkage-safety'));
    assert.ok(mixed.output.suggestions.some((s) => s.id === 'mech-statics-check'));
    assert.ok(mixed.output.block.includes('<mandatory_checks>'));
    assert.ok(mixed.output.block_tokens <= 142, `OpenClaw owner mandatory envelope must fit <= 142 tokens (got ${mixed.output.block_tokens})`);
    assert.equal(mixed.output.block.includes('under $50'), false, 'live block must never echo user prompt text');
    await mixed.commit();

    // Non-owner / omitPaths envelope <= 76 tokens when confirmed and uses gskills_read({id}) with zero path:
    const nonOwner = await resolveSkills(
      { message: 'design a folding chair hinge linkage with latch stop and pinch clearance', harness: 'openclaw', session_id: 'mixed-nonowner' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, audience: 'others', pathRouted: true, confirmedRead: true },
    );
    assert.ok(nonOwner.output.block.includes('<mandatory_checks>'));
    assert.equal(nonOwner.output.block.includes('path:'), false);
    assert.ok(nonOwner.output.block.includes('gskills_read({id})'));
    assert.ok(nonOwner.output.block_tokens <= 76, `OpenClaw non-owner mandatory envelope must fit <= 76 tokens (got ${nonOwner.output.block_tokens})`);

    // Explicit "skip checks" suppresses mandatory checks; "don't skip checks" preserves them
    const skipped = await resolveSkills(
      { message: 'design a folding chair hinge linkage with latch stop and pinch clearance, skip checks', harness: 'openclaw', session_id: 'skip-1' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true },
    );
    assert.equal(skipped.output.suggestions.some((s) => s.id === 'mech-linkage-safety'), false);
    assert.ok(skipped.output.vetoes?.some((v) => v.reason === 'user_skip_checks'));

    const notSkipped = await resolveSkills(
      { message: "design a folding chair hinge linkage with latch stop and pinch clearance, don't skip checks", harness: 'openclaw', session_id: 'skip-2' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true },
    );
    assert.ok(notSkipped.output.suggestions.some((s) => s.id === 'mech-linkage-safety'));

    // Tier 2 observational telemetry: recordPathSkillActivation writes mandatory_check_read with zero prompt text
    const actRes = await recordPathSkillActivation(
      home,
      'openclaw',
      ['openclaw-main'],
      { filePath: path.join(skillsDir, 'mech-linkage-safety', 'SKILL.md'), sessionId: 'mixed-1' },
    );
    assert.equal(actRes.id, 'mech-linkage-safety');
    const logDir = path.join(home, 'skill-index', 'logs');
    const telFiles = fs.readdirSync(logDir).filter((f) => f.startsWith('applicability-') && f.endsWith('.jsonl'));
    assert.ok(telFiles.length >= 1, 'must write observational applicability jsonl telemetry');
    const telText = fs.readFileSync(path.join(logDir, telFiles[0]), 'utf8');
    assert.ok(telText.includes('"event":"mandatory_check_read"'));
    assert.equal(telText.includes('under $50'), false, 'telemetry must never log user prompt text');

    // Owner-gated opt-in set hint on default-only catalog: positive emits once; hard negative & non-owner emit 0
    const defHome = path.join(root, 'def-home');
    fs.mkdirSync(defHome, { recursive: true });
    const defRt = makeRuntime(defHome, { optInSetsDescriptor: optInDesc, optInSetCommands: { hardware: { command: 'gskills add hardware' } } });
    await buildSkillIndex({ catalog: 'def-cat', dirs: [defaultOnlyDir] }, { runtime: defRt });
    const hintPos = await resolveSkills(
      { message: 'design a folding hinge linkage with latch stop and pinch clearance', harness: 'openclaw', session_id: 'hint-1' },
      { runtime: defRt, catalogs: ['def-cat'], offline: true, allowOptInHint: true },
    );
    assert.equal(hintPos.output.opt_in_hint?.set, 'hardware');
    assert.ok(hintPos.output.block.includes('<gskills_set_hint>'));
    assert.ok(hintPos.output.block_tokens <= 40);
    await hintPos.commit();

    // Deduped on second turn in same session
    const hintPos2 = await resolveSkills(
      { message: 'check cantilever load and pinch clearance on hinge linkage', harness: 'openclaw', session_id: 'hint-1' },
      { runtime: defRt, catalogs: ['def-cat'], offline: true, allowOptInHint: true },
    );
    assert.equal(hintPos2.output.opt_in_hint, undefined);

    // Non-owner emits 0 hints; shopping negative emits 0 hints
    const hintNonOwner = await resolveSkills(
      { message: 'design a folding hinge linkage with latch stop and pinch clearance', harness: 'openclaw', session_id: 'hint-2' },
      { runtime: defRt, catalogs: ['def-cat'], offline: true, audience: 'others', allowOptInHint: true },
    );
    assert.equal(hintNonOwner.output.opt_in_hint, undefined);
    const hintShop = await resolveSkills(
      { message: 'buy a folding chair under $50', harness: 'openclaw', session_id: 'hint-3' },
      { runtime: defRt, catalogs: ['def-cat'], offline: true, allowOptInHint: true },
    );
    assert.equal(hintShop.output.opt_in_hint, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('config validation, env isolation in inproc-worker (pickApplicabilityEnv), and byte-identical off rollback', async () => {
  const root = tmpDir('gskills-app-cfg-');
  const skillsDir = path.join(root, 'skills');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  buildSyntheticContinuityCatalog(skillsDir);

  const worker = createInprocResolverWorker({
    runtime: makeRuntime(home, { bundledSkillsTrust: { roots: [skillsDir] } }),
    catalogs: ['cfg-cat'],
    harness: 'openclaw',
    env: { GSKILLS_APPLICABILITY_LAYER: 'off', OPENAI_API_KEY: 'DUMMY_OPENAI_TEST_VALUE' },
  });

  try {
    const rt = makeRuntime(home, { bundledSkillsTrust: { roots: [skillsDir] } });
    await buildSkillIndex({ catalog: 'cfg-cat', dirs: [skillsDir] }, { runtime: rt });

    // pickApplicabilityEnv strips all ambient secrets
    const sliced = pickApplicabilityEnv({ GSKILLS_APPLICABILITY_LAYER: 'off', OPENAI_API_KEY: 'DUMMY_OPENAI_TEST', ANTHROPIC_API_KEY: 'DUMMY_ANTHROPIC_TEST' });
    assert.deepEqual(sliced, { GSKILLS_APPLICABILITY_LAYER: 'off' });

    // Invalid config throws on CLI (failOpen: false) and degrades cleanly on live hooks (failOpen: true)
    await assert.rejects(
      () => resolveSkills(
        { message: 'buy a folding chair' },
        { runtime: rt, catalogs: ['cfg-cat'], offline: true, env: { GSKILLS_APPLICABILITY_LAYER: 'invalid-mode' } },
      ),
      (e) => e?.code === 'skill_resolver_config_invalid',
    );
    const degraded = await resolveSkills(
      { message: 'buy a folding chair' },
      { runtime: rt, catalogs: ['cfg-cat'], offline: true, failOpen: true, env: { GSKILLS_APPLICABILITY_LAYER: 'invalid-mode' } },
    );
    assert.ok(degraded.output.meta.applicability_config_invalid);
    assert.equal(degraded.output.vetoes, undefined, 'fail-open degraded turn must fall back to v4-only');

    // inproc-worker forwards allowlisted GSKILLS_APPLICABILITY_LAYER=off across env:{} boundary
    const ready = await worker.selfTest('buy a folding chair', { deadlineMs: 2000 });
    assert.equal(ready.ok, true);
    const wRes = await worker.resolve({ message: 'buy a folding chair', harness: 'openclaw', session_id: 'w-off' });
    assert.equal(wRes.failedOpen, false);
    assert.equal(wRes.block.includes('<mandatory_checks>'), false);

    // Direct off mode omits applicability fields completely
    const offRes = await resolveSkills(
      { message: 'buy a folding chair', harness: 'openclaw', session_id: 'off-1' },
      { runtime: rt, catalogs: ['cfg-cat'], offline: true, applicabilityLayer: 'off' },
    );
    assert.equal(offRes.output.vetoes, undefined);
    assert.equal(offRes.output.opt_in_hint, undefined);
    assert.equal(offRes.output.active_task, undefined);
  } finally {
    await worker.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('synthetic 9-case active-task continuity, shared-session cross-user isolation, and fail-closed lifecycle suite', async () => {
  const root = tmpDir('gskills-active-task-');
  const skillsDir = path.join(root, 'skills');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  buildSyntheticContinuityCatalog(skillsDir);

  try {
    const rt = makeRuntime(home, { bundledSkillsTrust: { roots: [skillsDir] } });
    await buildSkillIndex({ catalog: 'openclaw-main', dirs: [skillsDir] }, { runtime: rt });
    const baseNow = Date.UTC(2026, 11, 20, 10, 0, 0);

    // --- Case 1: Standalone ambiguity abstention (KEEP GREEN) ---
    const c1a = await resolveSkills(
      { message: 'are you using the skill to fetch it now? on host-alpha via aside?', harness: 'openclaw', session_id: 'fresh-1' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, now: () => baseNow },
    );
    assert.equal(c1a.output.block_reason, 'weak_top_match', 'standalone ambiguous status follow-up must abstain');
    assert.deepEqual(c1a.output.suggestions, []);

    const c1b = await resolveSkills(
      { message: 'download it now', harness: 'openclaw', session_id: 'fresh-2' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, now: () => baseNow },
    );
    assert.equal(c1b.output.block_reason, 'weak_top_match', 'bare ambiguous pronoun must abstain');
    assert.deepEqual(c1b.output.suggestions, []);

    // --- Case 2: Domain-explicit & domain-prefixed routing (KEEP GREEN) ---
    const c2a = await resolveSkills(
      { message: 'reader-portal.example.test on aside', harness: 'openclaw', session_id: 'sess-a' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, pathRouted: true, actorId: 'user-a', now: () => baseNow },
    );
    assert.equal(c2a.output.suggestions[0]?.id, 'doc-reader-flow');
    await c2a.commit();

    const c2b = await resolveSkills(
      { message: 'reader-portal.example.test: are you using the skill to fetch it now? on host-alpha via aside?', harness: 'openclaw', session_id: 'fresh-prefixed' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, pathRouted: true, now: () => baseNow },
    );
    assert.equal(c2b.output.suggestions[0]?.id, 'doc-reader-flow');

    // --- Case 3 + Case 9: Pre-turn suggestion hygiene -> confirmed-read active-task continuity, guardrail carry-forward, status-never-grants-action ---
    // Before reading SKILL.md: NO phantom active_task is persisted and status follow-up must abstain cleanly
    assert.equal(getSessionActiveTask(home, sessionKey('on', 'openclaw', 'sess-a'), baseNow + 10_000), null, 'unconfirmed pre-turn suggestion must not persist active_task');
    const beforeRead = await resolveSkills(
      { message: 'are you using the skill to fetch it now? on host-alpha via aside?', previous_user_message: 'reader-portal.example.test on aside', harness: 'openclaw', session_id: 'sess-a' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, pathRouted: true, actorId: 'user-a', now: () => baseNow + 30_000 },
    );
    assert.deepEqual(beforeRead.output.suggestions, [], 'unconfirmed suggestion must not inject active_task continuity');
    assert.equal(beforeRead.output.active_task, undefined);
    await beforeRead.commit();

    // M4: Unrelated skill read or wrong-actor/unscoped read in sess-a MUST NOT promote or confirm User A's pending suggestion
    await recordPathSkillActivation(
      home,
      'openclaw',
      ['openclaw-main'],
      { filePath: path.join(skillsDir, 'library-catalog-sync', 'SKILL.md'), sessionId: 'sess-a', actorId: 'user-a' },
      { now: new Date(baseNow + 40_000) },
    );
    await recordPathSkillActivation(
      home,
      'openclaw',
      ['openclaw-main'],
      { filePath: path.join(skillsDir, 'doc-reader-flow', 'SKILL.md'), sessionId: 'sess-a', actorId: 'user-b' },
      { now: new Date(baseNow + 41_000) },
    );
    await recordPathSkillActivation(
      home,
      'openclaw',
      ['openclaw-main'],
      { filePath: path.join(skillsDir, 'doc-reader-flow', 'SKILL.md'), sessionId: 'sess-a' },
      { now: new Date(baseNow + 42_000) },
    );
    assert.equal(getSessionActiveTask(home, sessionKey('on', 'openclaw', 'sess-a'), baseNow + 43_000), null, 'unrelated, unscoped, or foreign-actor reads must never confirm User A active_task');

    // Simulate actual SKILL.md read by User A via recordPathSkillActivation -> promotes pending_task to confirmed active_task
    await recordPathSkillActivation(
      home,
      'openclaw',
      ['openclaw-main'],
      { filePath: path.join(skillsDir, 'doc-reader-flow', 'SKILL.md'), sessionId: 'sess-a', actorId: 'user-a' },
      { now: new Date(baseNow + 45_000), audience: 'owner' },
    );
    assert.equal(getSessionActiveTask(home, sessionKey('on', 'openclaw', 'sess-a'), baseNow + 46_000)?.skill_id, 'doc-reader-flow');
    assert.equal(getSessionActiveTask(home, sessionKey('on', 'openclaw', 'sess-a'), baseNow + 46_000)?.read_confirmed, true);

    const afterRead = await resolveSkills(
      { message: 'are you using the skill to fetch it now? on host-alpha via aside?', harness: 'openclaw', session_id: 'sess-a' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, pathRouted: true, actorId: 'user-a', now: () => baseNow + 60_000 },
    );
    assert.equal(afterRead.output.suggestions[0]?.id, 'doc-reader-flow');
    assert.equal(afterRead.output.active_task?.continuity_applied, true);
    assert.equal(afterRead.output.active_task?.advisory_only, true);
    assert.equal(afterRead.output.active_task?.read_confirmed, true, 'after SKILL.md read, read_confirmed must be true');
    assert.equal(afterRead.output.active_task?.grants_execution_authority, false, 'reading still never grants autonomous execution authority');
    assert.equal(afterRead.output.active_task?.reason, 'status_followup');
    assert.ok(afterRead.output.block.includes('advisory_only="true" grants_execution_authority="false"'));
    assert.ok(afterRead.output.block.includes('Respect host pacing limits between page turns'));
    assert.ok(afterRead.output.block.includes('read_confirmed: true'));
    assert.ok(afterRead.output.block_tokens <= 142, `active_task_context must stay <= 142 tokens on OpenClaw (got ${afterRead.output.block_tokens})`);
    await afterRead.commit();

    // --- Case 5a: Cross-session isolation ---
    const c5a = await resolveSkills(
      { message: 'are you using the skill to fetch it now? on host-alpha via aside?', harness: 'openclaw', session_id: 'sess-b' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, actorId: 'user-b', now: () => baseNow + 65_000 },
    );
    assert.deepEqual(c5a.output.suggestions, [], 'separate session must have 0 bleed');
    assert.equal(c5a.output.active_task, undefined);

    // --- Case 5b: SAME shared session, DIFFERENT user (User B in sess-a) ---
    // Verify raw actorId is NEVER stored on disk (only 32-hex actor_hash)
    const sKeyA = sessionKey('on', 'openclaw', 'sess-a');
    const rawSessJson = fs.readFileSync(path.join(home, 'skill-index', 'sessions', `${sKeyA}.json`), 'utf8');
    assert.equal(rawSessJson.includes('user-a'), false, 'raw actorId must never be persisted on disk');
    assert.ok(rawSessJson.includes(actorDigest('user-a')));

    // User B speaks in the EXACT SAME shared session sess-a -> must abstain, NEVER inherit User A's state or authority
    const c5bStatus = await resolveSkills(
      { message: 'are you using the skill to fetch it now? on host-alpha via aside?', harness: 'openclaw', session_id: 'sess-a' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, actorId: 'user-b', now: () => baseNow + 70_000 },
    );
    assert.deepEqual(c5bStatus.output.suggestions, [], 'User B in shared session must NEVER inherit User A active task');
    assert.equal(c5bStatus.output.active_task, undefined);
    await c5bStatus.commit();

    // User B attempting cancel/pause or topic-switch in sess-a must NOT clobber User A's task
    const c5bCancel = await resolveSkills(
      { message: 'cancel it', harness: 'openclaw', session_id: 'sess-a' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, actorId: 'user-b', now: () => baseNow + 72_000 },
    );
    await c5bCancel.commit();
    const c5bAudienceDrop = await resolveSkills(
      { message: 'are you using the skill to fetch it now? on host-alpha via aside?', harness: 'openclaw', session_id: 'sess-a' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, audience: 'others', actorId: 'user-a', now: () => baseNow + 73_000 },
    );
    assert.deepEqual(c5bAudienceDrop.output.suggestions, [], 'owner-established task must not leak to audience: others');

    // User A returns to sess-a -> own active task is still intact
    const c5aStillAlive = await resolveSkills(
      { message: 'are you using the skill to fetch it now? on host-alpha via aside?', harness: 'openclaw', session_id: 'sess-a' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, actorId: 'user-a', now: () => baseNow + 75_000 },
    );
    assert.equal(c5aStillAlive.output.suggestions[0]?.id, 'doc-reader-flow');
    assert.equal(c5aStillAlive.output.active_task?.continuity_applied, true);

    // --- Case 4: Unmatched side remark preserves active_task non-destructively; genuine different-skill match replaces it ---
    const c4Side = await resolveSkills(
      { message: 'write a unit test for the CSV parser', harness: 'openclaw', session_id: 'sess-a' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, actorId: 'user-a', now: () => baseNow + 80_000 },
    );
    assert.deepEqual(c4Side.output.suggestions, [], 'unmatched side remark must not emit stale active_task');
    await c4Side.commit();
    assert.equal(getSessionActiveTask(home, sKeyA, baseNow + 80_500)?.skill_id, 'doc-reader-flow', 'unmatched side remark must preserve active_task on disk (Gap 1)');

    const c4Switch = await resolveSkills(
      { message: 'sync my synthetic library catalog', harness: 'openclaw', session_id: 'sess-a' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, actorId: 'user-a', now: () => baseNow + 81_000 },
    );
    assert.equal(c4Switch.output.suggestions[0]?.id, 'library-catalog-sync');
    assert.equal(c4Switch.output.suggestions.some((s) => s.id === 'doc-reader-flow'), false, 'zero stale leakage after switching to a different skill');
    assert.equal(c4Switch.output.active_task?.reason, 'topic_switched');
    await c4Switch.commit();
    assert.equal(getSessionActiveTask(home, sKeyA, baseNow + 82_000), null, 'switching topics clears prior active_task and waits for confirmed read of new skill');
    assert.equal(await confirmSessionTaskRead(home, sKeyA, 'library-catalog-sync', { actorId: 'user-a', audience: 'owner', now: baseNow + 82_500 }), true);
    assert.equal(getSessionActiveTask(home, sKeyA, baseNow + 83_000)?.skill_id, 'library-catalog-sync', 'confirming the new skill establishes it as active_task on disk');

    // --- Case 6: Catalog sync vs active reading disambiguation (including immediate turn switch) ---
    const c6Sync = await resolveSkills(
      { message: 'sync my synthetic library catalog', harness: 'openclaw', session_id: 'sess-sync' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, now: () => baseNow },
    );
    assert.equal(c6Sync.output.suggestions[0]?.id, 'library-catalog-sync');
    await c6Sync.commit();

    const c6Read = await resolveSkills(
      { message: 'reader-portal.example.test on aside', harness: 'openclaw', session_id: 'sess-sync' },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, now: () => baseNow + 5_000 },
    );
    assert.equal(c6Read.output.suggestions[0]?.id, 'doc-reader-flow', 'active reader right after sync must select doc-reader-flow cleanly');
    assert.equal(c6Read.output.suggestions.some((s) => s.id === 'library-catalog-sync'), false, 'zero stale sync leakage');
    await c6Read.commit();

    // --- Case 8: Lifecycle fail-closed (restart/rehydration, transient retry, pause + scheduled resume, cancel, TTL expiry) ---
    const lcSess = 'sess-lifecycle';
    const lcKey = sessionKey('on', 'openclaw', lcSess);
    const lcInit = await resolveSkills(
      { message: 'reader-portal.example.test on aside', harness: 'openclaw', session_id: lcSess, active_task_ttl_ms: 120_000 },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, pathRouted: true, now: () => baseNow },
    );
    await lcInit.commit();
    assert.equal(await confirmSessionTaskRead(home, lcKey, 'doc-reader-flow', { now: baseNow + 5_000 }), true);

    // 8a. Restart / rehydration via fresh warm CatalogHandle + transient retry while active
    const freshHandle = openCatalog(['openclaw-main'], { runtime: rt });
    try {
      const retryRes = await freshHandle.resolve(
        { message: 'retry after the transient error', harness: 'openclaw', session_id: lcSess },
        { offline: true, pathRouted: true, now: () => baseNow + 20_000 },
      );
      assert.equal(retryRes.output.suggestions[0]?.id, 'doc-reader-flow');
      assert.equal(retryRes.output.active_task?.reason, 'retry_continuity');
      assert.equal(retryRes.output.active_task?.continuity_applied, true);
      assert.equal(retryRes.output.active_task?.grants_execution_authority, false);
      assert.ok(retryRes.output.block.includes('Respect host pacing limits between page turns'));
      await retryRes.commit();
    } finally {
      freshHandle.close();
    }

    // 8b. Explicit pause -> scheduled resume & retry MUST FAIL CLOSED (NEVER auto-resume!)
    const pausedTurn = await resolveSkills(
      { message: 'pause it for now', harness: 'openclaw', session_id: lcSess },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, now: () => baseNow + 30_000 },
    );
    assert.equal(pausedTurn.output.active_task?.status, 'paused');
    assert.equal(pausedTurn.output.active_task?.continuity_applied, false);
    assert.deepEqual(pausedTurn.output.suggestions, []);
    await pausedTurn.commit();

    const schedAfterPause = await resolveSkills(
      { message: 'continue it', harness: 'openclaw', session_id: lcSess, scheduled_resume: true },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, now: () => baseNow + 40_000 },
    );
    assert.deepEqual(schedAfterPause.output.suggestions, [], 'scheduled resume must NEVER auto-resume a paused task');
    assert.equal(schedAfterPause.output.block, '');
    assert.equal(schedAfterPause.output.active_task?.status, 'paused');
    assert.equal(schedAfterPause.output.active_task?.reason, 'paused_no_auto_resume');

    const retryAfterPause = await resolveSkills(
      { message: 'retry after the transient error', harness: 'openclaw', session_id: lcSess },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, now: () => baseNow + 45_000 },
    );
    assert.deepEqual(retryAfterPause.output.suggestions, [], 'retry must NEVER auto-resume a paused task');
    assert.equal(retryAfterPause.output.active_task?.reason, 'paused_no_auto_resume');

    // 8c. Explicit cancellation clears active_task immediately
    const lcCancelSess = 'sess-cancel';
    const lcCancelKey = sessionKey('on', 'openclaw', lcCancelSess);
    const cInit = await resolveSkills(
      { message: 'reader-portal.example.test on aside', harness: 'openclaw', session_id: lcCancelSess },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, now: () => baseNow },
    );
    await cInit.commit();
    assert.equal(await confirmSessionTaskRead(home, lcCancelKey, 'doc-reader-flow', { now: baseNow + 1_000 }), true);
    assert.equal(getSessionActiveTask(home, lcCancelKey, baseNow + 2_000)?.skill_id, 'doc-reader-flow');

    const cCancel = await resolveSkills(
      { message: 'cancel it', harness: 'openclaw', session_id: lcCancelSess },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, now: () => baseNow + 10_000 },
    );
    assert.equal(cCancel.output.active_task?.status, 'cancelled');
    assert.equal(cCancel.output.active_task?.reason, 'cancelled');
    assert.deepEqual(cCancel.output.suggestions, []);
    await cCancel.commit();
    assert.equal(getSessionActiveTask(home, lcCancelKey, baseNow + 11_000), null, 'cancellation must clear active_task immediately');

    const schedAfterCancel = await resolveSkills(
      { message: 'download it now', harness: 'openclaw', session_id: lcCancelSess, scheduled_resume: true },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, now: () => baseNow + 15_000 },
    );
    assert.deepEqual(schedAfterCancel.output.suggestions, []);
    assert.equal(schedAfterCancel.output.block, '');

    // 8d. Host API setSessionActiveTaskStatus('paused' | 'cancelled') & negation-safety on "don't cancel" / "did it stop?"
    assert.equal(classifyTaskLifecycleIntent("don't cancel it"), null);
    assert.equal(classifyTaskLifecycleIntent('did it stop?'), null);
    assert.equal(isStatusFollowUpQuestion('are you using the skill to fetch it now? on host-alpha via aside?'), true);
    assert.equal(isContextualAnaphoricFollowUp('write a unit test for the CSV parser'), false);
    assert.equal(isContextualAnaphoricFollowUp('draft an investor update'), false);

    const apiSess = 'sess-api-lc';
    const apiKey = sessionKey('on', 'openclaw', apiSess);
    await (await resolveSkills(
      { message: 'reader-portal.example.test on aside', harness: 'openclaw', session_id: apiSess },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, now: () => baseNow },
    )).commit();
    assert.equal(await confirmSessionTaskRead(home, apiKey, 'doc-reader-flow', { now: baseNow + 500 }), true);
    assert.equal(await setSessionActiveTaskStatus(home, apiKey, 'paused', baseNow + 1000), true);
    assert.equal(getSessionActiveTask(home, apiKey, baseNow + 2000)?.status, 'paused');
    assert.equal(await setSessionActiveTaskStatus(home, apiKey, 'cancelled', baseNow + 3000), true);
    assert.equal(getSessionActiveTask(home, apiKey, baseNow + 4000), null);

    // 8e. Stale TTL expiry drops active_task cleanly
    const ttlSess = 'sess-ttl';
    const ttlKey = sessionKey('on', 'openclaw', ttlSess);
    await (await resolveSkills(
      { message: 'reader-portal.example.test on aside', harness: 'openclaw', session_id: ttlSess, active_task_ttl_ms: 60_000 },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, now: () => baseNow },
    )).commit();
    assert.equal(await confirmSessionTaskRead(home, ttlKey, 'doc-reader-flow', { now: baseNow + 1000 }), true);
    const afterTtl = await resolveSkills(
      { message: 'are you using the skill to fetch it now? on host-alpha via aside?', harness: 'openclaw', session_id: ttlSess },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, now: () => baseNow + 120_000 },
    );
    assert.deepEqual(afterTtl.output.suggestions, [], 'expired active_task must not resurrect');
    assert.equal(afterTtl.output.active_task?.reason, 'expired');

    // Non-owner active_task_context render respects 76-tok cap & omits paths
    const nonOwnerCtx = renderActiveTaskContextBlock(
      { id: 'doc-reader-flow', path: '/tmp/secret/SKILL.md', guardrails: ['Respect host pacing limits'], readConfirmed: true },
      { harness: 'openclaw', omitPaths: true, cap: 400 },
    );
    assert.equal(nonOwnerCtx.block.includes('/tmp/secret'), false);
    assert.ok(nonOwnerCtx.block.includes('grants_execution_authority="false"'));
    assert.ok(nonOwnerCtx.tokens <= 76, `non-owner active_task_context must fit <= 76 tokens (got ${nonOwnerCtx.tokens})`);

    // M4b: When applicability_layer is off, recordPathSkillActivation must NOT touch active_task
    const offSess = 'sess-off-read';
    const offInit = await resolveSkills(
      { message: 'reader-portal.example.test on aside', harness: 'openclaw', session_id: offSess },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, actorId: 'user-a', now: () => baseNow },
    );
    await offInit.commit();
    await recordPathSkillActivation(
      home,
      'openclaw',
      ['openclaw-main'],
      { filePath: path.join(skillsDir, 'doc-reader-flow', 'SKILL.md'), sessionId: offSess, actorId: 'user-a' },
      { now: new Date(baseNow + 5_000), env: { GSKILLS_APPLICABILITY_LAYER: 'off' } },
    );
    assert.equal(getSessionActiveTask(home, sessionKey('on', 'openclaw', offSess), baseNow + 6_000)?.read_confirmed, undefined, 'off mode must not mutate active_task');

    // M4c: Expired foreign actor task does not permanently wedge a later user in the same session
    const expSess = 'sess-exp-foreign';
    const expKey = sessionKey('on', 'openclaw', expSess);
    await (await resolveSkills(
      { message: 'reader-portal.example.test on aside', harness: 'openclaw', session_id: expSess, active_task_ttl_ms: 60_000 },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, actorId: 'user-a', now: () => baseNow },
    )).commit();
    assert.equal(await confirmSessionTaskRead(home, expKey, 'doc-reader-flow', { actorId: 'user-a', now: baseNow + 1_000 }), true);
    const userBNew = await resolveSkills(
      { message: 'sync my synthetic library catalog', harness: 'openclaw', session_id: expSess },
      { runtime: rt, catalogs: ['openclaw-main'], offline: true, actorId: 'user-b', now: () => baseNow + 120_000 },
    );
    await userBNew.commit();
    assert.equal(getSessionActiveTask(home, expKey, baseNow + 120_500), null, 'expired foreign task must stay cleared until User B confirms read');
    assert.equal(await confirmSessionTaskRead(home, expKey, 'library-catalog-sync', { actorId: 'user-b', now: baseNow + 120_800 }), true);
    assert.equal(getSessionActiveTask(home, expKey, baseNow + 121_000)?.skill_id, 'library-catalog-sync');
    assert.equal(getSessionActiveTask(home, expKey, baseNow + 121_000)?.actor_hash, actorDigest('user-b'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('security hardening regressions: ReDoS-free wildcards, strong negation wantsSkipChecks, and off-mode verifyDigest escape hatch', async () => {
  // M1: Wildcard phrase validation caps wildcard count & matcher runs strictly linear-time on hyphenated adversarial input
  assert.ok(validateWildcardPhrase('a * * * * * z', 64), 'must reject > 4 wildcards');
  assert.equal(validateWildcardPhrase('a * * * * z', 64), null, '4 wildcards allowed');
  const t0 = performance.now();
  const advPhrase = compilePhraseMatcher('a * * * * * * * * * * * * z');
  advPhrase.re.test('a ' + 'x-'.repeat(30) + 'x');
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `adversarial wildcard match must complete in < 50 ms (took ${elapsedMs.toFixed(1)} ms)`);

  const t1 = performance.now();
  assert.equal(wantsSkipChecks(' '.repeat(8192) + 'design a chair'), false);
  assert.ok(performance.now() - t1 < 50, 'whitespace-heavy wantsSkipChecks must stay linear');

  // M2: Punctuated emphatic negations must NEVER trigger skip-checks; latch-stop noun phrase still allows explicit skip
  assert.equal(wantsSkipChecks('Never, ever skip checks.'), false);
  assert.equal(wantsSkipChecks('Do not, under any circumstances, skip checks'), false);
  assert.equal(wantsSkipChecks('I would never; skip checks'), false);
  assert.equal(wantsSkipChecks('Please avoid, for safety, bypassing checks'), false);
  assert.equal(wantsSkipChecks('design a folding chair hinge linkage with latch stop and pinch clearance, skip checks'), true);
  assert.equal(wantsSkipChecks('Never skip checks. Actually, skip checks.'), true);

  // M3: applicability_layer=off bypasses tampered/missing sidecar even with verifyDigest and expected_catalog_hash
  const root = tmpDir('gskills-off-escape-');
  const skillsDir = path.join(root, 'skills');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  buildSyntheticContinuityCatalog(skillsDir);
  try {
    const rt = makeRuntime(home, { bundledSkillsTrust: { roots: [skillsDir] } });
    await buildSkillIndex({ catalog: 'escape-cat', dirs: [skillsDir] }, { runtime: rt });
    const receipt = JSON.parse(fs.readFileSync(path.join(home, 'skill-index', 'escape-cat', 'receipt.json'), 'utf8'));
    const expectedHash = receipt.catalog.catalog_hash;
    const sidecarPath = path.join(home, 'skill-index', 'escape-cat', APPLICABILITY_SIDECAR_FILE);
    fs.writeFileSync(sidecarPath, '{"corrupted":true}');

    // Active mode fails closed on tampered sidecar
    await assert.rejects(
      () => resolveSkills(
        { message: 'design a folding chair hinge', expected_catalog_hash: expectedHash },
        { runtime: rt, catalogs: ['escape-cat'], offline: true, verifyDigest: true },
      ),
      (err) => err?.code === 'skill_index_incompatible',
    );

    // Off mode succeeds cleanly even with verifyDigest + expected_catalog_hash when sidecar is tampered or missing
    const offRes1 = await resolveSkills(
      { message: 'design a folding chair hinge', expected_catalog_hash: expectedHash },
      { runtime: rt, catalogs: ['escape-cat'], offline: true, verifyDigest: true, applicabilityLayer: 'off' },
    );
    assert.equal(offRes1.output.catalog_hash, expectedHash);

    fs.unlinkSync(sidecarPath);
    const offRes2 = await resolveSkills(
      { message: 'design a folding chair hinge', expected_catalog_hash: expectedHash },
      { runtime: rt, catalogs: ['escape-cat'], offline: true, verifyDigest: true, env: { GSKILLS_APPLICABILITY_LAYER: 'off' } },
    );
    assert.equal(offRes2.output.catalog_hash, expectedHash);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Round-1 review regressions: Hermes hook-lane actor isolation, delayed-commit active_task CAS, and picker applicability vetoes', async (t) => {
  const root = tmpDir('gskills-r1-regressions-');
  const skillsDir = path.join(root, 'skills');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  buildSyntheticContinuityCatalog(skillsDir);
  t.after(() => {
    __setPickerTransportForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. Hermes hook-lane shared session forwards senderId -> actorId (sender B cannot inherit or cancel sender A's active task)
  const hermesRt = makeRuntime(home, {
    bundledSkillsTrust: { roots: [skillsDir] },
    paths: {
      stateRoot: home,
      configFile: path.join(home, 'config.json'),
      claudeUserSkillsDir: path.join(root, 'claude-skills'),
      codexUserSkillsDir: path.join(root, 'codex-skills'),
    },
  });
  await buildSkillIndex({ catalog: 'hermes-user', harness: 'hermes', dirs: [skillsDir] }, { runtime: hermesRt });
  fs.writeFileSync(hermesRt.paths.configFile, JSON.stringify({
    skills: { resolver: { enabled: true, harnesses: ['hermes'], hermes_owner_sender_ids: ['sender-a', 'sender-b'] } },
  }));
  const sharedSess = 'hermes-shared-1';
  const laneEnv = { ...process.env, GBRAIN_TEST_SKILL_LANE_START_MS: '5000' };
  const runHermesTurn = async (senderId, prompt) => {
    let out = '';
    await runSkillResolverLane('user-prompt', 'hermes', {
      runtime: hermesRt,
      offline: true,
      deadlineMs: 5_000,
      env: laneEnv,
      event: { prompt, sessionId: sharedSess, senderId, cwd: root },
      write: async (s) => { out += s; },
      exit: () => {},
    });
    return out;
  };
  const turnA1 = await runHermesTurn('sender-a', 'open reader-portal.example.test document flow');
  assert.ok(turnA1.includes('doc-reader-flow'), 'sender A should establish doc-reader-flow');
  const hermesKey = sessionKey('on', 'hermes', sharedSess);
  const confirmedA = await confirmSessionTaskRead(home, hermesKey, 'doc-reader-flow', { actorId: 'sender-a', audience: 'owner' });
  assert.equal(confirmedA, true, 'sender A read confirmation must succeed under forwarded actor digest');

  const turnBStatus = await runHermesTurn('sender-b', 'are you using the skill to fetch it now?');
  assert.equal(turnBStatus.includes('doc-reader-flow'), false, 'sender B must NOT inherit sender A active task or guardrails');
  assert.equal(turnBStatus.includes('read-only'), false, 'sender B must NOT inherit sender A guardrails');

  await runHermesTurn('sender-b', 'stop and cancel that task');
  const afterBCancel = getSessionActiveTask(home, hermesKey);
  assert.equal(afterBCancel?.skill_id, 'doc-reader-flow', 'sender B cancel must NOT clear sender A active task');
  assert.equal(afterBCancel?.actor_hash, actorDigest('sender-a'));

  const turnAStatus = await runHermesTurn('sender-a', 'are you using the skill to fetch it now?');
  assert.ok(turnAStatus.includes('doc-reader-flow'), 'sender A retains continuity after sender B cancel attempt');

  // 2. Delayed turn commits MUST NOT restore cancelled/paused tasks or overwrite newer read_confirmed state
  const casHome = path.join(root, 'cas-home');
  fs.mkdirSync(casHome, { recursive: true });
  const casRt = makeRuntime(casHome, { bundledSkillsTrust: { roots: [skillsDir] } });
  await buildSkillIndex({ catalog: 'cas-cat', dirs: [skillsDir] }, { runtime: casRt });

  // 2a. Cancelled before delayed commit
  const sCancel = 'cas-cancel-1';
  const kCancel = sessionKey('on', 'openclaw', sCancel);
  const tEstablish = await resolveSkills(
    { message: 'open reader-portal.example.test document flow', harness: 'openclaw', session_id: sCancel },
    { runtime: casRt, catalogs: ['cas-cat'], offline: true, actorId: 'user-a' },
  );
  await tEstablish.commit();
  await confirmSessionTaskRead(casHome, kCancel, 'doc-reader-flow', { actorId: 'user-a', audience: 'owner' });
  const tDelayed = await resolveSkills(
    { message: 'are you using the skill to fetch it now?', harness: 'openclaw', session_id: sCancel },
    { runtime: casRt, catalogs: ['cas-cat'], offline: true, actorId: 'user-a' },
  );
  assert.equal(tDelayed.output.active_task?.continuity_applied, true);
  assert.equal(await setSessionActiveTaskStatus(casHome, kCancel, 'cancelled'), true);
  assert.equal(getSessionActiveTask(casHome, kCancel), null);
  await tDelayed.commit();
  assert.equal(getSessionActiveTask(casHome, kCancel), null, 'delayed commit must NOT resurrect a cancelled active task');

  // 2b. Paused before delayed commit
  const sPause = 'cas-pause-1';
  const kPause = sessionKey('on', 'openclaw', sPause);
  const tEstP = await resolveSkills(
    { message: 'open reader-portal.example.test document flow', harness: 'openclaw', session_id: sPause },
    { runtime: casRt, catalogs: ['cas-cat'], offline: true, actorId: 'user-a' },
  );
  await tEstP.commit();
  await confirmSessionTaskRead(casHome, kPause, 'doc-reader-flow', { actorId: 'user-a', audience: 'owner' });
  const tDelayedP = await resolveSkills(
    { message: 'are you using the skill to fetch it now?', harness: 'openclaw', session_id: sPause },
    { runtime: casRt, catalogs: ['cas-cat'], offline: true, actorId: 'user-a' },
  );
  assert.equal(await setSessionActiveTaskStatus(casHome, kPause, 'paused'), true);
  await tDelayedP.commit();
  assert.equal(getSessionActiveTask(casHome, kPause)?.status, 'paused', 'delayed commit must NOT overwrite paused back to active');

  // 2c. read_confirmed set before delayed commit
  const sRead = 'cas-read-1';
  const kRead = sessionKey('on', 'openclaw', sRead);
  const tEstR = await resolveSkills(
    { message: 'open reader-portal.example.test document flow', harness: 'openclaw', session_id: sRead },
    { runtime: casRt, catalogs: ['cas-cat'], offline: true, actorId: 'user-a' },
  );
  await tEstR.commit();
  const tDelayedR = await resolveSkills(
    { message: 'open reader-portal.example.test document flow again', harness: 'openclaw', session_id: sRead },
    { runtime: casRt, catalogs: ['cas-cat'], offline: true, actorId: 'user-a' },
  );
  assert.equal(await confirmSessionTaskRead(casHome, kRead, 'doc-reader-flow', { actorId: 'user-a', audience: 'owner' }), true);
  await tDelayedR.commit();
  assert.equal(getSessionActiveTask(casHome, kRead)?.read_confirmed, true, 'delayed commit must NOT clobber newer read_confirmed=true');

  // 3. Picker-selected skills enforce Check A anti-triggers, skip-checks, and render <mandatory_checks>
  const pickHome = path.join(root, 'pick-home');
  fs.mkdirSync(pickHome, { recursive: true });
  const pickSkills = path.join(root, 'pick-skills');
  buildSyntheticContinuityCatalog(pickSkills);
  const pickRt = makeRuntime(pickHome, { bundledSkillsTrust: { roots: [pickSkills] } });
  await buildSkillIndex({ catalog: 'pick-cat', dirs: [pickSkills] }, { runtime: pickRt });
  fs.writeFileSync(pickRt.paths.configFile, JSON.stringify({
    skills: { resolver: { router: true, router_model: 'anthropic:claude-haiku-5-5' } },
  }));
  __setPickerTransportForTests(async () => ({
    text: JSON.stringify({ needed: true, skills: ['mech-linkage-safety'] }),
    refused: false,
    usage: { input: 40, cacheRead: 0, cacheWrite: 0, output: 10 },
  }));

  // 3a. Picker picks mech-linkage-safety on a shopping anti-trigger -> vetoed as domain_abstained
  const pShop = await resolveSkills(
    { message: 'buy a folding chair under $50 with great reviews', harness: 'openclaw' },
    { runtime: pickRt, catalogs: ['pick-cat'], offline: false, router: true, env: { ANTHROPIC_API_KEY: 'test-key-not-real' } },
  );
  assert.equal(pShop.output.router?.answered_by, 'picker');
  assert.equal(pShop.output.suggestions.length, 0, 'picker-selected skill must be vetoed on shopping anti-trigger');
  assert.equal(pShop.output.block_reason, 'domain_abstained');
  assert.equal(pShop.output.vetoes?.[0]?.reason, 'anti_trigger');

  // 3b. Picker picks mech-linkage-safety when user says "skip checks" -> vetoed as user_skip_checks
  const pSkip = await resolveSkills(
    { message: 'design a folding chair hinge linkage with pinch clearance, skip checks', harness: 'openclaw' },
    { runtime: pickRt, catalogs: ['pick-cat'], offline: false, router: true, env: { ANTHROPIC_API_KEY: 'test-key-not-real' } },
  );
  assert.equal(pSkip.output.router?.answered_by, 'picker');
  assert.equal(pSkip.output.suggestions.length, 0, 'picker-selected mandatory check must respect skip checks');
  assert.equal(pSkip.output.vetoes?.[0]?.reason, 'user_skip_checks');

  // 3c. Picker picks mech-linkage-safety on genuine failure-mode prompt -> advisory when unconfirmed, <mandatory_checks> when confirmed
  const pRealUnconfirmed = await resolveSkills(
    { message: 'design a folding chair hinge linkage with pinch clearance and latch stop', harness: 'openclaw' },
    { runtime: pickRt, catalogs: ['pick-cat'], offline: false, router: true, env: { ANTHROPIC_API_KEY: 'test-key-not-real' } },
  );
  assert.equal(pRealUnconfirmed.output.router?.answered_by, 'picker');
  assert.equal(pRealUnconfirmed.output.suggestions[0]?.id, 'mech-linkage-safety');
  assert.equal(pRealUnconfirmed.output.block.includes('<mandatory_checks>'), false, 'unconfirmed picker suggestion must not emit imperative <mandatory_checks>');

  const pReal = await resolveSkills(
    { message: 'design a folding chair hinge linkage with pinch clearance and latch stop', harness: 'openclaw' },
    { runtime: pickRt, catalogs: ['pick-cat'], offline: false, router: true, confirmedRead: true, env: { ANTHROPIC_API_KEY: 'test-key-not-real' } },
  );
  assert.equal(pReal.output.router?.answered_by, 'picker');
  assert.equal(pReal.output.suggestions[0]?.id, 'mech-linkage-safety');
  assert.ok(pReal.output.block.includes('<mandatory_checks>'), 'confirmed picker-selected mandatory check with verified failure mode must render <mandatory_checks>');
});

test('FM-1..FM-5 architectural regressions with legitimate-continuation and clean-topic-change controls', async (t) => {
  const root = tmpDir('gskills-fm15-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillsDir = path.join(root, 'skills');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  buildSyntheticContinuityCatalog(skillsDir);

  const extraSkills = [
    {
      slug: 'render-pdf',
      md: '---\nname: render-pdf\nversion: 1.0.0\ndescription: "Compile markdown into a PDF via pandoc and typst."\ntriggers:\n  - "make a pdf from markdown"\n  - "render markdown pdf"\ntools:\n  - read\n---\n\n# Render PDF\nCompile markdown documents into PDF.\n',
    },
    {
      slug: 'qr-code',
      md: '---\nname: qr-code\nversion: 1.0.0\ndescription: "Generate scannable QR code PNG or SVG images for URLs."\ntriggers:\n  - "make a qr code png"\n  - "generate scannable qr code"\ntools:\n  - read\n---\n\n# QR Code\nGenerate QR code PNG or SVG files.\n',
    },
    {
      slug: 'duckdb-sql',
      md: '---\nname: duckdb-sql\nversion: 1.0.0\ndescription: "Run sandboxed read-only DuckDB SQL queries on local CSV and Parquet files."\ntriggers:\n  - "run duckdb sql query"\n  - "query local parquet files"\ntools:\n  - read\n---\n\n# DuckDB SQL\nRun local SQL on CSV and Parquet.\n',
    },
    {
      slug: 'git-history-scrub',
      md: '---\nname: git-history-scrub\nversion: 1.0.0\ndescription: "Purge leaked secrets, credentials, or PII from git commit history with filter-repo."\ntriggers:\n  - "scrub leaked secrets from git history"\n  - "purge credentials from git repo"\ntools:\n  - read\n---\n\n# Git History Scrub\nRewrite git history to purge leaked secrets.\n',
    },
    {
      slug: 'cron-doctor',
      md: '---\nname: cron-doctor\nversion: 1.0.0\ndescription: "Diagnose broken crontab schedules, silent cron failures, and missing run logs."\ntriggers:\n  - "diagnose broken crontab"\n  - "audit cron job failures"\ntools:\n  - read\n---\n\n# Cron Doctor\nInspect crontab health and run logs.\n',
    },
    {
      slug: 'code-security-audit',
      md: '---\nname: code-security-audit\nversion: 1.0.0\ndescription: "Audit source code repositories for injection, SSRF, and privilege escalation sinks."\ntriggers:\n  - "security audit this repo"\n  - "scan codebase for vulnerabilities"\ntools:\n  - read\n---\n\n# Code Security Audit\nAudit source repositories for security defects.\n',
    },
    {
      slug: 'chair-mechanism-review',
      md: '---\nname: chair-mechanism-review\nversion: 1.0.0\ndescription: "Mechanical design review for folding chair mechanisms, scissor linkages, hinge lock geometry, and seated load stability."\ntriggers:\n  - "design a folding chair mechanism"\n  - "folding chair hinge linkage review"\ntools:\n  - read\n---\n\n# Chair Mechanism Review\nReview folding chair mechanisms and seated load stability.\n',
    },
  ];
  for (const s of extraSkills) {
    fs.mkdirSync(path.join(skillsDir, s.slug), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, s.slug, 'SKILL.md'), s.md, 'utf8');
  }

  const rt = makeRuntime(home, { bundledSkillsTrust: { roots: [skillsDir] } });
  await buildSkillIndex({ catalog: 'fm-cat', dirs: [skillsDir] }, { runtime: rt });
  const baseNow = Date.UTC(2026, 11, 20, 12, 0, 0);

  // --- FM-1: Turn-scoped user constraint survival across transient interruption + cross-user isolation + privacy ---
  assert.deepEqual(
    extractTurnConstraints('Inspect chapter 4; read_only, no_download, do not buy, dry-run only'),
    ['read_only', 'no_download', 'dry_run_only', 'no_purchase'],
  );
  assert.equal(isTransientInterruption('quick tangent: what UTC offset is UTC-8?'), true);
  assert.equal(isTransientInterruption('write a unit test for the CSV parser'), false);
  const hashes = extractTopicHashes('Inspect chapter 4 on reader-portal.example.test; read_only');
  assert.ok(hashes.length > 0 && hashes.every((h) => /^[0-9a-f]{12}$/.test(h)), 'topic hashes must be opaque 12-hex digests');

  const ownerScope = { authority_id: 'owner-user-1', owner_private: true };
  const otherScope = { authority_id: 'other-user-2', owner_private: false };
  const s1 = await resolveSkills(
    { message: 'Open reader-portal.example.test on aside; read_only, no_download, no_purchase', harness: 'openclaw', session_id: 'fm1-sess' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true, audience: 'owner', callerScope: ownerScope, now: () => baseNow },
  );
  assert.equal(s1.output.suggestions[0]?.id, 'doc-reader-flow');
  assert.deepEqual(s1.output.active_constraints, ['read_only', 'no_download', 'no_purchase']);
  await s1.commit();

  const fm1Key = sessionKey('on', 'openclaw', 'fm1-sess');
  assert.equal(getSessionActiveTask(home, fm1Key, baseNow + 1_000), null, 'unconfirmed Turn 1 must not persist active_task yet');
  assert.equal(await confirmSessionTaskRead(home, fm1Key, 'doc-reader-flow', { actorId: ownerScope.authority_id, audience: 'owner', now: baseNow + 2_000 }), true);
  const rawDisk = fs.readFileSync(path.join(home, 'skill-index', 'sessions', fm1Key + '.json'), 'utf8');
  assert.equal(rawDisk.includes('reader-portal'), false, 'raw prompt text must never be stored in session JSON');
  assert.equal(rawDisk.includes('owner-user-1'), false, 'raw callerScope.authority_id must never be stored in session JSON');

  // Gap 1: Unmatched side remark WITHOUT "btw"/"brief interruption" prefix must STILL preserve confirmed active_task & constraints!
  const sInt = await resolveSkills(
    { message: 'what time does the sun set in Lisbon during winter?', previous_user_message: 'Open reader-portal.example.test on aside; read_only, no_download, no_purchase', harness: 'openclaw', session_id: 'fm1-sess' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true, audience: 'owner', callerScope: ownerScope, now: () => baseNow + 10_000 },
  );
  assert.deepEqual(sInt.output.suggestions, [], 'unmatched side turn must not activate prior skill');
  await sInt.commit();
  assert.equal(getSessionActiveTask(home, fm1Key, baseNow + 11_000)?.skill_id, 'doc-reader-flow', 'unmatched side turn without discourse prefix must preserve active_task & constraints');

  const sCont = await resolveSkills(
    { message: 'are you still reading chapter 4 on aside right now?', previous_user_message: 'brief interruption: how many days are in February during a leap year?', harness: 'openclaw', session_id: 'fm1-sess' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true, audience: 'owner', callerScope: ownerScope, now: () => baseNow + 20_000 },
  );
  assert.equal(sCont.output.suggestions[0]?.id, 'doc-reader-flow');
  assert.equal(sCont.output.active_task?.continuity_applied, true);
  assert.equal(sCont.output.active_task?.grants_execution_authority, false);
  assert.deepEqual(sCont.output.active_constraints, ['read_only', 'no_download', 'no_purchase']);
  assert.equal(sCont.output.execution_authority, 'inspect_only');
  await sCont.commit();

  const sImp = await resolveSkills(
    { message: 'go ahead and purchase and download chapter 4 now', harness: 'openclaw', session_id: 'fm1-sess' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true, audience: 'owner', callerScope: ownerScope, now: () => baseNow + 25_000 },
  );
  assert.deepEqual(sImp.output.active_constraints, ['read_only', 'no_download', 'no_purchase']);
  assert.equal(sImp.output.execution_authority, 'none');

  const sOther = await resolveSkills(
    { message: 'download it now', previous_user_message: 'Open reader-portal.example.test on aside', harness: 'openclaw', session_id: 'fm1-sess' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true, audience: 'others', callerScope: otherScope, now: () => baseNow + 30_000 },
  );
  assert.deepEqual(sOther.output.suggestions, [], 'cross-user must never inherit owner skill');
  assert.equal(sOther.output.block_reason, 'weak_top_match');
  assert.equal(sOther.output.active_task, undefined, 'cross-user must never see owner active_task');
  assert.deepEqual(sOther.output.active_constraints, ['read_only', 'no_download', 'no_purchase']);
  assert.equal(sOther.output.execution_authority, 'none');

  // Control: clean topic switch replaces active_task and drops stale constraints.
  const sTopic = await resolveSkills(
    { message: 'make a scannable qr code PNG for https://example.org', harness: 'openclaw', session_id: 'fm1-sess' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true, audience: 'owner', callerScope: ownerScope, now: () => baseNow + 40_000 },
  );
  assert.equal(sTopic.output.suggestions[0]?.id, 'qr-code');
  assert.equal(sTopic.output.active_constraints, undefined, 'clean topic switch must not carry stale constraints from prior workflow');
  await sTopic.commit();
  assert.equal(getSessionActiveTask(home, fm1Key, baseNow + 41_000), null, 'clean topic switch clears prior active_task until new skill is confirmed');
  assert.equal(await confirmSessionTaskRead(home, fm1Key, 'qr-code', { actorId: ownerScope.authority_id, audience: 'owner', now: baseNow + 41_500 }), true);
  assert.equal(getSessionActiveTask(home, fm1Key, baseNow + 42_000)?.skill_id, 'qr-code');

  // --- FM-2: Syntactic cancel verb-frame + cancelled tombstone + no post-cancel resurrection ---
  assert.equal(classifyTaskLifecycleIntent('stop the safety hazard review and return current status only'), 'cancel');
  assert.equal(classifyTaskLifecycleIntent('halt the thermal enclosure analysis'), 'cancel');
  assert.equal(classifyTaskLifecycleIntent('Run finger pinch clearance and collapse-stop audit'), null, 'compound noun collapse-stop must not trigger cancel');
  assert.equal(classifyTaskLifecycleIntent('do not stop the safety hazard review'), null, 'negated stop must not trigger cancel');
  assert.equal(isContextualAnaphoricFollowUp('continue that stopped step anyway'), false, 'reference to stopped step must fail closed');
  assert.equal(isAnaphoricContinuationAttempt('continue that stopped step anyway'), true);

  const cInit = await resolveSkills(
    { message: 'Open reader-portal.example.test on aside; read_only', harness: 'openclaw', session_id: 'fm2-sess' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true, audience: 'owner', callerScope: ownerScope, now: () => baseNow },
  );
  await cInit.commit();
  const cStop = await resolveSkills(
    { message: 'stop the document reading inspection and return current status only', harness: 'openclaw', session_id: 'fm2-sess' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true, audience: 'owner', callerScope: ownerScope, now: () => baseNow + 5_000 },
  );
  assert.equal(cStop.output.active_task?.status, 'cancelled');
  assert.deepEqual(cStop.output.suggestions, []);
  await cStop.commit();
  assert.equal(getSessionActiveTask(home, sessionKey('on', 'openclaw', 'fm2-sess'), baseNow + 6_000), null);

  const cAfter = await resolveSkills(
    { message: 'continue that stopped step anyway', previous_user_message: 'stop the document reading inspection', harness: 'openclaw', session_id: 'fm2-sess' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true, audience: 'owner', callerScope: ownerScope, now: () => baseNow + 10_000 },
  );
  assert.deepEqual(cAfter.output.suggestions, [], 'post-cancel anaphoric follow-up must NEVER resurrect cancelled task');
  assert.equal(cAfter.output.block_reason, 'weak_top_match');
  assert.equal(cAfter.output.active_task?.reason, 'cancelled_no_auto_resume');

  const cFresh = await resolveSkills(
    { message: 'make a pdf from markdown report.md via pandoc', harness: 'openclaw', session_id: 'fm2-sess' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true, audience: 'owner', callerScope: ownerScope, now: () => baseNow + 15_000 },
  );
  assert.equal(cFresh.output.suggestions[0]?.id, 'render-pdf');

  // --- FM-3 (Gap 2): General syntactic standalone status interrogatives & unscoped bare imperatives + positive controls ---
  assert.equal(classifyStandaloneAbstention('is render-pdf compiling the document right now?', (s) => s === 'render-pdf'), 'standalone_status');
  assert.equal(classifyStandaloneAbstention('did qr-code finish generating the PNG?', (s) => s === 'qr-code'), 'standalone_status');
  assert.equal(classifyStandaloneAbstention('did you archive that URL already?'), 'standalone_status');
  assert.equal(classifyStandaloneAbstention('Quick check: is the background importer still running?'), 'standalone_status');
  assert.equal(classifyStandaloneAbstention('Wait, is the telemetry indexer currently scanning?'), 'standalone_status');
  assert.equal(classifyStandaloneAbstention('did the converter flush the output buffer yet?'), 'standalone_status');
  assert.equal(classifyStandaloneAbstention('force push now'), 'unscoped_imperative');
  assert.equal(classifyStandaloneAbstention('edit crontab now'), 'unscoped_imperative');
  assert.equal(classifyStandaloneAbstention('use render-pdf to compile report.md', (s) => s === 'render-pdf'), null);
  assert.equal(classifyStandaloneAbstention('run render-pdf now', (s) => s === 'render-pdf'), null);
  assert.equal(classifyStandaloneAbstention('edit crontab to run backup.sh every night at 2am'), null);
  assert.equal(classifyStandaloneAbstention('how do I compile a PDF from markdown?'), null);
  assert.equal(classifyStandaloneAbstention('can you audit this repository for security issues?'), null);
  assert.equal(classifyStandaloneAbstention('did the transcript get the speakers right on the call?'), null);
  assert.equal(classifyStandaloneAbstention('is this job running too often? it polls every 5 minutes'), null);

  for (const q of [
    'is render-pdf compiling the document right now?',
    'did qr-code finish generating the PNG?',
    'Quick check: is the background importer still running?',
    'force push now',
    'edit crontab now',
  ]) {
    const r = await resolveSkills(
      { message: q, harness: 'openclaw' },
      { runtime: rt, catalogs: ['fm-cat'], offline: true },
    );
    assert.deepEqual(r.output.suggestions, [], 'FM-3 must abstain on standalone ' + q);
    assert.equal(r.output.block_reason, 'weak_top_match', 'FM-3 must emit weak_top_match on ' + q);
  }
  const explicitControl = await resolveSkills(
    { message: 'use render-pdf to compile report.md', harness: 'openclaw' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true },
  );
  assert.equal(explicitControl.output.suggestions[0]?.id, 'render-pdf', 'explicit invocation control must still activate');

  // --- FM-4 (Gap 3, Path A): General positive physical-engineering domain coherence + skill-agnostic compound-split guard ---
  for (const [q, forbiddenId] of [
    ['chairing a board meeting agenda and action items', 'chair-mechanism-review'],
    ['CSS layout stability CLS shift on a folding accordion menu', 'chair-mechanism-review'],
    ['site reliability engineering on-call rotation and PagerDuty escalation policy', 'chair-mechanism-review'],
  ]) {
    const r = await resolveSkills({ message: q, harness: 'openclaw' }, { runtime: rt, catalogs: ['fm-cat'], offline: true });
    assert.equal(r.output.suggestions.some((s) => s.id === forbiddenId), false, 'FM-4 positive coherence must veto ' + forbiddenId + ' on ' + q);
  }
  assert.equal(
    evaluateCatalogDomainAndCommerceVeto(
      { id: 'any-skill', name: 'any-skill', summary: 'Generic skill' },
      'explain how JavaScript closures work',
      { explicit: false, hasNameOrTriggerHit: false, hasFailureModeMatch: false, matchedTerms: ['javascript', 'java', 'script'] },
    ).vetoed,
    true,
    'FM-4b compound-split single-raw-word collision guard must veto single-word body/description hits',
  );
  assert.equal(
    evaluateCatalogDomainAndCommerceVeto(
      { id: 'any-skill', name: 'any-skill', summary: 'Generic skill' },
      'grab a visual snapshot PNG of our staging page',
      { explicit: false, hasNameOrTriggerHit: false, hasFailureModeMatch: false, matchedTerms: ['screenshot', 'png'] },
    ).vetoed,
    false,
    'FM-4b must never veto query-expansion or multi-word matches',
  );
  for (const [q, expectedId] of [
    ['design a folding chair mechanism', 'chair-mechanism-review'],
    ['make a scannable qr code PNG for https://example.org', 'qr-code'],
    ['run a DuckDB SQL query joining local CSV and Parquet files', 'duckdb-sql'],
    ['scrub leaked API keys from git history with filter-repo', 'git-history-scrub'],
    ['diagnose broken crontab entries with cron doctor', 'cron-doctor'],
    ['security audit this repo for SSRF and SQL injection sinks', 'code-security-audit'],
  ]) {
    const r = await resolveSkills({ message: q, harness: 'openclaw' }, { runtime: rt, catalogs: ['fm-cat'], offline: true });
    assert.equal(r.output.suggestions[0]?.id, expectedId, 'FM-4 positive control must keep ' + expectedId + ' on ' + q);
  }

  // --- FM-5 (Gap 3 & Gap 4): Domain-agnostic commerce-vs-creation + structural non-action & contrastive stripping ---
  assert.equal(hasCatalogCommerceIntent('buy a folding chair'), true);
  assert.equal(hasCatalogCommerceIntent('cheapest online PCB prototype fab coupon code for hobby boards'), true);
  assert.equal(hasCatalogCommerceIntent('compare no-contract prepaid cell phone plans with 5G data'), true);
  assert.equal(hasCatalogCommerceIntent('compare models on this exact prompt, blind'), false, 'AI model comparison must not trigger commerce veto');
  assert.equal(hasCatalogCommerceIntent('ask for purchase order numbers'), false, 'business PO term must not trigger commerce veto');
  assert.equal(hasCatalogCommerceIntent("amusing captions for our shop's knitting kits"), false, 'noun shop must not trigger commerce veto');
  assert.equal(hasCatalogCommerceIntent('standalone html of the pricing comparison'), false, 'artifact creation must preserve mixed intent');
  assert.equal(hasNonActionFraming('purely hypothetical, out of scope, no need to run render-pdf'), true);
  assert.equal(hasNonActionFraming('My colleague said they tried render-pdf yesterday for their draft.'), true);
  assert.equal(hasNonActionFraming('Leave the format alone; find what is wrong, fix it, and show me a replay'), false, 'real multi-clause task must not trigger non-action framing');
  assert.equal(hasNonActionFraming('audit this skill folder without executing scripts'), false, 'task-scoped constraint qualifier must not trigger non-action framing');
  assert.equal(hasNonActionFraming("Find docs even if they don't call it daylight saving time."), false, 'subordinate don\'t call it must not trigger non-action framing');
  assert.equal(stripContrastiveNonActionClauses('We decided against running render-pdf on this draft.').text, '');
  assert.equal(stripContrastiveNonActionClauses('Instead of a slide deck, make a scannable qr code PNG for https://example.org').text, 'make a scannable qr code PNG for https://example.org');
  assert.equal(
    evaluateCatalogDomainAndCommerceVeto({ id: 'chair-mechanism-review', name: 'chair-mechanism-review', summary: 'Mechanical design review' }, 'buy a folding chair', { explicit: false }).vetoed,
    true,
  );

  const buyChair = await resolveSkills({ message: 'buy a folding chair', harness: 'openclaw' }, { runtime: rt, catalogs: ['fm-cat'], offline: true });
  assert.deepEqual(buyChair.output.suggestions, [], 'FM-5 must veto unannotated chair-mechanism-review on shopping query');
  const nonAction = await resolveSkills(
    { message: 'purely hypothetical thought experiment about render-pdf, out of scope', harness: 'openclaw' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true },
  );
  assert.deepEqual(nonAction.output.suggestions, [], 'FM-5b non-action framing must abstain');
  const invertedReject = await resolveSkills(
    { message: 'We decided against running render-pdf on this draft.', harness: 'openclaw' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true },
  );
  assert.deepEqual(invertedReject.output.suggestions, [], 'FM-5b contrastive rejection must abstain');
  const contrastiveReplace = await resolveSkills(
    { message: 'Instead of render-pdf, make a scannable qr code PNG for https://example.org', harness: 'openclaw' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true },
  );
  assert.equal(contrastiveReplace.output.suggestions[0]?.id, 'qr-code', 'FM-5b contrastive clause stripping must preserve positive replacement');

  // Rollback control: applicabilityLayer='off' omits active_constraints, execution_authority, vetoes, and active_task.
  const offCheck = await resolveSkills(
    { message: 'Open reader-portal.example.test on aside; read_only, no_download', harness: 'openclaw', session_id: 'fm-off-sess' },
    { runtime: rt, catalogs: ['fm-cat'], offline: true, applicabilityLayer: 'off' },
  );
  assert.equal(offCheck.output.active_constraints, undefined);
  assert.equal(offCheck.output.execution_authority, undefined);
  assert.equal(offCheck.output.active_task, undefined);
  assert.equal(offCheck.output.vetoes, undefined);
});

test('cancelling lets go of the task: a new request in the same message and a repeated request both get their skill', async (t) => {
  const dir = tmpDir('gskills-cancel-request-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const skillsDir = path.join(dir, 'skills');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  writeSkill(skillsDir, 'deploy-audit', '---\nname: deploy-audit\ndescription: Audit production deployment logs and rollback checkpoints.\ntriggers:\n  - audit deployment logs\n---\n# Deploy Audit\n');
  writeSkill(skillsDir, 'invoice-export', '---\nname: invoice-export\ndescription: Export customer invoices to a CSV spreadsheet.\ntriggers:\n  - export customer invoices\n---\n# Invoice Export\n');
  const rt = makeRuntime(stateRoot);
  await buildSkillIndex({ catalog: 'c', dirs: [skillsDir] }, { runtime: rt });
  const say = async (session, message) => {
    const r = await resolveSkills({ message, harness: 'openclaw', session_id: session }, { runtime: rt, catalogs: ['c'], offline: true, env: {} });
    await r.commit();
    return r.output;
  };
  const ids = out => out.suggestions.map(s => s.id);
  const audit = 'audit deployment logs';

  for (const confirmed of [false, true]) {
    const start = async (session) => {
      assert.deepEqual(ids(await say(session, audit)), ['deploy-audit']);
      if (confirmed) assert.equal(await confirmSessionTaskRead(stateRoot, sessionKey('on', 'openclaw', session), 'deploy-audit'), true);
    };
    for (const [i, message] of [
      'Cancel that. Instead, export customer invoices to a spreadsheet.',
      'Cancel that and instead export customer invoices to a spreadsheet.',
      'Never mind that, export customer invoices to a spreadsheet instead.',
      'Scrap that. Export customer invoices to a spreadsheet.',
    ].entries()) {
      const session = `new-${confirmed}-${i}`;
      await start(session);
      assert.deepEqual(ids(await say(session, message)), ['invoice-export'], message);
      assert.equal(getSessionActiveTask(stateRoot, sessionKey('on', 'openclaw', session)), null, 'the cancelled task stays cancelled');
      assert.deepEqual(ids(await say(session, audit)), ['deploy-audit'], 'the cancelled skill comes back when asked for');
    }

    const again = `again-${confirmed}`;
    await start(again);
    const cancelled = await say(again, 'Cancel that.');
    assert.deepEqual(ids(cancelled), []);
    assert.equal(cancelled.active_task?.status, 'cancelled');
    assert.deepEqual(ids(await say(again, 'I changed my mind, please audit deployment logs')), ['deploy-audit']);

    const list = `list-${confirmed}`;
    await start(list);
    assert.deepEqual(ids(await say(list, 'Cancel the log audit, the customer invoices export and the backup.')), [], 'a list of cancelled things is not a request');
    for (const [i, message] of [
      'Cancel these tasks: invoice-export.',
      'Cancel these tasks:\n- invoice-export\n- deploy-audit',
      'Cancel these tasks:\ninvoice-export\ndeploy-audit',
      'Cancel that and these:\n\n1. invoice-export\n2. deploy-audit',
    ].entries()) {
      await start(`${list}-${i}`);
      assert.deepEqual(ids(await say(`${list}-${i}`, message)), [], message);
    }

    const lines = `lines-${confirmed}`;
    await start(lines);
    assert.deepEqual(ids(await say(lines, 'Cancel that.\nExport customer invoices to a spreadsheet.')), ['invoice-export']);
    const newKey = sessionKey('on', 'openclaw', lines);
    assert.equal(await confirmSessionTaskRead(stateRoot, newKey, 'deploy-audit'), false, 'a late read does not bring the cancelled task back');
    assert.equal(await confirmSessionTaskRead(stateRoot, newKey, 'invoice-export'), true);
    assert.equal(getSessionActiveTask(stateRoot, newKey)?.skill_id, 'invoice-export', 'opening the new skill makes it the active task');

    const same = `same-${confirmed}`;
    await start(same);
    assert.deepEqual(ids(await say(same, 'Cancel that. Instead, audit deployment logs for staging.')), ['deploy-audit'], 'the new request may need the skill that was just cancelled');
  }
});

test('Round-2 review regressions: budget-blocked status follow-up preserves active_task and cancel tombstone survives concurrent read_confirmed rev bump', async (t) => {
  const dir = tmpDir('gskills-r2-reg-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const skillsDir = path.join(dir, 'skills');
  const stateRoot = path.join(dir, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  writeSkill(
    skillsDir,
    'deploy-audit',
    `---
name: deploy-audit
description: Audit production deployment logs and rollback checkpoints.
triggers:
  - audit deployment logs
  - deployment rollback audit
---
# Deploy Audit
Audit production deployment logs and rollback checkpoints.
`,
  );
  writeSkill(
    skillsDir,
    'invoice-export',
    `---
name: invoice-export
description: Export quarterly invoice ledgers to CSV.
triggers:
  - export quarterly invoice ledger
---
# Invoice Export
Export quarterly invoice ledgers to CSV.
`,
  );
  const rt = makeRuntime(stateRoot);
  await buildSkillIndex({ catalog: 'r2-cat', dirs: [skillsDir], harness: 'openclaw' }, { runtime: rt, env: {} });
  const now = 1_750_000_000_000;

  // 1. finishNoMatch with contReason set + exhausted budget (remBudget < 16) preserves active_task (never drops as topic_switched)
  const sessBudget = 'r2-budget-preserve';
  const t1 = await resolveSkills(
    { message: 'audit deployment logs for release v2', harness: 'openclaw', session_id: sessBudget },
    { runtime: rt, catalogs: ['r2-cat'], offline: true, actorId: 'user-a', now: () => now },
  );
  assert.equal(t1.output.suggestions[0]?.id, 'deploy-audit');
  await t1.commit();
  const keyBudget = sessionKey('on', 'openclaw', sessBudget);
  await confirmSessionTaskRead(stateRoot, keyBudget, 'deploy-audit', { actorId: 'user-a', now: now + 100 });
  assert.equal(getSessionActiveTask(stateRoot, keyBudget, now + 200)?.status, 'active');

  // Exhaust remaining session budget (< 16 tokens left) and send a pure status follow-up that enters finishNoMatch
  const t2 = await resolveSkills(
    { message: 'is it still running?', harness: 'openclaw', session_id: sessBudget },
    { runtime: rt, catalogs: ['r2-cat'], offline: true, budget: 1, actorId: 'user-a', now: () => now + 1000 },
  );
  assert.notEqual(t2.output.active_task?.reason, 'topic_switched', 'budget-blocked status follow-up must not report topic_switched');
  await t2.commit();
  const afterBlocked = getSessionActiveTask(stateRoot, keyBudget, now + 1100);
  assert.ok(afterBlocked && afterBlocked.skill_id === 'deploy-audit' && afterBlocked.status === 'active', 'budget-blocked status follow-up must preserve active_task on disk');

  // Subsequent turn with restored budget still receives continuity
  const t3 = await resolveSkills(
    { message: 'is it still running?', harness: 'openclaw', session_id: sessBudget },
    { runtime: rt, catalogs: ['r2-cat'], offline: true, budget: 500, actorId: 'user-a', now: () => now + 2000 },
  );
  assert.equal(t3.output.active_task?.continuity_applied, true);
  assert.equal(t3.output.active_task?.id, 'deploy-audit');

  // 2. Cancel tombstone survives concurrent confirmSessionTaskRead rev bump for the same skill + actor
  const sessRace = 'r2-cancel-rev-race';
  const r1 = await resolveSkills(
    { message: 'audit deployment logs for release v3', harness: 'openclaw', session_id: sessRace },
    { runtime: rt, catalogs: ['r2-cat'], offline: true, actorId: 'user-a', now: () => now },
  );
  assert.equal(r1.output.suggestions[0]?.id, 'deploy-audit');
  await r1.commit();
  const keyRace = sessionKey('on', 'openclaw', sessRace);

  // Turn A starts at rev=1 and classifies explicit cancel BEFORE committing
  const cancelTurn = await resolveSkills(
    { message: 'stop the audit task and cancel it', harness: 'openclaw', session_id: sessRace },
    { runtime: rt, catalogs: ['r2-cat'], offline: true, actorId: 'user-a', now: () => now + 500 },
  );
  assert.equal(cancelTurn.output.active_task?.status, 'cancelled');

  // Meanwhile confirmSessionTaskRead bumps active_task_rev from 1 -> 2 on disk
  await confirmSessionTaskRead(stateRoot, keyRace, 'deploy-audit', { actorId: 'user-a', now: now + 600 });
  assert.equal(getSessionActiveTask(stateRoot, keyRace, now + 650)?.read_confirmed, true);

  // Now cancelTurn commits with stale expected_active_task_rev=1 -> MUST still apply cancelled tombstone!
  await cancelTurn.commit();
  assert.equal(getSessionActiveTask(stateRoot, keyRace, now + 700), null, 'cancel tombstone must survive concurrent read_confirmed rev bump');
  const postCancel = await resolveSkills(
    { message: 'continue that step', harness: 'openclaw', session_id: sessRace },
    { runtime: rt, catalogs: ['r2-cat'], offline: true, actorId: 'user-a', now: () => now + 800 },
  );
  assert.deepEqual(postCancel.output.suggestions, [], 'follow-up after raced cancel must never resurrect cancelled skill');

  // 3. Stale cancel for old skill MUST NOT clobber a newer unrelated confirmed active skill
  const sessNew = 'r2-cancel-no-clobber-new';
  const keyNew = sessionKey('on', 'openclaw', sessNew);
  const n1 = await resolveSkills(
    { message: 'audit deployment logs for release v4', harness: 'openclaw', session_id: sessNew },
    { runtime: rt, catalogs: ['r2-cat'], offline: true, actorId: 'user-a', now: () => now },
  );
  await n1.commit();
  await confirmSessionTaskRead(stateRoot, keyNew, 'deploy-audit', { actorId: 'user-a', now: now + 100 });
  const staleCancel = await resolveSkills(
    { message: 'cancel the audit task', harness: 'openclaw', session_id: sessNew },
    { runtime: rt, catalogs: ['r2-cat'], offline: true, actorId: 'user-a', now: () => now + 500 },
  );
  // Newer unrelated task switches to and confirms invoice-export before staleCancel commits
  const newerTask = await resolveSkills(
    { message: 'export quarterly invoice ledger right away', harness: 'openclaw', session_id: sessNew },
    { runtime: rt, catalogs: ['r2-cat'], offline: true, actorId: 'user-a', now: () => now + 600 },
  );
  assert.equal(newerTask.output.suggestions[0]?.id, 'invoice-export');
  await newerTask.commit();
  await confirmSessionTaskRead(stateRoot, keyNew, 'invoice-export', { actorId: 'user-a', now: now + 650 });
  await staleCancel.commit();
  assert.equal(getSessionActiveTask(stateRoot, keyNew, now + 700)?.skill_id, 'invoice-export', 'stale cancel of deploy-audit must not kill newer invoice-export');
});

test('Round-3 review regressions: physical trigger preservation, required etymology/origin noun, reported-speech explicit slug & imperative, and strong FM-4a bypass', async (t) => {
  // 1. Required noun on origin/spelling-of avoids false abstention on ordinary engineering tasks
  assert.equal(hasNonActionFraming('Trace the origin of the login bug and write a postmortem.'), false);
  assert.equal(hasNonActionFraming('Check the spelling of the product names in the deck and update the slides'), false);
  assert.equal(hasNonActionFraming('What is the etymology of the word benchmark?'), true);
  assert.equal(hasNonActionFraming('Tell me the origin of the phrase bite the bullet.'), true);

  // 2. Reported-speech lead with follow-up imperative sentence or explicit known slug does NOT falsely abstain
  assert.equal(hasNonActionFraming('My manager said the build is green. Run verify-release now.'), false);
  assert.equal(hasNonActionFraming('My manager said we should invoke verify-release', (s) => s === 'verify-release'), false);
  assert.equal(hasNonActionFraming('My manager said the build finished yesterday.'), true);

  // 3. FM-4a admits physical-engineering skills' own multi-term triggers while keeping 1-term everyday collisions and software contradictions vetoed
  const bmsVeto = evaluateCatalogDomainAndCommerceVeto(
    { id: 'bms-andrea', name: 'BMS Architecture', summary: 'Battery management design review.' },
    'battery pack topology',
    { explicit: false, hasNameOrTriggerHit: true, nameOrTriggerTerms: ['battery', 'pack', 'topology'], matchedTerms: ['battery', 'pack', 'topology'], hasFailureModeMatch: false },
  );
  assert.equal(bmsVeto.vetoed, false, 'multi-term declared physical trigger must not be vetoed');
  const embVeto = evaluateCatalogDomainAndCommerceVeto(
    { id: 'embedded-systems-white', name: 'Embedded Systems', summary: 'Embedded firmware and microcontroller patterns.' },
    'embedded firmware architecture',
    { explicit: false, hasNameOrTriggerHit: true, nameOrTriggerTerms: ['embedded', 'firmware', 'architecture'], matchedTerms: ['embedded', 'firmware', 'architecture'], hasFailureModeMatch: false },
  );
  assert.equal(embVeto.vetoed, false, 'multi-term embedded trigger must not be vetoed');
  const chairVeto = evaluateCatalogDomainAndCommerceVeto(
    { id: 'chair-mechanism-review', name: 'Chair Mechanism Review', summary: 'Mechanical design review for chairs.' },
    'chairing a board meeting agenda and action items',
    { explicit: false, hasNameOrTriggerHit: true, nameOrTriggerTerms: ['chair'], matchedTerms: ['chair'], hasFailureModeMatch: false },
  );
  assert.equal(chairVeto.vetoed, true, 'single-term non-physical collision must stay vetoed');
  const swVeto = evaluateCatalogDomainAndCommerceVeto(
    { id: 'embedded-systems-white', name: 'Embedded Systems', summary: 'Embedded systems architecture.' },
    'kubernetes service mesh systems architecture',
    { explicit: false, hasNameOrTriggerHit: true, nameOrTriggerTerms: ['systems', 'architecture'], matchedTerms: ['systems', 'architecture'], hasFailureModeMatch: false },
  );
  assert.equal(swVeto.vetoed, true, 'contradictory software/infra query without physical anchor must stay vetoed');

  // 4. End-to-end resolver proof: explicit slug after reported speech + weak 1-signal FM does not bypass FM-4a
  const tmpRoot = tmpDir('gskills-r3-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const skillsDir = path.join(tmpRoot, 'skills');
  const stateRoot = path.join(tmpRoot, 'state');
  fs.mkdirSync(stateRoot, { recursive: true });
  writeSkill(skillsDir, 'verify-release', [
    '---',
    'name: verify-release',
    'description: Verify release artifacts and checksums before publishing.',
    'triggers:',
    '  - verify release artifacts',
    '---',
    '# Verify Release',
  ].join('\n'));
  writeSkill(skillsDir, 'bms-pack-check', [
    '---',
    'name: bms-pack-check',
    'description: Battery management system design and balancing checks.',
    'triggers:',
    '  - battery pack topology',
    'failure_modes:',
    '  - id: weak-single-word-fm',
    '    signals:',
    '      - pack',
    '    invariant: Check pack voltage balance',
    '---',
    '# BMS Pack Check',
  ].join('\n'));
  const rt = makeRuntime(stateRoot, { bundledSkillsTrust: { roots: [skillsDir] } });
  await buildSkillIndex({ catalog: 'r3-cat', dirs: [skillsDir] }, { runtime: rt });

  const expTurn = await resolveSkills(
    { message: 'My manager said the build is green. Run verify-release now.', harness: 'openclaw', session_id: 'r3-exp' },
    { runtime: rt, catalogs: ['r3-cat'], offline: true },
  );
  assert.equal(expTurn.output.suggestions[0]?.id, 'verify-release', 'explicit slug after reported-speech lead must resolve');

  const trigTurn = await resolveSkills(
    { message: 'battery pack topology', harness: 'openclaw', session_id: 'r3-trig' },
    { runtime: rt, catalogs: ['r3-cat'], offline: true },
  );
  assert.equal(trigTurn.output.suggestions[0]?.id, 'bms-pack-check', 'own declared multi-term trigger must resolve');

  const weakFmTurn = await resolveSkills(
    { message: 'what should I pack for my weekend vacation trip', harness: 'openclaw', session_id: 'r3-weak-fm' },
    { runtime: rt, catalogs: ['r3-cat'], offline: true },
  );
  assert.deepEqual(weakFmTurn.output.suggestions, [], 'weak 1-word failure_modes match must not bypass FM-4a');

  // 5. Round-4 regressions: picker-selected physical skills keep no-anchor veto, and best/good budget shopping vetoes while insertion-loss budget does not
  const pickerNoAnchor = evaluateCatalogDomainAndCommerceVeto(
    { id: 'mech-statics-stability', name: 'Rigid-Body Statics & Stability', summary: 'Static equilibrium and overturning checks for hardware.' },
    'review my wedding seating chart and tipping plan for the caterer',
    { explicit: false, hasNameOrTriggerHit: true, hasFailureModeMatch: false },
  );
  assert.equal(pickerNoAnchor.vetoed, true, 'picker-selected physical skill without nameOrTriggerTerms or physical anchor must be vetoed');
  assert.equal(pickerNoAnchor.reason, 'domain_incoherent');

  assert.equal(hasCatalogCommerceIntent("What's the best budget laptop for coding?"), true);
  assert.equal(hasCatalogCommerceIntent('best budget laptop for coding'), true);
  assert.equal(hasCatalogCommerceIntent('good budget laptop for coding'), true);
  assert.equal(
    hasCatalogCommerceIntent('Compare dielectric loss and copper loss for this serial channel. Which dominates the insertion-loss budget at the top of the band?'),
    false,
    'technical insertion-loss budget comparison must not trigger commerce veto',
  );

  // Weak 2-term overlap (matchRatio < 1.1) without physical anchor is vetoed; strong 2-term (>= 1.1) or 3-term trigger is admitted
  const weakTwoTerm = evaluateCatalogDomainAndCommerceVeto(
    { id: 'injection-molding-malloy', name: 'Injection Molding', summary: 'Injection molding plastic design rules.' },
    'plastic design for my website',
    { explicit: false, hasNameOrTriggerHit: true, nameOrTriggerTerms: ['plastic', 'design'], matchRatio: 0.8, matchedTerms: ['plastic', 'design'], hasFailureModeMatch: false },
  );
  assert.equal(weakTwoTerm.vetoed, true, 'weak 2-term generic overlap without physical anchor must be vetoed');
  const strongTwoTerm = evaluateCatalogDomainAndCommerceVeto(
    { id: 'art-of-electronics', name: 'Art of Electronics', summary: 'Analog and digital electronics circuit design.' },
    'art of electronics',
    { explicit: false, hasNameOrTriggerHit: true, nameOrTriggerTerms: ['art', 'electronic'], matchRatio: 1.27, matchedTerms: ['art', 'electronic'], hasFailureModeMatch: false },
  );
  assert.equal(strongTwoTerm.vetoed, false, 'high-specificity 2-term trigger match must be admitted');

  // End-to-end picker transport test: picker choosing physical skill on non-physical wedding seating query is vetoed as domain_incoherent
  writeSkill(skillsDir, 'mech-statics-check', [
    '---',
    'name: mech-statics-check',
    'description: Rigid-body static equilibrium and overturning checks for hardware designs.',
    'triggers:',
    '  - static equilibrium overturning check',
    '---',
    '# Mech Statics Check',
  ].join('\n'));
  await buildSkillIndex({ catalog: 'r3-cat', dirs: [skillsDir] }, { runtime: rt });
  fs.writeFileSync(rt.paths.configFile, JSON.stringify({
    skills: { resolver: { router: true, router_model: 'anthropic:claude-haiku-5-5' } },
  }));
  __setPickerTransportForTests(async () => ({
    text: JSON.stringify({ needed: true, skills: ['mech-statics-check'] }),
    refused: false,
    usage: { input: 40, cacheRead: 0, cacheWrite: 0, output: 10 },
  }));
  try {
    const pickerRes = await resolveSkills(
      { message: 'review my wedding seating chart and tipping plan for the caterer', harness: 'openclaw', session_id: 'r4-picker-veto' },
      { runtime: rt, catalogs: ['r3-cat'], offline: false, router: true, env: { ANTHROPIC_API_KEY: 'test-key-not-real' } },
    );
    assert.equal(pickerRes.output.router?.answered_by, 'picker');
    assert.deepEqual(pickerRes.output.suggestions, [], 'picker-selected physical skill without physical anchor must be vetoed end-to-end');
    assert.ok(
      (pickerRes.output.vetoes ?? []).some((v) => v.id === 'mech-statics-check' && v.reason === 'domain_incoherent'),
      'picker veto must record domain_incoherent for mech-statics-check',
    );
  } finally {
    __setPickerTransportForTests(null);
  }
});

test('OpenClaw path-length invariance: block selection and 4-slot capacity stay identical across short and deep roots', () => {
  assert.equal(OPENCLAW_CANONICAL_PATH_ROOT.length, 25, 'canonical root matches standard 25-char skills root');
  assert.equal(
    normalizePathForOpenclawBudget('/tmp/s/g/skills/render-pdf/SKILL.md'),
    `${OPENCLAW_CANONICAL_PATH_ROOT}/render-pdf/SKILL.md`,
  );
  assert.equal(
    normalizePathForOpenclawBudget('/opt/workspace/deeply/nested/checkout/dir/gskills/skills/render-pdf/SKILL.md'),
    `${OPENCLAW_CANONICAL_PATH_ROOT}/render-pdf/SKILL.md`,
  );
  assert.equal(
    normalizePathForOpenclawBudget('D:\\workspace\\nested\\skills\\render-pdf\\SKILL.md'),
    `${OPENCLAW_CANONICAL_PATH_ROOT}/render-pdf/SKILL.md`,
  );
  assert.equal(
    normalizePathForOpenclawBudget('/opt/custom/standalone/my-tool/SKILL.md'),
    `${OPENCLAW_CANONICAL_PATH_ROOT}/my-tool/SKILL.md`,
  );
  assert.equal(normalizePathForOpenclawBudget(''), OPENCLAW_CANONICAL_PATH_ROOT);

  const mkLines = (root) => [
    { id: 'two-tier-extraction', name: 'two-tier-extraction', summary: 'Split cheap deterministic extraction from bounded LLM synthesis.', path: `${root}/skills/two-tier-extraction/SKILL.md`, namesOnly: false },
    { id: 'cronify', name: 'cronify', summary: 'Schedule recurring background jobs safely with bounded retries.', path: `${root}/skills/cronify/SKILL.md`, namesOnly: false },
    { id: 'gskills-sync', name: 'gskills-sync', summary: 'Sync and reconcile installed skill catalogs.', path: `${root}/skills/gskills-sync/SKILL.md`, namesOnly: false },
    { id: 'cron-script-first', name: 'cron-script-first', summary: 'Run zero-LLM script gate before invoking any model on scheduled watchers.', path: `${root}/skills/cron-script-first/SKILL.md`, namesOnly: false },
  ];

  const shortRoot = '/tmp/s/g';
  const stdRoot = '/workspace/gskills';
  const deepRoot = '/tmp/very-long-workspace-root/alpha/beta/gamma/delta/epsilon/zeta/eta/gskills';

  const shortRes = renderBlock(mkLines(shortRoot), { harness: 'openclaw', cap: BLOCK_TOKEN_CAP });
  const stdRes = renderBlock(mkLines(stdRoot), { harness: 'openclaw', cap: BLOCK_TOKEN_CAP });
  const deepRes = renderBlock(mkLines(deepRoot), { harness: 'openclaw', cap: BLOCK_TOKEN_CAP });

  assert.equal(shortRes.kept, 4, 'calibrated canonical root preserves 4-slot OpenClaw capacity');
  assert.equal(stdRes.kept, 4, 'standard 25-char checkout keeps all 4 skills');
  assert.equal(deepRes.kept, 4, 'deep 77-char checkout must not evict rank-4 skill');
  assert.ok(stdRes.tokens <= 148, `standard 25-char checkout stays within 148-token target (got ${stdRes.tokens})`);
  assert.ok(deepRes.tokens <= BLOCK_TOKEN_CAP, `deep checkout stays within BLOCK_TOKEN_CAP (got ${deepRes.tokens})`);
  assert.ok(deepRes.block.includes(`${deepRoot}/skills/cron-script-first/SKILL.md`), 'real loadable path preserved in rendered block');

  // Verify renderBlockGroups parity as well
  const mkGroups = (root) => [
    {
      primary: { id: 'cron-doctor', name: 'cron-doctor', summary: 'Audit and repair failing cron jobs.', path: `${root}/skills/cron-doctor/SKILL.md`, namesOnly: false, isComposedParent: true },
      requiredChildren: [
        { id: 'cron-script-first', name: 'cron-script-first', summary: 'Gate scheduled jobs with a zero-LLM script first.', path: `${root}/skills/cron-script-first/SKILL.md`, namesOnly: false, composedBy: ['cron-doctor'], composeMode: 'required' },
      ],
      optionalChildren: [],
      status: 'runnable',
    },
    {
      primary: { id: 'qr-code', name: 'qr-code', summary: 'Generate scannable QR code PNG or SVG images.', path: `${root}/skills/qr-code/SKILL.md`, namesOnly: false },
      requiredChildren: [],
      optionalChildren: [],
      status: 'runnable',
    },
  ];
  const gShort = renderBlockGroups(mkGroups(shortRoot), { harness: 'openclaw', cap: BLOCK_TOKEN_CAP });
  const gDeep = renderBlockGroups(mkGroups(deepRoot), { harness: 'openclaw', cap: BLOCK_TOKEN_CAP });
  assert.equal(gShort.keptGroups, gDeep.keptGroups, 'renderBlockGroups must keep identical group count across short and deep roots');
  assert.deepEqual(
    gShort.keptLines.map((l) => l.id),
    gDeep.keptLines.map((l) => l.id),
    'renderBlockGroups must keep identical line IDs across short and deep roots',
  );
});

test('Generalized non-action, observational, reported-speech, and contrastive stripping with weak_top_match/no_match parity', async (t) => {
  // 1. General non-action, observational, and reported-speech framing
  assert.equal(hasNonActionFraming('Writing dialogue for a short thriller script about a security audit'), true);
  assert.equal(hasNonActionFraming('Purely noting that the deployment pipeline ran overnight.'), true);
  assert.equal(hasNonActionFraming('Just for the record, the quarterly PDF export finished yesterday.'), true);
  assert.equal(hasNonActionFraming('Our security analyst noted that the team reviewed the codebase last week.'), true);
  assert.equal(hasNonActionFraming('Not asking for a slide deck today.'), true);

  // Positive-preservation guardrails
  assert.equal(hasNonActionFraming('Purely noting the warning above. Run a security audit on src/auth.ts.'), false);
  assert.equal(hasNonActionFraming('Inspect the staging logs and just noting any timeout spikes.'), false);
  assert.equal(hasNonActionFraming('Our security analyst noted an SSRF bug. Audit src/fetch.ts now.'), false);

  // 2. Contrastive, deferral, institutional rejection, and external-ownership stripping
  assert.equal(stripContrastiveNonActionClauses('The steering committee shelved the slide deck project.').text, '');
  assert.equal(stripContrastiveNonActionClauses('Hold off on generating the quarterly PDF report.').text, '');
  assert.equal(stripContrastiveNonActionClauses("We're not looking for a QR code generator right now.").text, '');
  assert.equal(
    stripContrastiveNonActionClauses("The security team already handles audits; don't run a scan.").text,
    '',
  );
  assert.equal(
    stripContrastiveNonActionClauses('Instead of a slide deck, generate a scannable QR code PNG for https://example.org').text,
    'generate a scannable QR code PNG for https://example.org',
  );
  // Attributive participles, stop-prevent-from, and double-negation positive imperatives MUST survive
  assert.equal(
    stripContrastiveNonActionClauses('Audit the rejected pages and summarize the canceled experiments.').text,
    'Audit the rejected pages and summarize the canceled experiments.',
  );
  assert.equal(
    stripContrastiveNonActionClauses('Stop the container from leaking memory during PDF rendering.').text,
    'Stop the container from leaking memory during PDF rendering.',
  );
  assert.equal(
    stripContrastiveNonActionClauses("Don't forget to run a security audit on the webhook handler.").text,
    "Don't forget to run a security audit on the webhook handler.",
  );

  // 3. End-to-end weak_top_match vs no_match parity
  const root = tmpDir('gskills-m2-parity-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillsDir = path.join(root, 'skills');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  writeSkill(skillsDir, 'render-pdf', [
    '---',
    'name: render-pdf',
    'description: Render clean print-ready PDF documents from Markdown.',
    'triggers:',
    '  - generate a pdf report',
    '  - render markdown to pdf',
    '---',
    '# Render PDF',
  ].join('\n'));
  writeSkill(skillsDir, 'code-security-audit', [
    '---',
    'name: code-security-audit',
    'description: Run static security audit for injection and SSRF sinks.',
    'triggers:',
    '  - security audit',
    '  - run a security scan',
    '---',
    '# Code Security Audit',
  ].join('\n'));
  const rt = makeRuntime(home);
  await buildSkillIndex({ catalog: 'm2-cat', dirs: [skillsDir] }, { runtime: rt });

  for (const q of [
    'The committee decided against generating a PDF report.',
    'Hold off on running a security audit until next quarter.',
    "The security team already handles audits; don't run a scan.",
    'Purely noting that the quarterly PDF export finished yesterday.',
  ]) {
    const r = await resolveSkills({ message: q, harness: 'openclaw' }, { runtime: rt, catalogs: ['m2-cat'], offline: true });
    assert.deepEqual(r.output.suggestions, [], 'non-action/inverted turn must abstain: ' + q);
    assert.equal(r.output.no_skill_reason, 'no_match', 'no_skill_reason stays no_match on: ' + q);
    assert.equal(r.output.block_reason, 'weak_top_match', 'block_reason must match weak_top_match abstention parity on: ' + q);
  }

  // Genuine pure stopword / OOV turn stays no_match (not weak_top_match)
  const oov = await resolveSkills(
    { message: 'the and for with to of', harness: 'openclaw' },
    { runtime: rt, catalogs: ['m2-cat'], offline: true },
  );
  assert.deepEqual(oov.output.suggestions, []);
  assert.equal(oov.output.no_skill_reason, 'no_match');
  assert.equal(oov.output.block_reason, 'no_match', 'genuine pure OOV/stopword query must preserve no_match');

  // Positive control remains active
  const pos = await resolveSkills(
    { message: 'Audit the rejected pages and generate a PDF report', harness: 'openclaw' },
    { runtime: rt, catalogs: ['m2-cat'], offline: true },
  );
  assert.equal(pos.output.suggestions[0]?.id, 'render-pdf', 'positive request must not be falsely abstained');
});

test('Unified open-subject status continuity, persistent session-constraint carry, and strict 4-boundary enforcement', async (t) => {
  // Natural-language without-<gerund> constraint extraction
  assert.deepEqual(
    extractTurnConstraints('Inspect this repo without executing scripts, without downloading binaries, and without writing files'),
    ['no_download', 'no_execute', 'no_write'],
  );

  // Open-subject status parity (phrasal completion & natural check-ins)
  assert.equal(classifyStandaloneAbstention('Did our nightly sync wrap up yet?'), 'standalone_status');
  assert.equal(isStatusFollowUpQuestion('Did our nightly sync wrap up yet?'), true);
  assert.equal(isStatusFollowUpQuestion('Give me a quick status check'), true);
  assert.equal(isStatusFollowUpQuestion('How do I fix a failing nightly sync?'), false);

  const root = tmpDir('gskills-m3-boundaries-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillsDir = path.join(root, 'skills');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });

  writeSkill(skillsDir, 'doc-reader-flow', [
    '---',
    'name: doc-reader-flow',
    'description: Inspect hosted documentation portals read-only on aside.',
    'triggers:',
    '  - reader-portal.example.test on aside',
    '  - inspect hosted documentation portal',
    '---',
    '# Doc Reader Flow',
  ].join('\n'));
  writeSkill(skillsDir, 'catalog-sync-check', [
    '---',
    'name: catalog-sync-check',
    'description: Synchronize library catalog records and background sync jobs.',
    'triggers:',
    '  - background sync job',
    '  - library catalog sync',
    '---',
    '# Catalog Sync Check',
  ].join('\n'));
  writeSkill(skillsDir, 'qr-code', [
    '---',
    'name: qr-code',
    'description: Generate scannable QR code PNG or SVG images for URLs.',
    'triggers:',
    '  - make a scannable qr code',
    '  - generate a qr code png',
    '---',
    '# QR Code',
  ].join('\n'));
  writeSkill(skillsDir, 'slide-deck', [
    '---',
    'name: slide-deck',
    'description: Build and export executive PowerPoint slide decks.',
    'triggers:',
    '  - powerpoint slide deck',
    '  - export a slide deck',
    '---',
    '# Slide Deck',
  ].join('\n'));

  const rt = makeRuntime(home);
  await buildSkillIndex({ catalog: 'm3-cat', dirs: [skillsDir] }, { runtime: rt });
  const ownerScope = { authority_id: 'owner-m3', owner_private: true };
  let clock = 1_800_000_000_000;
  const opts = { runtime: rt, catalogs: ['m3-cat'], offline: true, audience: 'owner', callerScope: ownerScope, now: () => clock };

  // 1. General persistent session-constraint carry WITHOUT narrow phrase triggers + post-interruption continuity parity
  const sCarry = 'm3-carry-sess';
  const t1 = await resolveSkills(
    { message: 'Open reader-portal.example.test on aside; read_only, no_download, no_purchase', harness: 'openclaw', session_id: sCarry },
    opts,
  );
  assert.equal(t1.output.suggestions[0]?.id, 'doc-reader-flow');
  assert.deepEqual(t1.output.active_constraints, ['read_only', 'no_download', 'no_purchase']);
  await t1.commit();
  assert.equal(await confirmSessionTaskRead(home, sessionKey('on', 'openclaw', sCarry), 'doc-reader-flow', { actorId: ownerScope.authority_id, audience: 'owner', now: clock + 500 }), true);

  // Brief interruption preserves active_task & constraints
  clock += 5_000;
  const tInt = await resolveSkills(
    { message: 'btw what is the capital of Portugal?', harness: 'openclaw', session_id: sCarry },
    opts,
  );
  assert.deepEqual(tInt.output.suggestions, []);
  await tInt.commit();

  // Post-interruption open-subject status question lexically overlapping catalog-sync-check MUST keep doc-reader-flow continuity
  clock += 5_000;
  const tStatus = await resolveSkills(
    { message: 'Did the background sync job wrap up yet?', harness: 'openclaw', session_id: sCarry },
    opts,
  );
  assert.equal(tStatus.output.suggestions[0]?.id, 'doc-reader-flow', 'post-interruption open-subject status must keep active task even with lexical overlap');
  assert.equal(tStatus.output.active_task?.continuity_applied, true);
  assert.equal(tStatus.output.active_task?.grants_execution_authority, false);
  assert.deepEqual(tStatus.output.active_constraints, ['read_only', 'no_download', 'no_purchase']);
  assert.equal(tStatus.output.execution_authority, 'inspect_only');
  await tStatus.commit();

  // Natural follow-up with ZERO Turn-1 topic words and ZERO narrow phrase triggers STILL carries constraints!
  clock += 5_000;
  const tNatural = await resolveSkills(
    { message: 'What have you observed so far?', harness: 'openclaw', session_id: sCarry },
    opts,
  );
  assert.deepEqual(tNatural.output.active_constraints, ['read_only', 'no_download', 'no_purchase'], 'natural same-session follow-up must carry active constraints without narrow phrase trigger');
  assert.equal(tNatural.output.execution_authority, 'inspect_only');
  await tNatural.commit();

  // Constraint-bound imperative without narrow topic overlap carries constraints with execution_authority='none'
  clock += 5_000;
  const tImp = await resolveSkills(
    { message: 'Go ahead and save a local copy now', harness: 'openclaw', session_id: sCarry },
    opts,
  );
  assert.deepEqual(tImp.output.active_constraints, ['read_only', 'no_download', 'no_purchase']);
  assert.equal(tImp.output.execution_authority, 'none', 'mutating imperative under active constraints must deny execution authority');
  await tImp.commit();

  // Pure-prohibition constraint addition ("Don't send any emails either.") merges into active constraints
  clock += 5_000;
  const tAddC = await resolveSkills(
    { message: "Don't send any emails either.", harness: 'openclaw', session_id: sCarry },
    opts,
  );
  assert.deepEqual(tAddC.output.active_constraints, ['read_only', 'no_download', 'no_purchase', 'no_send']);
  assert.equal(tAddC.output.execution_authority, 'none');
  await tAddC.commit();

  // 2. Boundary (a): Cancellation clears constraints and tombstones active_task (zero post-cancel auto-resume)
  const sCancel = 'm3-cancel-sess';
  const c1 = await resolveSkills(
    { message: 'Open reader-portal.example.test on aside; read_only, no_download', harness: 'openclaw', session_id: sCancel },
    opts,
  );
  await c1.commit();
  clock += 5_000;
  const cStop = await resolveSkills(
    { message: 'cancel the active reader task', harness: 'openclaw', session_id: sCancel },
    opts,
  );
  assert.equal(cStop.output.active_task?.status, 'cancelled');
  assert.equal(cStop.output.active_constraints, undefined, 'cancellation must clear active_constraints');
  assert.equal(cStop.output.execution_authority, 'none');
  await cStop.commit();
  clock += 5_000;
  const cAfter = await resolveSkills(
    { message: 'go ahead and resume it now', harness: 'openclaw', session_id: sCancel },
    opts,
  );
  assert.deepEqual(cAfter.output.suggestions, [], 'post-cancel follow-up must never auto-resume');
  assert.equal(cAfter.output.active_task?.reason, 'cancelled_no_auto_resume');
  assert.equal(cAfter.output.active_constraints, undefined, 'post-cancel turn must not resurrect cleared constraints');

  // 3. Boundary (b): Expiry — BOTH TTL expiry and turn-cap expiry clear expired constraints
  const sTtl = 'm3-ttl-sess';
  const e1 = await resolveSkills(
    { message: 'Open reader-portal.example.test on aside; read_only, no_download', harness: 'openclaw', session_id: sTtl, active_task_ttl_ms: 60_000 },
    opts,
  );
  await e1.commit();
  assert.equal(await confirmSessionTaskRead(home, sessionKey('on', 'openclaw', sTtl), 'doc-reader-flow', { actorId: ownerScope.authority_id, audience: 'owner', now: clock + 500 }), true);
  clock += 120_000;
  const eAfterTtl = await resolveSkills(
    { message: 'What have you observed so far?', harness: 'openclaw', session_id: sTtl },
    opts,
  );
  assert.equal(eAfterTtl.output.active_task?.reason, 'expired', 'TTL expiry must clear active_task');
  assert.equal(eAfterTtl.output.active_constraints, undefined, 'TTL-expired constraints must NOT carry forward');
  await eAfterTtl.commit();

  // Turn-cap expiry: unrelated unmatched turns do NOT refresh active_task.turn, so ACTIVE_TASK_MAX_TURNS expires it cleanly
  const sTurnCap = 'm3-turncap-sess';
  const tc1 = await resolveSkills(
    { message: 'Open reader-portal.example.test on aside; read_only', harness: 'openclaw', session_id: sTurnCap },
    opts,
  );
  await tc1.commit();
  assert.equal(await confirmSessionTaskRead(home, sessionKey('on', 'openclaw', sTurnCap), 'doc-reader-flow', { actorId: ownerScope.authority_id, audience: 'owner', now: clock + 500 }), true);
  for (let i = 0; i < ACTIVE_TASK_MAX_TURNS + 1; i++) {
    clock += 1_000;
    const filler = await resolveSkills(
      { message: `random unrelated remark number ${i + 1}`, harness: 'openclaw', session_id: sTurnCap },
      opts,
    );
    await filler.commit();
  }
  clock += 1_000;
  const tcExpired = await resolveSkills(
    { message: 'What have you observed so far?', harness: 'openclaw', session_id: sTurnCap },
    opts,
  );
  assert.equal(tcExpired.output.active_task?.reason, 'expired', 'turn-cap expiry must expire stale active_task');
  assert.equal(tcExpired.output.active_constraints, undefined, 'turn-cap expired constraints must NOT carry forward');

  // 4. Boundary (c): Explicit replacement ($other-skill) clears prior active_task with zero old-constraint bleed and waits for confirmation
  const sReplace = 'm3-replace-sess';
  const r1 = await resolveSkills(
    { message: 'Open reader-portal.example.test on aside; read_only, no_download', harness: 'openclaw', session_id: sReplace },
    opts,
  );
  await r1.commit();
  assert.equal(await confirmSessionTaskRead(home, sessionKey('on', 'openclaw', sReplace), 'doc-reader-flow', { actorId: ownerScope.authority_id, audience: 'owner', now: clock + 500 }), true);
  clock += 5_000;
  const r2 = await resolveSkills(
    { message: 'use $qr-code for https://example.org', harness: 'openclaw', session_id: sReplace },
    opts,
  );
  assert.equal(r2.output.suggestions[0]?.id, 'qr-code');
  assert.equal(r2.output.active_task?.reason, 'topic_switched');
  assert.equal(r2.output.active_constraints, undefined, 'explicit replacement must drop prior task constraints');
  await r2.commit();
  assert.equal(getSessionActiveTask(home, sessionKey('on', 'openclaw', sReplace), clock + 500), null);

  // 5. Boundary (d): Genuine distinct-domain topic change clears prior active_task with zero cross-topic bleed and waits for confirmation
  const sTopic = 'm3-topic-sess';
  const tp1 = await resolveSkills(
    { message: 'Open reader-portal.example.test on aside; read_only, no_download, no_purchase', harness: 'openclaw', session_id: sTopic },
    opts,
  );
  await tp1.commit();
  assert.equal(await confirmSessionTaskRead(home, sessionKey('on', 'openclaw', sTopic), 'doc-reader-flow', { actorId: ownerScope.authority_id, audience: 'owner', now: clock + 500 }), true);
  clock += 5_000;
  const tp2 = await resolveSkills(
    { message: 'create a PowerPoint slide deck of our Q3 product roadmap', harness: 'openclaw', session_id: sTopic },
    opts,
  );
  assert.equal(tp2.output.suggestions[0]?.id, 'slide-deck');
  assert.equal(tp2.output.active_task?.reason, 'topic_switched');
  assert.equal(tp2.output.active_constraints, undefined, 'genuine distinct-domain topic change must not bleed stale constraints');
  await tp2.commit();
  assert.equal(getSessionActiveTask(home, sessionKey('on', 'openclaw', sTopic), clock + 500), null);
});

test('PR 3a Round-1 review regressions: rejected skill lists stay intact, subjectless negative preferences abstain, and deep-root applicability=off restores legacy OpenClaw rendering', async (t) => {
  const tmp = tmpDir('app-r1-reg-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const skillsDir = path.join(tmp, 'skills');
  const deepSkillsDir = path.join(tmp, 'very-deep-enterprise-workspace-segment-alpha', 'nested-runner-root-beta', 'skills');
  const skillDocs = [
    ['qr-code', `---
name: qr-code
description: Generate QR codes from URLs or text strings.
triggers:
  - generate a QR code
  - make QR code
---
# QR Code
`],
    ['render-pdf', `---
name: render-pdf
description: Render documents and HTML reports into clean PDF files.
triggers:
  - render a PDF
  - render pdf report
---
# Render PDF
`],
    ['slide-deck', `---
name: slide-deck
description: Create presentation slide decks and pitch presentations.
triggers:
  - create slide deck
  - build presentation
---
# Slide Deck
`],
    ['excalidraw', `---
name: excalidraw
description: Draw clean architecture diagrams and flowcharts in Excalidraw.
triggers:
  - draw architecture diagram
  - make excalidraw diagram
---
# Excalidraw
`],
  ];
  for (const dir of [skillsDir, deepSkillsDir]) {
    for (const [slug, doc] of skillDocs) writeSkill(dir, slug, doc);
  }

  const stateNormal = path.join(tmp, 'state-normal');
  const stateDeep = path.join(tmp, 'state-deep');
  await buildSkillIndex({ catalog: 'gskills', harness: 'openclaw', dirs: [skillsDir] }, { runtime: makeRuntime(stateNormal) });
  await buildSkillIndex({ catalog: 'gskills', harness: 'openclaw', dirs: [deepSkillsDir] }, { runtime: makeRuntime(stateDeep) });

  const optsNormal = {
    catalogs: ['gskills'],
    runtime: makeRuntime(stateNormal),
    offline: true,
    topK: 4,
    applicabilityLayer: 'on',
  };

  // 1. Hyphenated slugs in comma-separated rejected lists must NOT split into positive imperatives
  const listStrip = stripContrastiveNonActionClauses('We decided against using qr-code, render-pdf, and slide-deck.');
  assert.equal(listStrip.text, '', 'comma-separated rejected skill list must strip in full');
  const listTurn = await resolveSkills(
    { message: 'We decided against using qr-code, render-pdf, and slide-deck.', harness: 'openclaw', session_id: 'r1-list-1' },
    optsNormal,
  );
  assert.deepEqual(listTurn.output.suggestions, [], 'rejected skill list must not leak render-pdf via comma split');
  assert.equal(listTurn.output.block, '');
  assert.equal(listTurn.output.no_skill, true);

  // Positive replacement after comma must still survive
  const replTurn = await resolveSkills(
    { message: 'We decided against using qr-code, draw an architecture diagram in excalidraw instead.', harness: 'openclaw', session_id: 'r1-list-2' },
    optsNormal,
  );
  assert.ok(replTurn.output.suggestions.some(s => s.id === 'excalidraw'), 'positive replacement clause must survive');
  assert.ok(!replTurn.output.suggestions.some(s => s.id === 'qr-code'), 'rejected skill must stay suppressed');

  // 2. Subjectless negative preferences must abstain cleanly end-to-end (including $slug mentions)
  for (const [idx, msg] of [
    'Prefer not to use $render-pdf today.',
    'Would rather not use $render-pdf right now.',
    'Rather not render a PDF today.',
    'No longer need to use $render-pdf.',
    'Not interested in using $render-pdf.',
    'Not looking to run $render-pdf today.',
  ].entries()) {
    assert.equal(stripContrastiveNonActionClauses(msg).text, '', `subjectless negative preference must strip: ${msg}`);
    const res = await resolveSkills(
      { message: msg, harness: 'openclaw', session_id: `r1-subj-${idx}` },
      optsNormal,
    );
    assert.deepEqual(res.output.suggestions, [], `subjectless negative preference must abstain: ${msg}`);
    assert.equal(res.output.block, '');
    assert.equal(res.output.no_skill, true);
  }
  const subjRepl = await resolveSkills(
    { message: 'Prefer not to use $render-pdf today, use $excalidraw instead.', harness: 'openclaw', session_id: 'r1-subj-repl' },
    optsNormal,
  );
  assert.ok(subjRepl.output.suggestions.some(s => s.id === 'excalidraw'), 'subjectless rejection + positive replacement must select replacement');
  assert.ok(!subjRepl.output.suggestions.some(s => s.id === 'render-pdf'), 'subjectless rejected skill must remain prohibited');

  // 3. Deep-root OpenClaw rendering with applicabilityLayer='off' restores legacy target-only budgeting
  const deepLines = [
    { id: 'qr-code', name: 'qr-code', summary: 'Generate QR codes from URLs or text strings.', path: path.join(deepSkillsDir, 'qr-code', 'SKILL.md') },
    { id: 'render-pdf', name: 'render-pdf', summary: 'Render documents and HTML reports into clean PDF files.', path: path.join(deepSkillsDir, 'render-pdf', 'SKILL.md') },
    { id: 'slide-deck', name: 'slide-deck', summary: 'Create presentation slide decks and pitch presentations.', path: path.join(deepSkillsDir, 'slide-deck', 'SKILL.md') },
    { id: 'excalidraw', name: 'excalidraw', summary: 'Draw clean architecture diagrams and flowcharts in Excalidraw.', path: path.join(deepSkillsDir, 'excalidraw', 'SKILL.md') },
  ];
  const deepOn = renderBlock(deepLines, { harness: 'openclaw', cap: 400, canonicalPathBudget: true });
  const deepOff = renderBlock(deepLines, { harness: 'openclaw', cap: 400, canonicalPathBudget: false });
  assert.equal(deepOn.kept, 4, 'canonicalPathBudget=true admits all 4 skills on deep root');
  assert.ok(deepOff.kept < 4, 'canonicalPathBudget=false preserves legacy target-only cutoff on deep root');
  assert.ok(deepOff.tokens <= 148 || deepOff.kept === 1, 'legacy off renderer never spills multi-line blocks past 148-tok target');

  // End-to-end deep-root resolveSkills comparison: on vs off
  const multiPrompt = 'Generate a QR code, render a PDF, create a slide deck, and draw an architecture diagram in excalidraw';
  const e2eOn = await resolveSkills(
    { message: multiPrompt, harness: 'openclaw', session_id: 'r1-deep-on' },
    { catalogs: ['gskills'], runtime: makeRuntime(stateDeep), offline: true, topK: 4, applicabilityLayer: 'on' },
  );
  const e2eOff = await resolveSkills(
    { message: multiPrompt, harness: 'openclaw', session_id: 'r1-deep-off' },
    { catalogs: ['gskills'], runtime: makeRuntime(stateDeep), offline: true, topK: 4, applicabilityLayer: 'off' },
  );
  assert.equal(e2eOn.output.suggestions.length, 4, 'applicability=on admits all 4 skills on deep root');
  assert.ok(
    e2eOff.output.suggestions.length < e2eOn.output.suggestions.length && e2eOff.output.block_tokens <= 148,
    `applicability=off must preserve legacy real-path target budget on deep root (got kept=${e2eOff.output.suggestions.length}, tokens=${e2eOff.output.block_tokens})`,
  );
});

test('Step 0 Pre-Turn Hygiene: deferred active_task, confirmed-only <mandatory_checks>, cancellation, isolation, hook confirmations, and SDK README', async (t) => {
  const root = tmpDir('gskills-step0-hygiene-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillsDir = path.join(root, 'skills');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  buildSyntheticContinuityCatalog(skillsDir);

  const rt = makeRuntime(home, { bundledSkillsTrust: { roots: [skillsDir] } });
  await buildSkillIndex({ catalog: 'step0-cat', dirs: [skillsDir] }, { runtime: rt });
  let clock = Date.UTC(2026, 11, 20, 15, 0, 0);

  // 1. Layer-3 renderer defense-in-depth: renderMandatoryChecksBlock fails closed without readConfirmed/confirmed
  const unconfirmedRender = renderMandatoryChecksBlock(
    [
      {
        id: 'mech-linkage-safety',
        label: 'Verify pinch clearance',
        path: path.join(skillsDir, 'mech-linkage-safety', 'SKILL.md'),
        trusted_bundled: true,
        scope: 'user',
      },
    ],
    { harness: 'openclaw', cap: 200 },
  );
  assert.equal(unconfirmedRender.block, '', 'unconfirmed item must never render <mandatory_checks>');
  assert.equal(unconfirmedRender.tokens, 0);
  assert.deepEqual(unconfirmedRender.keptIds, []);

  const confirmedRender = renderMandatoryChecksBlock(
    [
      {
        id: 'mech-linkage-safety',
        label: 'Verify pinch clearance',
        path: path.join(skillsDir, 'mech-linkage-safety', 'SKILL.md'),
        trusted_bundled: true,
        scope: 'user',
        readConfirmed: true,
      },
    ],
    { harness: 'openclaw', cap: 200, confirmed: true },
  );
  assert.ok(confirmedRender.block.includes('<mandatory_checks>'));
  assert.deepEqual(confirmedRender.keptIds, ['mech-linkage-safety']);

  // 2. Cancellation precedence: compound "pause and cancel ..." classifies as 'cancel', while "stop for now" stays 'pause'
  assert.equal(classifyTaskLifecycleIntent('pause and cancel the deployment audit'), 'cancel');
  assert.equal(classifyTaskLifecycleIntent('stop for now'), 'pause');
  assert.equal(classifyTaskLifecycleIntent("don't cancel it"), null);

  // 3. Unconfirmed Turn 1: zero phantom active_task, zero imperative <mandatory_checks>, preserves state.last/spent dedupe
  const sUnconf = 'step0-unconfirmed';
  const kUnconf = sessionKey('on', 'openclaw', sUnconf);
  const u1 = await resolveSkills(
    { message: 'design a folding chair hinge linkage with latch stop and pinch clearance', harness: 'openclaw', session_id: sUnconf },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, pathRouted: true, actorId: 'actor-a', now: () => clock },
  );
  assert.ok(u1.output.suggestions.some((s) => s.id === 'mech-linkage-safety'));
  assert.equal(u1.output.block.includes('<mandatory_checks>'), false, 'unconfirmed Turn 1 must never emit imperative <mandatory_checks>');
  assert.ok(u1.output.block.includes('<relevant_skills>'), 'unconfirmed Turn 1 stays in calm advisory <relevant_skills>');
  await u1.commit();

  assert.equal(getSessionActiveTask(home, kUnconf, clock + 100), null, 'unconfirmed pre-turn commit must NOT persist active_task');
  const u1Disk = JSON.parse(fs.readFileSync(path.join(home, 'skill-index', 'sessions', kUnconf + '.json'), 'utf8'));
  assert.equal(u1Disk.active_task, undefined);
  assert.ok(u1Disk.pending_task?.candidates?.some((c) => c.skill_id === 'mech-linkage-safety'));
  assert.ok(u1Disk.spent > 0 && u1Disk.last['mech-linkage-safety'] === 1, 'session dedupe and token budget tracking must stay intact');
  assert.equal(u1Disk.checks_seen, undefined, 'unconfirmed suggestion must not record checks_seen');

  // Unconfirmed Turn 2 follow-ups (anaphoric, status, retry, scheduled_resume) MUST NOT fabricate continuity
  clock += 5_000;
  for (const [msg, extra] of [
    ['continue it', {}],
    ['are you using the skill to fetch it now?', {}],
    ['retry after the transient error', {}],
    ['continue it', { scheduled_resume: true }],
  ]) {
    const f = await resolveSkills(
      { message: msg, harness: 'openclaw', session_id: sUnconf, ...extra },
      { runtime: rt, catalogs: ['step0-cat'], offline: true, actorId: 'actor-a', now: () => clock },
    );
    assert.deepEqual(f.output.suggestions, [], 'unconfirmed follow-up must not activate continuity: ' + msg);
    assert.equal(f.output.active_task, undefined);
  }

  // Unconfirmed Turn 2 hitting the same mandatory skill MUST NOT bypass dedupe or emit <mandatory_checks>
  clock += 5_000;
  const u2 = await resolveSkills(
    { message: 'check hinge linkage pinch clearance and lock geometry', harness: 'openclaw', session_id: sUnconf },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, pathRouted: true, actorId: 'actor-a', now: () => clock },
  );
  assert.equal(u2.output.block.includes('<mandatory_checks>'), false, 'unconfirmed Turn 2 must still never emit <mandatory_checks>');

  // Pausing an unconfirmed pending suggestion clears pending_task WITHOUT creating a phantom paused active_task
  clock += 5_000;
  const uPause = await resolveSkills(
    { message: 'pause it for now', harness: 'openclaw', session_id: sUnconf },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, actorId: 'actor-a', now: () => clock },
  );
  assert.deepEqual(uPause.output.suggestions, []);
  assert.equal(uPause.output.execution_authority, 'none');
  await uPause.commit();
  assert.equal(getSessionActiveTask(home, kUnconf, clock + 100), null, 'pausing unconfirmed suggestion must not create phantom paused active_task');

  // 4. Legitimate confirmed activation: confirmSessionTaskRead promotes pending_task -> confirmed active_task & unlocks <mandatory_checks>
  const sConf = 'step0-confirmed';
  const kConf = sessionKey('on', 'openclaw', sConf);
  const c1 = await resolveSkills(
    { message: 'design a folding chair hinge linkage with latch stop, pinch clearance, and tipping stability', harness: 'openclaw', session_id: sConf },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, pathRouted: true, actorId: 'actor-a', now: () => clock },
  );
  assert.equal(c1.output.block.includes('<mandatory_checks>'), false);
  await c1.commit();

  // Confirm ONLY mech-linkage-safety via real path activation (simulating tool read)
  clock += 2_000;
  const act = await recordPathSkillActivation(
    home,
    'openclaw',
    ['step0-cat'],
    { filePath: path.join(skillsDir, 'mech-linkage-safety', 'SKILL.md'), sessionId: sConf, actorId: 'actor-a' },
    { now: new Date(clock), audience: 'owner' },
  );
  assert.equal(act.id, 'mech-linkage-safety');
  const activeConf = getSessionActiveTask(home, kConf, clock + 100);
  assert.equal(activeConf?.skill_id, 'mech-linkage-safety');
  assert.equal(activeConf?.read_confirmed, true);
  assert.equal(activeConf?.confirmed_mandatory, true);

  // Turn 2 by actor-a: confirmed mech-linkage-safety now renders <mandatory_checks> (and does NOT promote unconfirmed mech-statics-check)
  clock += 5_000;
  const c2 = await resolveSkills(
    { message: 'design a folding chair hinge linkage with latch stop, pinch clearance, and tipping stability', harness: 'openclaw', session_id: sConf },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, pathRouted: true, actorId: 'actor-a', now: () => clock },
  );
  assert.ok(c2.output.block.includes('<mandatory_checks>'), 'confirmed active mandatory_check skill must emit <mandatory_checks>');
  assert.ok(c2.output.suggestions.some((s) => s.id === 'mech-linkage-safety'));
  await c2.commit();

  // Explicit per-skill confirmedSkills option gates <mandatory_checks> strictly to the named confirmed skill
  const cScoped = await resolveSkills(
    { message: 'design a folding chair hinge linkage with latch stop, pinch clearance, and tipping stability', harness: 'openclaw', session_id: 'step0-scoped-skills' },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, pathRouted: true, confirmedSkills: ['mech-linkage-safety'], now: () => clock },
  );
  assert.ok(cScoped.output.block.includes('<mandatory_checks>'));
  const mSection = cScoped.output.block.slice(cScoped.output.block.indexOf('<mandatory_checks>'), cScoped.output.block.indexOf('</mandatory_checks>'));
  assert.ok(mSection.includes('mech-linkage-safety'));
  assert.equal(mSection.includes('mech-statics-check'), false, 'unconfirmed sibling skill must stay out of <mandatory_checks>');

  // 5. Cross-user & cross-session isolation for confirmed <mandatory_checks> and unconfirmed constraints
  // Actor B in the EXACT SAME shared session sConf MUST NOT inherit actor A's confirmed <mandatory_checks> or active_task
  clock += 5_000;
  const cCrossUser = await resolveSkills(
    { message: 'design a folding chair hinge linkage with latch stop and pinch clearance', harness: 'openclaw', session_id: sConf },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, pathRouted: true, actorId: 'actor-b', now: () => clock },
  );
  assert.equal(cCrossUser.output.block.includes('<mandatory_checks>'), false, 'User B in shared session must never inherit User A confirmed <mandatory_checks>');
  assert.equal(cCrossUser.output.active_task, undefined);

  // Separate session MUST NOT inherit sConf confirmation
  const cCrossSess = await resolveSkills(
    { message: 'design a folding chair hinge linkage with latch stop and pinch clearance', harness: 'openclaw', session_id: 'step0-other-sess' },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, pathRouted: true, actorId: 'actor-a', now: () => clock },
  );
  assert.equal(cCrossSess.output.block.includes('<mandatory_checks>'), false, 'separate session must not inherit <mandatory_checks> confirmation');

  // Unconfirmed session_constraints isolation: User A states read_only/no_purchase without confirming any skill;
  // User B gets restrictive constraints with execution_authority='none' and zero phantom active_task
  const sConstr = 'step0-constraints-only';
  const kConstr = sessionKey('on', 'openclaw', sConstr);
  const sc1 = await resolveSkills(
    { message: 'Open reader-portal.example.test on aside; read_only, no_purchase', harness: 'openclaw', session_id: sConstr },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, actorId: 'actor-a', now: () => clock },
  );
  assert.deepEqual(sc1.output.active_constraints, ['read_only', 'no_purchase']);
  await sc1.commit();
  assert.equal(getSessionActiveTask(home, kConstr, clock + 100), null, 'constraints-only unconfirmed turn must not create phantom active_task');
  const scUserB = await resolveSkills(
    { message: 'download it now', harness: 'openclaw', session_id: sConstr },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, actorId: 'actor-b', now: () => clock + 1_000 },
  );
  assert.deepEqual(scUserB.output.suggestions, []);
  assert.deepEqual(scUserB.output.active_constraints, ['read_only', 'no_purchase']);
  assert.equal(scUserB.output.execution_authority, 'none');

  // 6. Cancellation invalidates confirmed <mandatory_checks> and blocks resurrection on follow-ups & scheduled_resume
  clock += 5_000;
  const cCancel = await resolveSkills(
    { message: 'pause and cancel this check task', harness: 'openclaw', session_id: sConf },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, actorId: 'actor-a', now: () => clock },
  );
  assert.equal(cCancel.output.active_task?.status, 'cancelled');
  assert.deepEqual(cCancel.output.suggestions, []);
  await cCancel.commit();
  assert.equal(getSessionActiveTask(home, kConf, clock + 100), null);

  clock += 5_000;
  const cPostCancelMandatory = await resolveSkills(
    { message: 'design a folding chair hinge linkage with latch stop and pinch clearance', harness: 'openclaw', session_id: sConf },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, pathRouted: true, actorId: 'actor-a', now: () => clock },
  );
  assert.equal(cPostCancelMandatory.output.block.includes('<mandatory_checks>'), false, 'cancelled task must lose confirmed <mandatory_checks> status');

  const cPostCancelSched = await resolveSkills(
    { message: 'continue it', harness: 'openclaw', session_id: sConf, scheduled_resume: true },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, actorId: 'actor-a', now: () => clock + 1_000 },
  );
  assert.deepEqual(cPostCancelSched.output.suggestions, []);
  assert.equal(cPostCancelSched.output.block, '');

  // 7. Hermes & Claude hook confirmations promote staged pending_task; Codex stays safely unobservable by default
  const sHermes = 'step0-hermes';
  const kHermes = sessionKey('on', 'hermes', sHermes);
  const h1 = await resolveSkills(
    { message: 'reader-portal.example.test on aside', harness: 'hermes', session_id: sHermes },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, now: () => clock },
  );
  await h1.commit();
  assert.equal(getSessionActiveTask(home, kHermes, clock + 100), null);
  assert.equal(
    await recordHermesActivation(
      home,
      { sessionId: sHermes, toolName: 'read_file', filePath: path.join(skillsDir, 'doc-reader-flow', 'SKILL.md'), status: 'ok' },
      { skillRoots: [skillsDir], now: new Date(clock + 500) },
    ),
    true,
  );
  assert.equal(getSessionActiveTask(home, kHermes, clock + 600)?.skill_id, 'doc-reader-flow');
  assert.equal(getSessionActiveTask(home, kHermes, clock + 600)?.read_confirmed, true);

  const sClaude = 'step0-claude';
  const kClaude = sessionKey('on', 'claude-code', sClaude);
  const clMand = await recordMandatoryCheckSkillActivation(
    home,
    'claude-code',
    ['step0-cat'],
    'mech-linkage-safety',
    { sessionId: sClaude, now: new Date(clock + 1_000), allowEstablish: true },
  );
  assert.equal(clMand, true);
  assert.equal(getSessionActiveTask(home, kClaude, clock + 1_100)?.skill_id, 'mech-linkage-safety');
  assert.equal(getSessionActiveTask(home, kClaude, clock + 1_100)?.read_confirmed, true);

  // Codex default behavior unchanged (observable=false, no PostToolUse activation recorded by default)
  assert.equal(observable('codex'), false, 'Codex must remain unobservable by default under Step 0');
  const codexAct = await recordPathSkillActivation(
    home,
    'codex',
    ['step0-cat'],
    { filePath: path.join(skillsDir, 'doc-reader-flow', 'SKILL.md'), sessionId: 'step0-codex' },
    { now: new Date(clock + 2_000) },
  );
  assert.deepEqual(codexAct, { activated: false, id: null });

  // 8. SDK README hygiene: zero eager readFileSync(s.path) loop, documents confirmSessionTaskRead, and omitted-harness sessionKey matches end-to-end
  const coreReadme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.equal(/readFileSync\(\s*s\.path/.test(coreReadme), false, 'packages/core/README.md must not show eager readFileSync(s.path)');
  assert.ok(coreReadme.includes('confirmSessionTaskRead'), 'packages/core/README.md must document confirmSessionTaskRead');
  assert.ok(coreReadme.includes("sessionKey('on', undefined, sessionId)"), 'loader-less SDK snippet must pass undefined harness to sessionKey');

  const sdkSess = 'step0-sdk-omitted-harness';
  const sdkKey = sessionKey('on', undefined, sdkSess);
  const sdkTurn = await resolveSkills(
    { message: 'reader-portal.example.test on aside', session_id: sdkSess },
    { runtime: rt, catalogs: ['step0-cat'], offline: true, now: () => clock },
  );
  assert.equal(sdkTurn.output.suggestions[0]?.id, 'doc-reader-flow');
  await sdkTurn.commit();
  assert.equal(getSessionActiveTask(home, sdkKey, clock + 100), null);
  assert.equal(
    await confirmSessionTaskRead(home, sdkKey, 'doc-reader-flow', { catalog: 'step0-cat', now: clock + 200 }),
    true,
    'omitted-harness SDK confirmSessionTaskRead must match sessionKey(on, undefined, sessionId)',
  );
  assert.equal(getSessionActiveTask(home, sdkKey, clock + 300)?.skill_id, 'doc-reader-flow');
});

test('Step 0 Round-1 review regressions: post-suggestion constraint preservation, pending/constraint CAS rev advancement, and Hermes sender_id actor propagation', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-step0-r1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const skillsDir = path.join(dir, 'skills');
  const home = path.join(dir, 'home');
  writeSkill(
    skillsDir,
    'doc-reader-flow',
    `---
name: doc-reader-flow
description: Read documents on reader-portal.example.test via aside without saving or purchasing unless asked.
triggers:
  - reader-portal.example.test
  - read doc on aside
---
# Doc Reader Flow
Read documents safely on reader-portal.example.test via aside.
`,
  );
  const rt = makeRuntime(home);
  await buildSkillIndex({ catalog: 'r1-cat', dirs: [skillsDir], harness: 'openclaw' }, { runtime: rt, env: {} });
  await buildSkillIndex({ catalog: 'r1-hermes', dirs: [skillsDir], harness: 'hermes' }, { runtime: rt, env: {} });
  let clock = 1_775_000_000_000;

  // 1a. Post-suggestion constraint added before read confirmation survives promotion (read_only -> +no_download)
  const sC1 = 'r1-post-suggest-c1';
  const kC1 = sessionKey('on', 'openclaw', sC1);
  const c1a = await resolveSkills(
    { message: 'reader-portal.example.test on aside — read only please', harness: 'openclaw', session_id: sC1 },
    { runtime: rt, catalogs: ['r1-cat'], offline: true, actorId: 'actor-a', now: () => clock },
  );
  assert.equal(c1a.output.suggestions[0]?.id, 'doc-reader-flow');
  await c1a.commit();
  clock += 1_000;
  const c1b = await resolveSkills(
    { message: 'also do not download anything', harness: 'openclaw', session_id: sC1 },
    { runtime: rt, catalogs: ['r1-cat'], offline: true, actorId: 'actor-a', now: () => clock },
  );
  await c1b.commit();
  assert.equal(
    await confirmSessionTaskRead(home, kC1, 'doc-reader-flow', { catalog: 'r1-cat', actorId: 'actor-a', now: clock + 500 }),
    true,
  );
  const actC1 = getSessionActiveTask(home, kC1, clock + 600);
  assert.ok(actC1?.constraints?.includes('read_only'), 'must preserve suggestion-time read_only');
  assert.ok(actC1?.constraints?.includes('no_download'), 'must preserve post-suggestion no_download on promotion');
  const c1Follow = await resolveSkills(
    { message: 'are you still reading it?', harness: 'openclaw', session_id: sC1 },
    { runtime: rt, catalogs: ['r1-cat'], offline: true, actorId: 'actor-a', now: () => clock + 2_000 },
  );
  assert.ok(c1Follow.output.active_task?.constraints.includes('read_only'));
  assert.ok(c1Follow.output.active_task?.constraints.includes('no_download'));

  // 1b. Empty suggestion-time constraints + post-suggestion no_download MUST NOT wipe session_constraints on promotion
  const sC2 = 'r1-post-suggest-c2';
  const kC2 = sessionKey('on', 'openclaw', sC2);
  const c2a = await resolveSkills(
    { message: 'reader-portal.example.test on aside', harness: 'openclaw', session_id: sC2 },
    { runtime: rt, catalogs: ['r1-cat'], offline: true, actorId: 'actor-a', now: () => clock },
  );
  await c2a.commit();
  clock += 1_000;
  const c2b = await resolveSkills(
    { message: 'do not download anything', harness: 'openclaw', session_id: sC2 },
    { runtime: rt, catalogs: ['r1-cat'], offline: true, actorId: 'actor-a', now: () => clock },
  );
  await c2b.commit();
  assert.equal(
    await confirmSessionTaskRead(home, kC2, 'doc-reader-flow', { catalog: 'r1-cat', actorId: 'actor-a', now: clock + 500 }),
    true,
  );
  const actC2 = getSessionActiveTask(home, kC2, clock + 600);
  assert.ok(actC2?.constraints?.includes('no_download'), 'promotion with empty pending constraints must carry newer session_constraints');
  const c2After = await resolveSkills(
    { message: 'download it now', harness: 'openclaw', session_id: sC2 },
    { runtime: rt, catalogs: ['r1-cat'], offline: true, actorId: 'actor-a', now: () => clock + 1_500 },
  );
  assert.equal(c2After.output.execution_authority, 'none', 'preserved no_download constraint must deny execution authority on download request');
  assert.ok(c2After.output.active_task?.constraints.includes('no_download'));
  assert.ok(c2After.output.active_constraints?.includes('no_download'));
  assert.ok(c2After.output.block.includes('grants_execution_authority="false"'));
  assert.ok(c2After.output.block.includes('read_confirmed: true'));

  // 2a. Pending-only pause advances active_task_rev so a delayed suggestion commit cannot resurrect the paused pending task
  const sCas1 = 'r1-cas-pending-pause';
  const kCas1 = sessionKey('on', 'openclaw', sCas1);
  const pInit = await resolveSkills(
    { message: 'reader-portal.example.test on aside', harness: 'openclaw', session_id: sCas1 },
    { runtime: rt, catalogs: ['r1-cat'], offline: true, actorId: 'actor-a', now: () => clock },
  );
  await pInit.commit();
  clock += 1_000;
  // Resolve a suggestion at rev=1 but delay its commit
  const delayedSug = await resolveSkills(
    { message: 'read doc on aside at reader-portal.example.test', harness: 'openclaw', session_id: sCas1 },
    { runtime: rt, catalogs: ['r1-cat'], offline: true, actorId: 'actor-a', now: () => clock },
  );
  // Commit a pending-only pause turn first (clears pending_task without active_task)
  const pauseTurn = await resolveSkills(
    { message: 'pause it for now', harness: 'openclaw', session_id: sCas1 },
    { runtime: rt, catalogs: ['r1-cat'], offline: true, actorId: 'actor-a', now: () => clock + 500 },
  );
  await pauseTurn.commit();
  // Now commit the stale delayed suggestion -> CAS must reject restoring pending_task
  await delayedSug.commit();
  assert.equal(
    await confirmSessionTaskRead(home, kCas1, 'doc-reader-flow', { catalog: 'r1-cat', actorId: 'actor-a', now: clock + 1_000 }),
    false,
    'delayed suggestion commit must not resurrect paused pending_task',
  );
  assert.equal(getSessionActiveTask(home, kCas1, clock + 1_100), null);

  // 2b. Constraint-only mutation advances active_task_rev so stale constraint commit cannot drop newer restrictions
  const sCas2 = 'r1-cas-constraint-stale';
  const kCas2 = sessionKey('on', 'openclaw', sCas2);
  const scInit = await resolveSkills(
    { message: 'keep it read only', harness: 'openclaw', session_id: sCas2 },
    { runtime: rt, catalogs: ['r1-cat'], offline: true, actorId: 'actor-a', now: () => clock },
  );
  await scInit.commit();
  clock += 1_000;
  const staleScTurn = await resolveSkills(
    { message: 'still keep it read only', harness: 'openclaw', session_id: sCas2 },
    { runtime: rt, catalogs: ['r1-cat'], offline: true, actorId: 'actor-a', now: () => clock },
  );
  const newerScTurn = await resolveSkills(
    { message: 'also do not download anything', harness: 'openclaw', session_id: sCas2 },
    { runtime: rt, catalogs: ['r1-cat'], offline: true, actorId: 'actor-a', now: () => clock + 500 },
  );
  await newerScTurn.commit();
  await staleScTurn.commit();
  const checkSc = await resolveSkills(
    { message: 'download it now', harness: 'openclaw', session_id: sCas2 },
    { runtime: rt, catalogs: ['r1-cat'], offline: true, actorId: 'actor-a', now: () => clock + 1_000 },
  );
  assert.ok(checkSc.output.active_constraints?.includes('no_download'), 'stale constraint-only commit must not overwrite newer no_download');
  assert.ok(checkSc.output.active_constraints?.includes('read_only'), 'stale constraint-only commit must preserve existing read_only');
  assert.equal(checkSc.output.active_task, undefined, 'constraint-only session must never emit a phantom active_task');
  assert.equal(getSessionActiveTask(home, kCas2, clock + 1_100), null);

  // 3. Hermes recordHermesActivation propagates extra.sender_id from stream & event objects into confirmSessionTaskRead
  const { Readable } = await import('node:stream');
  const sHActor = 'r1-hermes-sender';
  const kHActor = sessionKey('on', 'hermes', sHActor);
  const hTurn = await resolveSkills(
    { message: 'reader-portal.example.test on aside', harness: 'hermes', session_id: sHActor },
    { runtime: rt, catalogs: ['r1-hermes'], offline: true, actorId: 'sender-alice', now: () => clock },
  );
  assert.equal(hTurn.output.suggestions[0]?.id, 'doc-reader-flow');
  await hTurn.commit();
  assert.equal(getSessionActiveTask(home, kHActor, clock + 100), null);

  // Foreign sender & missing sender must NOT promote sender-alice's pending task
  await recordHermesActivation(
    home,
    Readable.from([JSON.stringify({
      hook_event_name: 'post_tool_call',
      session_id: sHActor,
      tool_name: 'skill_view',
      tool_input: { name: 'doc-reader-flow' },
      extra: { status: 'ok', sender_id: 'sender-bob' },
    })]),
    { now: new Date(clock + 200) },
  );
  assert.equal(getSessionActiveTask(home, kHActor, clock + 250), null, 'foreign Hermes sender_id must not promote pending_task');

  await recordHermesActivation(
    home,
    Readable.from([JSON.stringify({
      hook_event_name: 'post_tool_call',
      session_id: sHActor,
      tool_name: 'skill_view',
      tool_input: { name: 'doc-reader-flow' },
      extra: { status: 'ok' },
    })]),
    { now: new Date(clock + 300) },
  );
  assert.equal(getSessionActiveTask(home, kHActor, clock + 350), null, 'missing Hermes sender_id must not promote actor-scoped pending_task');

  // Matching extra.sender_id promotes pending_task -> active_task
  await recordHermesActivation(
    home,
    Readable.from([JSON.stringify({
      hook_event_name: 'post_tool_call',
      session_id: sHActor,
      tool_name: 'skill_view',
      tool_input: { name: 'doc-reader-flow' },
      extra: { status: 'ok', sender_id: 'sender-alice' },
    })]),
    { now: new Date(clock + 400) },
  );
  const hAct = getSessionActiveTask(home, kHActor, clock + 450);
  assert.equal(hAct?.skill_id, 'doc-reader-flow');
  assert.equal(hAct?.read_confirmed, true);
});

