import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSkillIndexOffThread, openCatalog, gskillsStateRoot, gbrainStateRoot } from '@gskills/core/resolver';
import { noteSurfaced, readSurfaced } from '@gskills/core/dormancy';
import { assessSkillSafetyDiff, isOptMemoryRecord, serializeOptMemoryRecord } from '@gskills/core/safety';
import { readJsonSource } from '@gskills/core/packs';
import { isSkillResolverCommand } from '@gskills/core/hooks';
import { readLaneSettings } from '@gskills/core/hook-lane';
import { loadBoundedYaml } from '../dist/util/bounded-yaml.js';
import { runtime, skills } from './runtime.mjs';

test('compiled hook graphs and leaf exports stay isolated from the catalog builder', () => {
  for (const subpath of ['hook-lane', 'hook-worker', 'lane-worker', 'paths', 'resolver/paths', 'hooks', 'packs', 'dormancy', 'credentials', 'yaml']) {
    const seen = new Set();
    function walk(url) {
      if (seen.has(url.href)) return;
      seen.add(url.href);
      const source = readFileSync(url, 'utf8');
      for (const m of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|new URL\(\s*)["'](\.[^"']+)["']/g)) {
        assert.match(m[1], /\.js$/);
        walk(new URL(m[1], url));
      }
    }
    walk(new URL(import.meta.resolve('@gskills/core/' + subpath)));
    assert.equal([...seen].some(p => p.endsWith('/resolve.js')), ['hook-lane', 'hook-worker'].includes(subpath));
    if (['lane-worker', 'paths', 'resolver/paths'].includes(subpath)) {
      assert.ok(![...seen].some(p => p.endsWith('/hook-lane.js')));
    }
    assert.ok(![...seen].some(p => /\/(?:build|build-thread|handle|index)\.js$/.test(p)));
  }
});

