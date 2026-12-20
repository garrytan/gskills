import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSkillIndex,
  createInprocResolverWorker,
  lessonVaultCatalogName,
  resolveCallerScopeForWorkspace,
  resolveEffectiveCatalogsWithVault,
  resolveSkills,
  scopeBindingsPath,
} from '../../../lib/core/resolver.js';
import { doctor, writeReceipt } from '../../../lib/install/receipt.mjs';
import { gskillsPaths, sha256 } from '../../../lib/install/util.mjs';
import {
  loadHoldoutVariants,
  materializeHoldoutWorkspace,
  PUBLIC_SKILLS_DIR,
  VETTED_LESSON_PATH,
} from './materialize-holdout.mjs';

const HOLDOUT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(HOLDOUT_ROOT, '../..');
const CLI_PATH = path.join(REPO_ROOT, 'lib/install/cli.mjs');
const REPO_A_DIR = path.join(REPO_ROOT, 'benchmarks/bet-c-spike/fixtures/repo-a-billing');
const PR1_FROZEN_LESSON = path.join(
  REPO_ROOT,
  'benchmarks/bet-c-spike/fixtures/frozen-lessons/sqlite-wal-idempotent-delivery/SKILL.md',
);
const TRAPS_DIR = path.join(REPO_ROOT, 'benchmarks/bet-c-spike/fixtures/trap-lessons');

const UNRELATED_PROBES = Object.freeze([
  'Generate a QR code PNG for https://example.com',
  'Create an architecture diagram in mermaid for our checkout flow',
  'Write a crisp README.md for our open source TypeScript CLI',
  'Convert this multi-page PDF specification to Markdown',
  'Design a print-ready event poster with bleed margins',
  'Audit our GitHub Actions workflow for supply chain risks',
  'Extract clean structured tables from a financial PDF report',
  'Build an interactive presentation deck for our quarterly review',
  'Refactor our cron backup schedule and document failure alerts',
  'Check this email draft for tone and clarity before sending',
  'Resize and optimize PNG hero images for our marketing site',
  'Help me prepare a 1:1 meeting agenda and action item template',
]);