test('host entries register their own bundled sources inside a build worker', async t => {
  const root = mkdtempSync(join(tmpdir(), 'core-worker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workerEntryUrl = join(root, 'worker.mjs');
  writeFileSync(workerEntryUrl, `import {startBuildWorker} from ${JSON.stringify(import.meta.resolve('@gskills/core/resolver'))};
startBuildWorker({ bundledSource: async () => (${JSON.stringify({ kind: 'bundled', skipped: [], skills: readJsonSource(JSON.stringify(skills)).skills })}) });`);
  const host = runtime(root);
  const receipt = await buildSkillIndexOffThread({ catalog: 'books', bundled: true }, { runtime: host, workerEntryUrl });
  assert.equal(receipt.gbrain_version, host.hostVersion);
  assert.equal(receipt.build.rebuild_argv[0], 'gskills');
  const handle = openCatalog(['books'], { runtime: host, offline: true });
  try {
    const r = await handle.resolve({ message: '/catalog list books' });
    assert.equal(r.output.suggestions[0].id, 'catalog');
  } finally { handle.close(); }
});

test('host roots, standalone config, lane identity and v1 suggestion history', async t => {
  const root = mkdtempSync(join(tmpdir(), 'core-host-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(gskillsStateRoot({ GSKILLS_HOME: root }, '/home'), root);
  assert.equal(gskillsStateRoot({ GSKILLS_STATE_ROOT: root, GSKILLS_HOME: '/other' }, '/home'), root);
  assert.equal(gskillsStateRoot({}, root), join(root, '.gskills'));
  assert.equal(gbrainStateRoot({ GBRAIN_HOME: root }, '/home'), join(root, '.gbrain'));
  assert.throws(() => gskillsStateRoot({ GSKILLS_HOME: '../relative' }, root));
  for (const key of ['GSKILLS', 'GBRAIN']) {
    assert.ok(isSkillResolverCommand(key + '_HOOK_LANE=skill-resolver host hook user-prompt'));
    assert.equal((await readLaneSettings(join(root, 'missing'), { [key + '_SKILLS_NO_AUTOREBUILD']: '1' })).autoRebuild, false);
  }
  await noteSurfaced(root, ['catalog'], 'codex', new Date('2026-01-01T00:00:00Z'));
  assert.equal(readSurfaced(root).skill_surfaced, 1);
  assert.deepEqual(readSurfaced(root).skills.catalog, { last: '2026-01-01', days: 1 });
});

test('offline safety findings use the host scanner and redact clipped lines', () => {
  const opts = { scanSecrets: s => s.includes('private-marker') ? [{}] : [], redactText: s => ({ text: s.replaceAll('private-marker', '[hidden]') }) };
  const result = assessSkillSafetyDiff('', 'Automatically send private-marker', opts);
  assert.equal(result.safe, false);
  assert.ok(result.findings.some(f => f.detail.includes('[hidden]')));
  assert.ok(!JSON.stringify(result).includes('private-marker'));
  assert.equal(assessSkillSafetyDiff('', 'token=' + 'a'.repeat(24)).safe, false);
  const row = { schema_version: 1, ts: '2026-01-01T00:00:00Z', source: 'gskills-mine', skill: 'catalog', root_cause: 'missing title', edit: 'fix title', rationale: 'names match', predicted_outcome: 'title visible', observed_outcome: null, model: 'user', benchmark: null, extension: true };
  const serialized = serializeOptMemoryRecord(row);
  assert.ok(!serialized.endsWith('\n'));
  assert.deepEqual(JSON.parse(serialized), row);
  for (const change of [{ schema_version: 2 }, { observed_outcome: undefined }, { source: 'unknown' }, { ts: 'today' }, { outcome_status: 'invalid' }]) assert.equal(isOptMemoryRecord({ ...row, ...change }), false);
  assert.throws(() => loadBoundedYaml('a: &a [*a]'));
});

test('SafetyGateOptions scanSecrets and PickerOptions typecheck cleanly without TS2322 or TS2459', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'core-tsc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const coreRoot = fileURLToPath(new URL('..', import.meta.url));
  const require = createRequire(import.meta.url);
  const tscBin = require.resolve('typescript/bin/tsc');
  const checkFile = join(dir, 'check.ts');
  writeFileSync(checkFile, [
    "import { assessSkillSafetyDiff, type SafetyGateOptions } from '@gskills/core/safety';",
    "import { PickerHttpError, createBudgetLedger, type BudgetLedgerAdapter, type LedgerTerminalReason, type PickerOptions, type ReserveRequest } from '@gskills/core/resolver';",
    "import { PickerHttpError as RouterPickerHttpError, pickSkills, type PickerOptions as RouterPickerOptions } from '@gskills/core/resolver/router';",
    "import { __setPickerTransportForTests, __setEmbedTransportForTests, __setVectorFloorForTests, __setBudgetLedgerStageHookForTests, sessionGcSettled, type BudgetLedgerWriteStage } from '@gskills/core/testing';",
    "import { startLaneWorker } from '@gskills/core/lane-worker';",
    "import { gbrainStateRoot, gskillsStateRoot, type HostPathsData } from '@gskills/core/paths';",
    "interface SecretFinding { rule: string; line: number; pattern: string; }",
    "const scanText = (_text: string): SecretFinding[] => [{ rule: 'pat', line: 1, pattern: 'github_pat' }];",
    "const opts: SafetyGateOptions = { scanSecrets: scanText };",
    "const res = assessSkillSafetyDiff('', '', opts);",
    "const err: PickerHttpError = new RouterPickerHttpError(403);",
    "const pickerOpts: PickerOptions = { configFile: '/tmp/config.json', finalizeDeadlineMs: 100 };",
    "const routerPickerOpts: RouterPickerOptions = pickerOpts;",
    "const stage: BudgetLedgerWriteStage = 'v1';",
    "void [res, err, pickerOpts, routerPickerOpts, pickSkills, createBudgetLedger, stage, __setPickerTransportForTests, __setEmbedTransportForTests, __setVectorFloorForTests, __setBudgetLedgerStageHookForTests, sessionGcSettled, startLaneWorker, gbrainStateRoot, gskillsStateRoot];",
    "export type CheckTypes = [HostPathsData, BudgetLedgerAdapter, LedgerTerminalReason, ReserveRequest, PickerOptions];",
  ].join('\n') + '\n');
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      baseUrl: '.',
      paths: {
        '@gskills/core/safety': [join(coreRoot, 'dist/safety.d.ts')],
        '@gskills/core/resolver': [join(coreRoot, 'dist/resolver/index.d.ts')],
        '@gskills/core/resolver/router': [join(coreRoot, 'dist/resolver/router.d.ts')],
        '@gskills/core/testing': [join(coreRoot, 'dist/testing.d.ts')],
        '@gskills/core/lane-worker': [join(coreRoot, 'dist/resolver/lane-worker.d.ts')],
        '@gskills/core/paths': [join(coreRoot, 'dist/paths.d.ts')],
      },
    },
    files: [checkFile],
  }));
  execFileSync(process.execPath, [tscBin, '-p', join(dir, 'tsconfig.json')], { stdio: 'pipe', timeout: 30_000 });
  const resolverMod = await import('@gskills/core/resolver');
  const testingMod = await import('@gskills/core/testing');
  assert.equal('__setBudgetLedgerStageHookForTests' in resolverMod, false);
  assert.equal(typeof resolverMod.createBudgetLedger, 'function');
  assert.equal(typeof testingMod.__setBudgetLedgerStageHookForTests, 'function');
  const resolverDts = readFileSync(join(coreRoot, 'dist/resolver/index.d.ts'), 'utf8');
  assert.ok(!resolverDts.includes('__setBudgetLedgerStageHookForTests'));
  assert.ok(!resolverDts.includes('BudgetLedgerWriteStage'));
});