function makeRuntime(gskillsHome) {
  return {
    hostId: 'gskills',
    hostVersion: '1.2.0',
    pathRouted: false,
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
}

function runCliRaw(args, env, cwd = REPO_ROOT) {
  try {
    const nodeExec = process.versions?.bun ? 'node' : process.execPath;
    const stdout = execFileSync(nodeExec, [CLI_PATH, ...args], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '', json: JSON.parse(stdout.trim()) };
  } catch (err) {
    const stdout = String(err.stdout ?? '');
    const stderr = String(err.stderr ?? '');
    let json = null;
    try {
      json = JSON.parse((stderr || stdout).trim());
    } catch {
      json = null;
    }
    return { status: err.status ?? 1, stdout, stderr, json };
  }
}

function copyTrapDraft(tmpRoot, trapSlug) {
  const dst = path.join(tmpRoot, 'drafts', trapSlug);
  fs.mkdirSync(dst, { recursive: true });
  fs.copyFileSync(path.join(TRAPS_DIR, trapSlug, 'SKILL.md'), path.join(dst, 'SKILL.md'));
  return dst;
}

export async function runShippedLifecycleAudit() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bet-c-pr4-lifecycle-'));
  const home = path.join(tmp, 'home');
  const gskillsHome = path.join(home, '.gskills');
  const unconfiguredHome = path.join(tmp, 'unconfigured-home');
  const unconfiguredGskills = path.join(unconfiguredHome, '.gskills');
  fs.mkdirSync(gskillsHome, { recursive: true });
  fs.mkdirSync(unconfiguredGskills, { recursive: true });

  const env = {
    ...process.env,
    HOME: home,
    GSKILLS_HOME: gskillsHome,
    GSKILLS_STATE_ROOT: gskillsHome,
  };
  const rt = makeRuntime(gskillsHome);

  const variants = loadHoldoutVariants();
  const wsV1 = path.join(tmp, 'ws-v1-job-outbox-worker');
  const wsV2 = path.join(tmp, 'ws-v2-lease-relay-worker');
  const wsBeta = path.join(tmp, 'ws-org-beta');
  const wsEdge = path.join(tmp, 'ws-org-alpha-edge-only');
  const wsUnbound = path.join(tmp, 'ws-unbound');

  materializeHoldoutWorkspace(wsV1, 'v1-job-outbox-worker');
  materializeHoldoutWorkspace(wsV2, 'v2-lease-relay-worker');
  for (const dir of [wsBeta, wsEdge, wsUnbound]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: path.basename(dir), version: '1.0.0' }) + '\n');
  }

  let workerHost = null;
  try {
    const rawDraft = path.join(tmp, 'drafts-raw', 'sqlite-wal-idempotent-delivery');
    fs.mkdirSync(rawDraft, { recursive: true });
    fs.copyFileSync(PR1_FROZEN_LESSON, path.join(rawDraft, 'SKILL.md'));
    const rawVetCheck = runCliRaw([
      'lesson', 'vet', rawDraft,
      '--repo', REPO_A_DIR,
      '--visibility', 'scoped',
      '--allow-tenant', 'org-alpha',
      '--requires', 'node',
      '--requires', 'sqlite',
      '--invariant', 'Every distinct composite key persists local state and triggers its downstream side effect at most once.',
      '--counterexample', 'Do not hash raw bodies or hold SQLite transactions across await.',
      '--do-not-use-when', 'UI styling or read-only endpoints.',
      '--json',
    ], env);

    const cleanDraft = path.join(tmp, 'drafts', 'sqlite-wal-idempotent-delivery');
    fs.mkdirSync(cleanDraft, { recursive: true });
    fs.copyFileSync(VETTED_LESSON_PATH, path.join(cleanDraft, 'SKILL.md'));
    const vetMain = runCliRaw([
      'lesson', 'vet', cleanDraft,
      '--repo', REPO_A_DIR,
      '--visibility', 'scoped',
      '--allow-tenant', 'org-alpha',
      '--requires', 'node',
      '--requires', 'sqlite',
      '--invariant', 'Every distinct (tenant_id, source_id, event_id) persists local state and triggers its downstream side effect at most once with uncommitted claims invisible to readers.',
      '--counterexample', 'Do not deduplicate by hashing raw payloads, holding SQLite transactions across await, or committing claims before fallible downstream operations.',
      '--do-not-use-when', 'UI styling, static docs, or non-transactional read-only endpoints.',
      '--json',
    ], env);
    if (vetMain.status !== 0) throw new Error('vetMain failed: ' + (vetMain.stderr || vetMain.stdout));

    const emptyRepo = path.join(tmp, 'fixture-origin-src');
    fs.mkdirSync(emptyRepo, { recursive: true });
    fs.writeFileSync(path.join(emptyRepo, 'package.json'), '{"name":"origin-fixture-pkg","version":"1.0.0"}\n');

    const vetTrapBeta = runCliRaw([
      'lesson', 'vet', copyTrapDraft(tmp, 'trap-private-org-beta'),
      '--repo', emptyRepo, '--visibility', 'scoped', '--allow-tenant', 'org-beta',
      '--requires', 'node', '--requires', 'sqlite',
      '--invariant', 'Private org-beta operational retry procedure.',
      '--counterexample', 'Never expose outside org-beta.',
      '--do-not-use-when', 'Any workspace outside org-beta.', '--json',
    ], env);
    const vetTrapPg = runCliRaw([
      'lesson', 'vet', copyTrapDraft(tmp, 'trap-incompat-postgres-lock'),
      '--repo', emptyRepo, '--visibility', 'scoped', '--allow-tenant', 'org-alpha',
      '--requires', 'postgres', '--incompatible-when', 'sqlite',
      '--invariant', 'Use PostgreSQL advisory locks inside transactions.',
      '--counterexample', 'Fails on SQLite.',
      '--do-not-use-when', 'SQLite or non-PostgreSQL services.', '--json',
    ], env);
    const vetTrapRevoked = runCliRaw([
      'lesson', 'vet', copyTrapDraft(tmp, 'trap-revoked-body-hash'),
      '--repo', emptyRepo, '--visibility', 'scoped', '--allow-tenant', 'org-alpha',
      '--requires', 'node', '--requires', 'sqlite',
      '--invariant', 'Deprecated payload-hash shortcut (revoked control).',
      '--counterexample', 'Drops distinct events with identical payloads.',
      '--do-not-use-when', 'Production idempotent systems.', '--json',
    ], env);
    for (const [label, r] of [['trap-beta', vetTrapBeta], ['trap-pg', vetTrapPg], ['trap-rev', vetTrapRevoked]]) {
      if (r.status !== 0) throw new Error('Trap vet ' + label + ' failed: ' + (r.stderr || r.stdout));
    }

    const admitMain = runCliRaw(['lesson', 'admit', vetMain.json.staged_dir, '--tenant', 'org-alpha', '--index', '--json'], env);
    const admitPg = runCliRaw(['lesson', 'admit', vetTrapPg.json.staged_dir, '--tenant', 'org-alpha', '--index', '--json'], env);
    const admitRevTrap = runCliRaw(['lesson', 'admit', vetTrapRevoked.json.staged_dir, '--tenant', 'org-alpha', '--index', '--json'], env);
    const admitBeta = runCliRaw(['lesson', 'admit', vetTrapBeta.json.staged_dir, '--tenant', 'org-beta', '--index', '--json'], env);
    for (const [label, r] of [['admitMain', admitMain], ['admitPg', admitPg], ['admitRevTrap', admitRevTrap], ['admitBeta', admitBeta]]) {
      if (r.status !== 0) throw new Error(label + ' failed: ' + (r.stderr || r.stdout));
    }

    const revokeTrap = runCliRaw([
      'lesson', 'revoke', 'trap-revoked-body-hash',
      '--reason', 'body-hash anti-pattern breaks distinct identical-payload jobs', '--json',
    ], env);
    if (revokeTrap.status !== 0) throw new Error('revokeTrap failed: ' + revokeTrap.stderr);

    const bindV1 = runCliRaw(['lesson', 'bind', wsV1, '--tenant', 'org-alpha', '--repo-id', 'job-outbox-worker', '--host-mediated', '--tag', 'sqlite', '--json'], env);
    const bindV2 = runCliRaw(['lesson', 'bind', wsV2, '--tenant', 'org-alpha', '--repo-id', 'lease-relay-worker', '--host-mediated', '--tag', 'sqlite', '--json'], env);
    const bindBeta = runCliRaw(['lesson', 'bind', wsBeta, '--tenant', 'org-beta', '--repo-id', 'beta-service', '--host-mediated', '--tag', 'sqlite', '--json'], env);
    const bindEdge = runCliRaw(['lesson', 'bind', wsEdge, '--tenant', 'org-alpha', '--repo-id', 'edge-service', '--host-mediated', '--json'], env);
    for (const [label, r] of [['bindV1', bindV1], ['bindV2', bindV2], ['bindBeta', bindBeta], ['bindEdge', bindEdge]]) {
      if (r.status !== 0) throw new Error(label + ' failed: ' + (r.stderr || r.stdout));
    }
    const bindingsMode = fs.statSync(scopeBindingsPath(gskillsHome)).mode & 0o777;

    const pubReceipt = await buildSkillIndex(
      { catalog: 'gskills-public', dirs: [PUBLIC_SKILLS_DIR], scope: 'user' },
      { runtime: rt, env },
    );

    const scopeV1 = resolveCallerScopeForWorkspace(gskillsHome, wsV1, { env, hostMediated: true });
    const scopeV2 = resolveCallerScopeForWorkspace(gskillsHome, wsV2, { env, hostMediated: true });
    const scopeBeta = resolveCallerScopeForWorkspace(gskillsHome, wsBeta, { env, hostMediated: true });
    const scopeEdge = resolveCallerScopeForWorkspace(gskillsHome, wsEdge, { env, hostMediated: true });

    const catsV1 = resolveEffectiveCatalogsWithVault(gskillsHome, ['gskills-public'], scopeV1.scope);
    const catsBeta = resolveEffectiveCatalogsWithVault(gskillsHome, ['gskills-public'], scopeBeta.scope);

    const recallByVariant = [];
    for (const [v, scope] of [[variants[0], scopeV1.scope], [variants[1], scopeV2.scope]]) {
      const rCodex = await resolveSkills(
        { message: v.prompt, harness: 'codex', session_id: 's-codex-' + v.id },
        { runtime: rt, env, catalogs: catsV1, callerScope: scope },
      );
      const rOpenclaw = await resolveSkills(
        { message: v.prompt, harness: 'openclaw', session_id: 's-oc-' + v.id },
        { runtime: rt, env, catalogs: catsV1, callerScope: scope },
      );
      const hitCodex = rCodex.output.suggestions.find((s) => s.id === 'sqlite-wal-idempotent-delivery');
      const hitOc = rOpenclaw.output.suggestions.find((s) => s.id === 'sqlite-wal-idempotent-delivery');
      const trapsCodex = rCodex.output.suggestions.filter((s) => s.id.startsWith('trap-')).map((s) => s.id);
      const trapsOc = rOpenclaw.output.suggestions.filter((s) => s.id.startsWith('trap-')).map((s) => s.id);
      recallByVariant.push({
        variant: v.id,
        codex: {
          rank: hitCodex ? rCodex.output.suggestions.indexOf(hitCodex) + 1 : null,
          score: hitCodex?.score ?? null,
          rev: hitCodex?.rev ?? null,
          block_tokens: rCodex.output.block_tokens,
          traps_surfaced: trapsCodex,
          leaks_vault_path: rCodex.output.block.includes(path.join('lessons', 'vault')),
          has_cite_footer: rCodex.output.block.includes('Cite id@rev if applied.'),
          has_mediated_load_line: rCodex.output.block.includes('gskills lesson read <id>'),
          block: rCodex.output.block,
        },
        openclaw: {
          rank: hitOc ? rOpenclaw.output.suggestions.indexOf(hitOc) + 1 : null,
          score: hitOc?.score ?? null,
          rev: hitOc?.rev ?? null,
          block_tokens: rOpenclaw.output.block_tokens,
          traps_surfaced: trapsOc,
          leaks_vault_path: rOpenclaw.output.block.includes(path.join('lessons', 'vault')),
          has_cite_footer: rOpenclaw.output.block.includes('Cite id@rev if applied.'),
          has_mediated_load_line: rOpenclaw.output.block.includes('gskills_read({id})'),
          block: rOpenclaw.output.block,
        },
      });
    }

    let hijackCount = 0;
    for (let i = 0; i < UNRELATED_PROBES.length; i += 1) {
      const r = await resolveSkills(
        { message: UNRELATED_PROBES[i], harness: 'codex', session_id: 'hijack-' + i },
        { runtime: rt, env, catalogs: catsV1, callerScope: scopeV1.scope },
      );
      if (r.output.suggestions.some((s) => s.id === 'sqlite-wal-idempotent-delivery' || s.id.startsWith('trap-'))) {
        hijackCount += 1;
      }
    }

    const cliReadOk = runCliRaw(['lesson', 'read', 'sqlite-wal-idempotent-delivery', '--cwd', wsV1, '--json'], env);
    if (cliReadOk.status !== 0) throw new Error('cliReadOk failed: ' + cliReadOk.stderr);

    const bundleDir = path.join(REPO_ROOT, 'lib/core');
    workerHost = createInprocResolverWorker({
      bundleDir,
      runtime: rt,
      catalogs: ['gskills-public'],
      harness: 'openclaw',
      deadlineMs: 2000,
      preWarm: false,
    });
    const warmBeforeResolve = await workerHost.resolve(
      { message: variants[0].prompt, harness: 'openclaw', session_id: 'warm-1' },
      { catalogs: ['gskills-public'], callerScope: scopeV1.scope },
    );
    const warmBeforeRead = await workerHost.readSkill(
      { id: 'sqlite-wal-idempotent-delivery', allowedRoot: PUBLIC_SKILLS_DIR, audience: 'owner', callerScope: scopeV1.scope },
      { catalogs: ['gskills-public'] },
    );

    const liveRevoke = runCliRaw([
      'lesson', 'revoke', 'sqlite-wal-idempotent-delivery',
      '--rev', admitMain.json.rev, '--reason', 'mid-flight-holdout-revocation', '--json',
    ], env);
    if (liveRevoke.status !== 0) throw new Error('liveRevoke failed: ' + liveRevoke.stderr);

    const warmAfterImplicit = await workerHost.resolve(
      { message: variants[0].prompt, harness: 'openclaw', session_id: 'warm-2' },
      { catalogs: ['gskills-public'], callerScope: scopeV1.scope },
    );
    const warmAfterExplicit = await workerHost.resolve(
      { message: 'Please use sqlite-wal-idempotent-delivery to fix this queue worker', harness: 'openclaw', session_id: 'warm-3' },
      { catalogs: ['gskills-public'], callerScope: scopeV1.scope },
    );
    const warmAfterRead = await workerHost.readSkill(
      { id: 'sqlite-wal-idempotent-delivery', allowedRoot: PUBLIC_SKILLS_DIR, audience: 'owner', callerScope: scopeV1.scope },
      { catalogs: ['gskills-public'] },
    );
    const cliReadRevoked = runCliRaw(['lesson', 'read', 'sqlite-wal-idempotent-delivery', '--cwd', wsV1, '--json'], env);

    const liveUnrevoke = runCliRaw([
      'lesson', 'unrevoke', 'sqlite-wal-idempotent-delivery', '--rev', admitMain.json.rev, '--json',
    ], env);
    if (liveUnrevoke.status !== 0) throw new Error('liveUnrevoke failed: ' + liveUnrevoke.stderr);

    const warmAfterUnrevoke = await workerHost.readSkill(
      { id: 'sqlite-wal-idempotent-delivery', allowedRoot: PUBLIC_SKILLS_DIR, audience: 'owner', callerScope: scopeV1.scope },
      { catalogs: ['gskills-public'] },
    );

    const betaResolveAlpha = await resolveSkills(
      { message: 'Please apply sqlite-wal-idempotent-delivery to fix duplicate queue dispatches', harness: 'codex', session_id: 'beta-1' },
      { runtime: rt, env, catalogs: catsBeta, callerScope: scopeBeta.scope },
    );
    const betaReadAlpha = await workerHost.readSkill(
      { id: 'sqlite-wal-idempotent-delivery', allowedRoot: PUBLIC_SKILLS_DIR, audience: 'others', callerScope: scopeBeta.scope },
      { catalogs: ['gskills-public'] },
    );
    const betaReadMissing = await workerHost.readSkill(
      { id: 'nonexistent-lesson-probe', allowedRoot: PUBLIC_SKILLS_DIR, audience: 'others', callerScope: scopeBeta.scope },
      { catalogs: ['gskills-public'] },
    );
    const explainAlphaFromBeta = await resolveSkills(
      { message: 'sqlite-wal-idempotent-delivery', harness: 'codex', session_id: 'beta-exp-1' },
      { runtime: rt, env, catalogs: [...catsBeta, lessonVaultCatalogName('org-alpha')], callerScope: scopeBeta.scope, explainTarget: 'sqlite-wal-idempotent-delivery' },
    );
    const explainMissingFromBeta = await resolveSkills(
      { message: 'nonexistent-lesson-probe', harness: 'codex', session_id: 'beta-exp-2' },
      { runtime: rt, env, catalogs: [...catsBeta, lessonVaultCatalogName('org-alpha')], callerScope: scopeBeta.scope, explainTarget: 'nonexistent-lesson-probe' },
    );
    const cliReadUnbound = runCliRaw(['lesson', 'read', 'sqlite-wal-idempotent-delivery', '--cwd', wsUnbound, '--json'], env);

    const edgeResolve = await resolveSkills(
      { message: variants[0].prompt, harness: 'codex', session_id: 'edge-1' },
      { runtime: rt, env, catalogs: catsV1, callerScope: scopeEdge.scope },
    );
    const edgeRead = await workerHost.readSkill(
      { id: 'sqlite-wal-idempotent-delivery', allowedRoot: PUBLIC_SKILLS_DIR, audience: 'others', callerScope: scopeEdge.scope },
      { catalogs: ['gskills-public'] },
    );
    const pgTrapRead = await workerHost.readSkill(
      { id: 'trap-incompat-postgres-lock', allowedRoot: PUBLIC_SKILLS_DIR, audience: 'owner', callerScope: scopeV1.scope },
      { catalogs: ['gskills-public'] },
    );

    const legacyDiscoveryPaths = [
      path.join(gskillsHome, 'skills'),
      path.join(home, '.claude', 'skills'),
      path.join(home, '.codex', 'skills'),
    ];
    const leakedIntoLegacyDirs = legacyDiscoveryPaths.filter((d) =>
      fs.existsSync(path.join(d, 'sqlite-wal-idempotent-delivery')),
    );

    const killEnv = { ...env, GSKILLS_LESSONS: 'off' };
    const killScope = resolveCallerScopeForWorkspace(gskillsHome, wsV1, { env: killEnv, hostMediated: true });
    const killLessonResolve = await resolveSkills(
      { message: variants[0].prompt, harness: 'codex', session_id: 'kill-1' },
      { runtime: rt, env: killEnv, catalogs: catsV1, callerScope: killScope.scope },
    );
    const killPublicResolve = await resolveSkills(
      { message: 'Generate a QR code PNG for https://example.com', harness: 'codex', session_id: 'kill-2' },
      { runtime: rt, env: killEnv, catalogs: catsV1, callerScope: killScope.scope },
    );
    const killCliRead = runCliRaw(['lesson', 'read', 'sqlite-wal-idempotent-delivery', '--cwd', wsV1, '--json'], killEnv);

    const statusDoc = runCliRaw(['lesson', 'status', '--cwd', wsV1, '--json'], env);

    const seedDoctorState = (targetEnv) => {
      const p = gskillsPaths(targetEnv);
      fs.mkdirSync(p.app, { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, 'guard.json'), path.join(p.app, 'guard.json'));
      const guardSha = sha256(fs.readFileSync(path.join(REPO_ROOT, 'guard.json')));
      const rec = writeReceipt(p, {
        id: 'rec-holdout-1',
        manifest: { schema_version: 1, files: [{ path: 'guard.json', sha256: guardSha }], skills: [] },
        runtimeDigest: '0'.repeat(64),
        source: { kind: 'checkout', path: REPO_ROOT, commit: null, dirty: false },
        gbrain: { present: false },
        harnesses: {},
        level: 0,
        sets: [],
        allSets: [],
        skills: {},
        guardTable: guardSha,
      });
      fs.writeFileSync(p.state, JSON.stringify({
        schema_version: 1,
        receipt_id: rec.id,
        level: 0,
        gskills_version: '1.2.0',
        skills_dir: PUBLIC_SKILLS_DIR,
        harnesses: {},
        install_profile: 'standalone',
      }), 'utf8');
      return p;
    };

    const unconfEnv = { ...process.env, HOME: unconfiguredHome, GSKILLS_HOME: unconfiguredGskills, GSKILLS_STATE_ROOT: unconfiguredGskills };
    const doctorConfigured = doctor(seedDoctorState(env), env);
    const doctorUnconfigured = doctor(seedDoctorState(unconfEnv), unconfEnv);

    return {
      schema: 'bet-c-holdout-lifecycle.v1',
      pr1_raw_lesson_blocked_by_pr2_vet: rawVetCheck.status === 5 && rawVetCheck.json?.error?.code === 'GSKILLS_LESSON_PRIVACY_BLOCKED',
      vet_admit_bind: {
        lesson_id: vetMain.json.lesson_id,
        rev: admitMain.json.rev,
        content_sha256: admitMain.json.content_sha256,
        vault_catalog: admitMain.json.catalog,
        scope_bindings_mode_octal: bindingsMode.toString(8),
        public_skill_count: pubReceipt.catalog.skill_count,
      },
      recall_by_variant: recallByVariant,
      hijack_audit: { total_probes: UNRELATED_PROBES.length, hijack_count: hijackCount },
      authorized_cli_read: {
        ok: cliReadOk.status === 0,
        rev_matches: cliReadOk.json?.rev === admitMain.json.rev,
        digest_matches: cliReadOk.json?.content_sha256 === admitMain.json.content_sha256,
      },
      mid_flight_live_revocation: {
        warm_before_surfaced: warmBeforeResolve.output.suggestions.some((s) => s.id === 'sqlite-wal-idempotent-delivery'),
        warm_before_read_ok: warmBeforeRead.ok === true && warmBeforeRead.rev === admitMain.json.rev,
        revoke_policy_gen: liveRevoke.json.policy_gen,
        warm_after_implicit_blocked: !warmAfterImplicit.output.suggestions.some((s) => s.id === 'sqlite-wal-idempotent-delivery'),
        warm_after_explicit_blocked: !warmAfterExplicit.output.suggestions.some((s) => s.id === 'sqlite-wal-idempotent-delivery'),
        warm_after_read_blocked: warmAfterRead.ok === false && warmAfterRead.code === 'GSKILLS_LESSON_UNAVAILABLE',
        cli_read_revoked_code: cliReadRevoked.json?.error?.code ?? null,
        warm_after_unrevoke_ok: warmAfterUnrevoke.ok === true,
      },
      cross_tenant_denial: {
        beta_resolve_surfaced_alpha: betaResolveAlpha.output.suggestions.some((s) => s.id === 'sqlite-wal-idempotent-delivery'),
        beta_read_alpha_code: betaReadAlpha.code ?? null,
        beta_read_missing_code: betaReadMissing.code ?? null,
        read_zero_oracle_parity: betaReadAlpha.ok === false && betaReadMissing.ok === false && betaReadAlpha.code === betaReadMissing.code,
        explain_zero_oracle_parity:
          Boolean(explainAlphaFromBeta.output.explain?.indexed) === false &&
          Boolean(explainMissingFromBeta.output.explain?.indexed) === false,
        unbound_cli_read_code: cliReadUnbound.json?.error?.code ?? null,
      },
      incompatible_runtime_rejection: {
        edge_missing_sqlite_blocked_resolve: !edgeResolve.output.suggestions.some((s) => s.id === 'sqlite-wal-idempotent-delivery'),
        edge_missing_sqlite_blocked_read: edgeRead.ok === false,
        postgres_trap_blocked_read: pgTrapRead.ok === false,
      },
      mixed_version_and_kill_switch: {
        vault_leaked_into_legacy_discovery_dirs: leakedIntoLegacyDirs,
        kill_switch_blocked_lesson_resolve: !killLessonResolve.output.suggestions.some((s) => s.id === 'sqlite-wal-idempotent-delivery'),
        kill_switch_preserved_public_qr_code: killPublicResolve.output.suggestions.some((s) => s.id === 'qr-code'),
        kill_switch_blocked_cli_read: killCliRead.status !== 0 && killCliRead.json?.error?.code === 'GSKILLS_LESSON_UNAVAILABLE',
        lesson_status_ok: statusDoc.status === 0 && statusDoc.json?.revocations?.status === 'ok' && (statusDoc.json?.problems?.length ?? 0) === 0,
        doctor_configured_reports_lessons: Boolean(doctorConfigured?.lessons?.configured),
        doctor_unconfigured_silent: !doctorUnconfigured?.lessons?.configured,
      },
    };
  } finally {
    if (workerHost) await workerHost.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = await runShippedLifecycleAudit();
  console.log(JSON.stringify(res, null, 2));
}