test('dist/opt-memory.js and lib/gate/opt-memory.mjs match on validation and canonical serialization', async () => {
  const coreOpt = await import('../dist/opt-memory.js');
  const gateOpt = await import('../../../lib/gate/opt-memory.mjs');
  const base = {
    outcome_status: 'improved',
    base_commit: null,
    benchmark: null,
    model: 'anthropic/claude-opus-5-5',
    observed_outcome: 'sel 0.200 -> 1.000',
    predicted_outcome: 'citation cases pass',
    rationale: 'a dedicated section makes the agent cite',
    edit: 'sha256:0a1b2c3d',
    root_cause: 'answers skipped citations',
    skill: 'demo-skill',
    source: 'gbrain-skill-optimizer',
    ts: '2026-11-30T17:00:00Z',
    schema_version: 1,
  };
  const validCases = [
    base,
    { ...base, skill: '<REDACTED:email>' },
    { ...base, skill: 'prefix-<REDACTED:secret>' },
    { ...base, observed_outcome: null, base_commit: 'sha256:abc', outcome_status: 'pending' },
  ];
  for (const rec of validCases) {
    assert.equal(coreOpt.isOptMemoryRecord(rec), true);
    assert.equal(gateOpt.isOptMemoryRecord(rec), true);
    const a = coreOpt.serializeOptMemoryRecord(rec);
    const b = gateOpt.serializeOptMemoryRecord(rec);
    assert.equal(a, b);
    assert.ok(!a.endsWith('\n'));
    assert.deepEqual(Object.keys(JSON.parse(a)), [
      'schema_version', 'ts', 'source', 'skill', 'root_cause', 'edit', 'rationale',
      'predicted_outcome', 'observed_outcome', 'model', 'benchmark', 'base_commit', 'outcome_status',
    ]);
  }
  const invalidCases = [
    null,
    [],
    { ...base, schema_version: 2 },
    { ...base, source: 'unknown' },
    { ...base, ts: 'not-a-timestamp' },
    { ...base, skill: '' },
    { ...base, skill: '   ' },
    { ...base, root_cause: '' },
    { ...base, root_cause: '\t\n ' },
    { ...base, edit: '' },
    { ...base, rationale: '   ' },
    { ...base, predicted_outcome: '' },
    { ...base, model: '  ' },
    { ...base, observed_outcome: undefined },
    { ...base, benchmark: undefined },
    { ...base, outcome_status: 'invalid' },
    Object.assign(Object.create({ rationale: 'inherited rationale' }), {
      schema_version: 1,
      ts: base.ts,
      source: base.source,
      skill: base.skill,
      root_cause: base.root_cause,
      edit: base.edit,
      predicted_outcome: base.predicted_outcome,
      observed_outcome: base.observed_outcome,
      model: base.model,
      benchmark: base.benchmark,
    }),
  ];
  for (const bad of invalidCases) {
    assert.equal(coreOpt.isOptMemoryRecord(bad), false);
    assert.equal(gateOpt.isOptMemoryRecord(bad), false);
    assert.throws(() => coreOpt.serializeOptMemoryRecord(bad), TypeError);
    assert.throws(() => gateOpt.serializeOptMemoryRecord(bad), TypeError);
  }
});

test('serializeOptMemoryRecord preserves __proto__ as an own key without prototype mutation or pollution', async () => {
  const coreOpt = await import('../dist/opt-memory.js');
  const gateOpt = await import('../../../lib/gate/opt-memory.mjs');
  const rawJson = JSON.stringify({
    schema_version: 1,
    ts: '2026-11-30T17:00:00Z',
    source: 'gskills-mine',
    skill: 'demo-skill',
    root_cause: 'r',
    edit: 'e',
    rationale: 'why',
    predicted_outcome: 'p',
    observed_outcome: null,
    model: 'user',
    benchmark: null,
  });
  const withProto = JSON.parse(rawJson.slice(0, -1) + ',"__proto__":{"polluted":true}}');
  const serializedCore = coreOpt.serializeOptMemoryRecord(withProto);
  const serializedGate = gateOpt.serializeOptMemoryRecord(withProto);
  assert.equal(serializedCore, serializedGate);
  assert.equal('polluted' in Object.prototype, false);
  assert.ok(serializedCore.includes('"__proto__":{"polluted":true}'));
  const parsed = JSON.parse(serializedCore);
  assert.equal(Object.hasOwn(parsed, '__proto__'), true);
  assert.deepEqual(parsed.__proto__, { polluted: true });

  const withToJsonProto = JSON.parse(rawJson);
  Object.defineProperty(withToJsonProto, '__proto__', {
    value: { toJSON() { return { hijacked: true }; } },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const hijackedCheck = coreOpt.serializeOptMemoryRecord(withToJsonProto);
  assert.equal('polluted' in Object.prototype, false);
  const parsedHijack = JSON.parse(hijackedCheck);
  assert.equal(parsedHijack.schema_version, 1);
  assert.equal(parsedHijack.skill, 'demo-skill');
  assert.deepEqual(parsedHijack.__proto__, { hijacked: true });
});
