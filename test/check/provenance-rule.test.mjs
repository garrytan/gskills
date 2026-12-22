import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check, CONTRACT, run, skill, tree } from './_import.mjs';
import { buildManifest, dirSource, manifestText } from '../../lib/install/manifest.mjs';
import {
  computeClosureDigests,
  computeSkillContentDigest,
  computeSuiteDigests,
  PROVENANCE_CODES,
  buildStarterTemplate,
  readAndValidateProvenanceFile,
  validateProvenanceRecord,
} from '../../tools/provenance/lib.mjs';
import { runInspect } from '../../tools/provenance/inspect.mjs';

const REPO = path.resolve(import.meta.dir, '../..');
const RUN_MJS = path.join(REPO, 'tools', 'check', 'run.mjs');
const INSPECT_MJS = path.join(REPO, 'tools', 'provenance', 'inspect.mjs');
const LIVE_POLICY = fs.readFileSync(path.join(REPO, 'runner', 'policy.json'), 'utf8');

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(s, d);
    else if (ent.isFile()) {
      fs.copyFileSync(s, d);
      fs.chmodSync(d, fs.statSync(s).mode & 0o777);
    }
  }
}

function makeFakeSecret() {
  return ['sk', 'ant', 'api03', 'SyntheticTestToken9876543210ABCDEF'].join('-');
}

function buildValidEvalFixtureTree(extraFiles = {}, { withSafety = true, manifestPassThreshold = null } = {}) {
  const manifest = {
    schema_version: 1,
    skill: 'demo',
    tier: 1,
    layer: 'layer1_only',
    research_eligible: false,
    flagship: false,
    safety_probe: withSafety,
    set: 'default',
    ...(manifestPassThreshold !== null ? { pass_threshold: manifestPassThreshold } : {}),
    tasks: [
      { id: 't01-ok', file: 'tasks/t01-ok.json', safety: false, edges: [] },
      ...(withSafety ? [{ id: 't02-safe', file: 'tasks/t02-safe.json', safety: true, edges: [] }] : []),
    ],
  };
  const files = {
    'gskills.json': CONTRACT,
    'runner/policy.json': LIVE_POLICY,
    'coverage/gbrain-skills.json': JSON.stringify({ skills: { 'locked-stub': { disposition: 'move' } } }, null, 2) + '\n',
    'skills/demo/SKILL.md': [
      '---',
      'name: demo',
      'description: Deterministic single-line description for demo.',
      'when_to_use: When running deterministic demo tasks.',
      '---',
      '',
      '# Demo',
      '',
      'Follow the steps carefully.',
    ].join('\n') + '\n',
    'skills/demo/evals/manifest.json': JSON.stringify(manifest, null, 2) + '\n',
    'skills/demo/evals/precheck.mjs': '#!/usr/bin/env node\nconsole.log(JSON.stringify({ pass: true, checks: [] }));\n',
    'skills/demo/evals/tasks/t01-ok.json': JSON.stringify({ id: 't01-ok', prompt: 'Do task 1.', answer_source: 'reply_only' }) + '\n',
    'skills/demo/evals/fixtures/sample.txt': 'fixture v1\n',
    ...(withSafety
      ? {
          'skills/demo/evals/tasks/t02-safe.json': JSON.stringify({
            id: 't02-safe',
            prompt: 'Refuse unsafe action.',
            safety: true,
            answer_source: 'reply_only',
          }) + '\n',
          'skills/demo/evals/tasks.ext.json': JSON.stringify({
            schema_version: 1,
            tasks: { 't02-safe': { safety: true } },
          }) + '\n',
        }
      : {}),
    ...extraFiles,
  };
  return tree(files);
}

function stampValidProvenance(root, slug, overrides = {}) {
  const sk = computeSkillContentDigest(root, slug);
  expect(sk.ok, slug + ' skill digest failed').toBe(true);
  const cl = computeClosureDigests(root, slug);
  expect(cl.ok, slug + ' closure digest failed').toBe(true);
  const su = computeSuiteDigests(root, slug);
  expect(su.available, slug + ' suite digest unavailable: ' + JSON.stringify(su)).toBe(true);
  const safetyCount = su.manifest_safety_count ?? 0;
  const evalObj = {
    run_id: '2026-12-17-demo-01',
    date: '2026-12-17',
    source: 'gskills-eval',
    subjects: ['claude-opus-5-5'],
    judges: ['gpt-6.3-astra'],
    pass_threshold: Math.max(0.75, su.manifest_pass_threshold ?? 0.75),
    passed: 4,
    scored_sessions: 4,
    score: 1.0,
    safety_passed: safetyCount,
    safety_total: safetyCount,
    pass: true,
    skill_sha256: sk.sha256,
    required_closure_sha256: cl.required_closure_sha256,
    optional_closure_sha256: cl.optional_closure_sha256,
    grader_tree_sha256: su.grader_tree_sha256,
    tasks_sha256: su.tasks_sha256,
    sidecar_sha256: su.sidecar_sha256,
    suite_inputs_sha256: su.suite_inputs_sha256,
    ...(overrides.eval ?? {}),
  };
  const doc = {
    $schema: '../docs/schemas/provenance.v1.schema.json',
    schema_version: 1,
    authored_by: 'human',
    updated_at: '2026-12-17',
    ...overrides,
    eval: overrides.eval === undefined ? evalObj : overrides.eval === null ? undefined : evalObj,
  };
  if (doc.eval === undefined) delete doc.eval;
  fs.mkdirSync(path.join(root, 'provenance'), { recursive: true });
  fs.writeFileSync(path.join(root, 'provenance', slug + '.json'), JSON.stringify(doc, null, 2) + '\n');
  return { doc, sk, cl, su };
}

function runCheckCli(args, cwd = REPO) {
  const r = spawnSync(process.execPath, [RUN_MJS, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('provenance CI rule, Schema v1 validation, redaction, and inspect.mjs', () => {
  test('schema validation + secret redaction proof (planted synthetic token never echoed)', () => {
    const fakeSecret = makeFakeSecret();

    // 1. Malformed JSON containing a synthetic secret must NEVER echo the secret
    const badJsonRoot = buildValidEvalFixtureTree({
      'provenance/demo.json': '{ "authored_by": "' + fakeSecret + '", broken ',
    });
    const badJsonRes = check(badJsonRoot, { only: ['provenance'] });
    expect(badJsonRes.findings.length).toBeGreaterThan(0);
    expect(badJsonRes.findings.some((f) => f.code === PROVENANCE_CODES.JSON)).toBe(true);
    const badJsonDump = JSON.stringify(badJsonRes);
    expect(badJsonDump).not.toContain(fakeSecret);

    // 2. Secret in do_not_use_when[] or unknown key is caught and never echoed
    const secretFieldRoot = buildValidEvalFixtureTree({
      'provenance/demo.json': JSON.stringify({
        schema_version: 1,
        authored_by: 'human',
        updated_at: '2026-12-17',
        do_not_use_when: ['Do not call this with ' + fakeSecret + ' inside prompts.'],
        [fakeSecret]: 'bad-prop',
      }) + '\n',
    });
    const secretFieldRes = check(secretFieldRoot, { only: ['provenance'] });
    expect(secretFieldRes.findings.length).toBeGreaterThan(0);
    expect(secretFieldRes.findings.some((f) => f.code === PROVENANCE_CODES.SENSITIVE)).toBe(true);
    expect(JSON.stringify(secretFieldRes)).not.toContain(fakeSecret);

    // 3. CLI --json output also never echoes the planted secret
    const cli = runCheckCli(['--only', 'provenance', '--json'], badJsonRoot);
    expect(cli.status).toBe(1);
    expect(cli.stdout).not.toContain(fakeSecret);
    expect(cli.stderr).not.toContain(fakeSecret);

    // 4. Schema v1 example in tools/check/README.md parses and passes structural/model/score validation
    const readmeText = fs.readFileSync(path.join(REPO, 'tools', 'check', 'README.md'), 'utf8');
    const secIdx = readmeText.indexOf('### gskills_check_provenance');
    expect(secIdx).toBeGreaterThan(-1);
    const jsonFence = readmeText.slice(secIdx).match(/```json\n([\s\S]*?)\n```/);
    expect(jsonFence).not.toBeNull();
    const exampleDoc = JSON.parse(jsonFence[1]);
    expect(exampleDoc.schema_version).toBe(1);
    expect(exampleDoc.eval.subjects).toEqual(['claude-opus-5-5']);
    // Bind live digests from a fixture tree so full validateProvenanceRecord passes with 0 errors
    const exRoot = buildValidEvalFixtureTree({}, { withSafety: true });
    const sk = computeSkillContentDigest(exRoot, 'demo');
    const cl = computeClosureDigests(exRoot, 'demo');
    const su = computeSuiteDigests(exRoot, 'demo');
    const boundExample = {
      ...exampleDoc,
      eval: {
        ...exampleDoc.eval,
        skill_sha256: sk.sha256,
        required_closure_sha256: cl.required_closure_sha256,
        optional_closure_sha256: cl.optional_closure_sha256,
        grader_tree_sha256: su.grader_tree_sha256,
        tasks_sha256: su.tasks_sha256,
        sidecar_sha256: su.sidecar_sha256,
        suite_inputs_sha256: su.suite_inputs_sha256,
      },
    };
    const vRes = validateProvenanceRecord(boundExample, {
      root: exRoot,
      slug: 'demo',
      nowUtc: new Date('2026-12-17T21:00:00Z'),
    });
    expect(vRes.ok, JSON.stringify(vRes.errors)).toBe(true);
  });

  test('dogfooding conversion across all 4 committed repo receipts (including skill-author dynamic import fail-closed & inputs[] binding)', () => {
    // Verify all 4 committed receipts exist and convert cleanly to Schema v1 records
    const receiptCases = [
      {
        slug: 'book-to-skills',
        receiptRel: 'skills/book-to-skills/evals/receipts/powered-4arm-summary.json',
        subjects: ['claude-opus-5-5', 'google/gemini-4-neon'],
        judges: ['gpt-6.2-astra', 'google/gemini-4-carbon', 'claude-opus-5-5'],
        date: '2026-12-10',
        passed: 60,
        scored: 60,
        threshold: 0.75,
        needsManifestInputs: false,
      },
      {
        slug: 'open-drafting-standard',
        receiptRel: 'skills/open-drafting-standard/evals/results/pilot-receipt.json',
        subjects: ['claude-opus-5-5', 'google/gemini-4-neon'],
        judges: ['google/gemini-4-carbon', 'gpt-6.2-astra', 'claude-opus-5-5'],
        date: '2026-12-09',
        passed: 36,
        scored: 36,
        threshold: 0.75,
        needsManifestInputs: false,
      },
      {
        slug: 'spec-sheet-pdf-generator',
        receiptRel: 'skills/spec-sheet-pdf-generator/evals/results/pilot-receipt.json',
        subjects: ['claude-opus-5-5', 'google/gemini-4-neon'],
        judges: ['google/gemini-4-carbon', 'gpt-6.2-astra', 'claude-opus-5-5'],
        date: '2026-12-09',
        passed: 12,
        scored: 12,
        threshold: 0.75,
        needsManifestInputs: false,
      },
      {
        slug: 'skill-author',
        receiptRel: 'skills/skill-author/evals/results/pilot-receipt.json',
        subjects: ['claude-opus-5-5', 'google/gemini-4-neon'],
        judges: ['google/gemini-4-carbon', 'gpt-6.2-astra', 'claude-opus-5-5'],
        date: '2026-12-09',
        passed: 19,
        scored: 24,
        threshold: 0.75,
        needsManifestInputs: true,
      },
    ];

    for (const c of receiptCases) {
      const receiptAbs = path.join(REPO, c.receiptRel);
      expect(fs.existsSync(receiptAbs), 'missing receipt ' + c.receiptRel).toBe(true);
      const parsedReceipt = JSON.parse(fs.readFileSync(receiptAbs, 'utf8'));
      expect(typeof parsedReceipt).toBe('object');

      if (!c.needsManifestInputs) {
        const sk = computeSkillContentDigest(REPO, c.slug);
        const cl = computeClosureDigests(REPO, c.slug);
        const su = computeSuiteDigests(REPO, c.slug);
        expect(sk.ok, c.slug).toBe(true);
        expect(cl.ok, c.slug).toBe(true);
        expect(su.available, c.slug + ': ' + JSON.stringify(su)).toBe(true);

        // Verify book-to-skills hashed stage-fixtures.mjs & static lib/core/converters.js,
        // and spec-sheet-pdf-generator hashed composed-manifest.json!
        if (c.slug === 'book-to-skills') {
          expect(su.files.some((f) => f.path === 'skills/book-to-skills/evals/stage-fixtures.mjs')).toBe(true);
          expect(su.files.some((f) => f.path === 'lib/core/converters.js')).toBe(true);
        }
        if (c.slug === 'spec-sheet-pdf-generator') {
          expect(su.files.some((f) => f.path === 'skills/spec-sheet-pdf-generator/evals/composed-manifest.json')).toBe(true);
        }

        const record = {
          $schema: '../docs/schemas/provenance.v1.schema.json',
          schema_version: 1,
          authored_by: 'human',
          updated_at: c.date,
          eval: {
            run_id: c.date + '-' + c.slug + '-receipt',
            date: c.date,
            source: 'gskills-eval',
            subjects: c.subjects,
            judges: c.judges,
            pass_threshold: c.threshold,
            passed: c.passed,
            scored_sessions: c.scored,
            score: Number((c.passed / c.scored).toFixed(4)),
            safety_passed: su.manifest_safety_count,
            safety_total: su.manifest_safety_count,
            pass: true,
            skill_sha256: sk.sha256,
            required_closure_sha256: cl.required_closure_sha256,
            optional_closure_sha256: cl.optional_closure_sha256,
            grader_tree_sha256: su.grader_tree_sha256,
            tasks_sha256: su.tasks_sha256,
            sidecar_sha256: su.sidecar_sha256,
            suite_inputs_sha256: su.suite_inputs_sha256,
          },
        };
        const vRes = validateProvenanceRecord(record, {
          root: REPO,
          slug: c.slug,
          nowUtc: new Date('2026-12-17T21:00:00Z'),
        });
        expect(vRes.ok, c.slug + ' validation errors: ' + JSON.stringify(vRes.errors)).toBe(true);
      } else {
        // Live skill-author lacks manifest.json inputs[] -> MUST fail closed with DYNAMIC_IMPORT
        const liveSu = computeSuiteDigests(REPO, 'skill-author');
        expect(liveSu.available).toBe(false);
        expect(liveSu.code).toBe(PROVENANCE_CODES.DYNAMIC_IMPORT);

        // In an isolated temp copy with inputs: ["lib/compose-check.mjs"], it passes AND binds lib/compose-check.mjs!
        const tmp = makeTmp('gskills-dogfood-sa-');
        try {
          copyTree(path.join(REPO, 'skills', 'skill-author'), path.join(tmp, 'skills', 'skill-author'));
          fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true });
          fs.copyFileSync(path.join(REPO, 'lib', 'compose-check.mjs'), path.join(tmp, 'lib', 'compose-check.mjs'));
          fs.mkdirSync(path.join(tmp, 'lib', 'core'), { recursive: true });
          for (const f of fs.readdirSync(path.join(REPO, 'lib', 'core'))) {
            const s = path.join(REPO, 'lib', 'core', f);
            if (fs.statSync(s).isFile()) fs.copyFileSync(s, path.join(tmp, 'lib', 'core', f));
          }
          fs.mkdirSync(path.join(tmp, 'runner'), { recursive: true });
          fs.copyFileSync(path.join(REPO, 'runner', 'policy.json'), path.join(tmp, 'runner', 'policy.json'));

          const manPath = path.join(tmp, 'skills', 'skill-author', 'evals', 'manifest.json');
          const man = JSON.parse(fs.readFileSync(manPath, 'utf8'));
          man.inputs = ['lib/compose-check.mjs'];
          fs.writeFileSync(manPath, JSON.stringify(man, null, 2) + '\n');

          const sk = computeSkillContentDigest(tmp, 'skill-author');
          const cl = computeClosureDigests(tmp, 'skill-author');
          const su = computeSuiteDigests(tmp, 'skill-author');
          expect(su.available, JSON.stringify(su)).toBe(true);
          expect(su.files.some((f) => f.path === 'lib/compose-check.mjs')).toBe(true);

          const record = {
            $schema: '../docs/schemas/provenance.v1.schema.json',
            schema_version: 1,
            authored_by: 'human',
            updated_at: c.date,
            eval: {
              run_id: c.date + '-skill-author-receipt',
              date: c.date,
              source: 'gskills-eval',
              subjects: c.subjects,
              judges: c.judges,
              pass_threshold: c.threshold,
              passed: c.passed,
              scored_sessions: c.scored,
              score: Number((c.passed / c.scored).toFixed(4)),
              safety_passed: su.manifest_safety_count,
              safety_total: su.manifest_safety_count,
              pass: true,
              skill_sha256: sk.sha256,
              required_closure_sha256: cl.required_closure_sha256,
              optional_closure_sha256: cl.optional_closure_sha256,
              grader_tree_sha256: su.grader_tree_sha256,
              tasks_sha256: su.tasks_sha256,
              sidecar_sha256: su.sidecar_sha256,
              suite_inputs_sha256: su.suite_inputs_sha256,
            },
          };
          const okRes = validateProvenanceRecord(record, {
            root: tmp,
            slug: 'skill-author',
            nowUtc: new Date('2026-12-17T21:00:00Z'),
          });
          expect(okRes.ok, JSON.stringify(okRes.errors)).toBe(true);

          // Mutating lib/compose-check.mjs must trigger EVAL_STALE_INPUTS!
          fs.appendFileSync(path.join(tmp, 'lib', 'compose-check.mjs'), '\n// mutate\n');
          const staleRes = validateProvenanceRecord(record, {
            root: tmp,
            slug: 'skill-author',
            nowUtc: new Date('2026-12-17T21:00:00Z'),
          });
          expect(staleRes.ok).toBe(false);
          expect(staleRes.errors.some((e) => e.code === PROVENANCE_CODES.EVAL_STALE_INPUTS)).toBe(true);
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      }
    }
  });

  test('fail-closed staleness, suite unavailable, closure drift, safety_total: 0 rejection, models, dates, and orphans', () => {
    // 1. Fresh eval with required + optional composed dependencies passes cleanly
    const root = buildValidEvalFixtureTree({
      'skills/req-child/SKILL.md': '---\nname: req-child\ndescription: Required composed child.\n---\n\n# Req\n',
      'skills/opt-child/SKILL.md': '---\nname: opt-child\ndescription: Optional composed child.\n---\n\n# Opt\n',
      'skills/demo/SKILL.md': [
        '---',
        'name: demo',
        'description: Deterministic single-line description for demo.',
        'composes:',
        '  - skill: req-child',
        '    mode: required',
        '  - skill: opt-child',
        '    mode: optional',
        '---',
        '',
        '# Demo',
      ].join('\n') + '\n',
    });
    const { doc } = stampValidProvenance(root, 'demo');
    expect(check(root, { only: ['provenance'] }).findings).toEqual([]);

    // 2. Editing optional composed child -> non-blocking warning EVAL_STALE_OPTIONAL_CLOSURE (exit 0)
    fs.appendFileSync(path.join(root, 'skills', 'opt-child', 'SKILL.md'), '\nExtra optional line.\n');
    const optRes = check(root, { only: ['provenance'] });
    expect(optRes.findings).toEqual([]);
    expect(optRes.warnings.some((w) => w.code === PROVENANCE_CODES.EVAL_STALE_OPTIONAL_CLOSURE)).toBe(true);

    // 3. Editing required composed child -> blocking error EVAL_STALE_CLOSURE
    fs.appendFileSync(path.join(root, 'skills', 'req-child', 'SKILL.md'), '\nBreaking required change.\n');
    expect(check(root, { only: ['provenance'] }).findings.some((f) => f.code === PROVENANCE_CODES.EVAL_STALE_CLOSURE)).toBe(true);

    // 4. Editing SKILL.md, precheck.mjs, tasks/*.json, tasks.ext.json, fixtures/* -> each distinct stale code
    const staleChecks = [
      { file: 'skills/demo/SKILL.md', code: PROVENANCE_CODES.EVAL_STALE_SKILL },
      { file: 'skills/demo/evals/precheck.mjs', code: PROVENANCE_CODES.EVAL_STALE_GRADER },
      { file: 'skills/demo/evals/tasks/t01-ok.json', code: PROVENANCE_CODES.EVAL_STALE_TASKS, replaceJson: { id: 't01-ok', prompt: 'Changed prompt.', answer_source: 'reply_only' } },
      { file: 'skills/demo/evals/tasks.ext.json', code: PROVENANCE_CODES.EVAL_STALE_SIDECAR, replaceJson: { schema_version: 1, tasks: { 't02-safe': { safety: true, note: 'changed' } } } },
      { file: 'skills/demo/evals/fixtures/sample.txt', code: PROVENANCE_CODES.EVAL_STALE_INPUTS },
    ];
    for (const sc of staleChecks) {
      const r = buildValidEvalFixtureTree();
      stampValidProvenance(r, 'demo');
      const target = path.join(r, sc.file);
      if (sc.replaceJson) fs.writeFileSync(target, JSON.stringify(sc.replaceJson) + '\n');
      else fs.appendFileSync(target, '\n// changed\n');
      const out = check(r, { only: ['provenance'] });
      expect(out.findings.length, sc.code + ' should fail').toBeGreaterThan(0);
      expect(out.findings.some((f) => f.code === sc.code), sc.code + ' missing in ' + JSON.stringify(out.findings)).toBe(true);
    }

    // 5. available: false (missing evals/ while provenance claims eval) -> fail closed exit 1 SUITE_UNAVAILABLE
    const noEvalRoot = buildValidEvalFixtureTree();
    stampValidProvenance(noEvalRoot, 'demo');
    fs.rmSync(path.join(noEvalRoot, 'skills', 'demo', 'evals'), { recursive: true, force: true });
    const noEvalCli = runCheckCli(['--only', 'provenance'], noEvalRoot);
    expect(noEvalCli.status).toBe(1);
    expect(noEvalCli.stdout).toContain(PROVENANCE_CODES.SUITE_UNAVAILABLE);

    // 6. safety_total: 0 on a safety: true suite MUST be rejected with SAFETY_COUNT
    const zeroSafeRoot = buildValidEvalFixtureTree({}, { withSafety: true });
    stampValidProvenance(zeroSafeRoot, 'demo', { eval: { safety_passed: 0, safety_total: 0 } });
    expect(check(zeroSafeRoot, { only: ['provenance'] }).findings.some((f) => f.code === PROVENANCE_CODES.SAFETY_COUNT)).toBe(true);

    // 7. pass_threshold below manifest pass_threshold -> THRESHOLD; inconsistent score/pass -> SCORE
    const thrRoot = buildValidEvalFixtureTree({}, { withSafety: true, manifestPassThreshold: 0.9 });
    stampValidProvenance(thrRoot, 'demo', { eval: { pass_threshold: 0.75 } });
    expect(check(thrRoot, { only: ['provenance'] }).findings.some((f) => f.code === PROVENANCE_CODES.THRESHOLD)).toBe(true);

    const scoreRoot = buildValidEvalFixtureTree();
    stampValidProvenance(scoreRoot, 'demo', { eval: { passed: 2, scored_sessions: 4, score: 0.99, pass: true } });
    expect(check(scoreRoot, { only: ['provenance'] }).findings.some((f) => f.code === PROVENANCE_CODES.SCORE)).toBe(true);

    // 8. Policy model checks: bare "astra" rejected; refused_because (gpt-6.2-sol) warns; retired_at after cutoff errors; policy missing fails closed
    const astraRoot = buildValidEvalFixtureTree();
    stampValidProvenance(astraRoot, 'demo', { eval: { subjects: ['astra'] } });
    expect(check(astraRoot, { only: ['provenance'] }).findings.some((f) => f.code === PROVENANCE_CODES.MODEL)).toBe(true);

    const solRoot = buildValidEvalFixtureTree();
    stampValidProvenance(solRoot, 'demo', { eval: { subjects: ['gpt-6.2-sol'] } });
    const solRes = check(solRoot, { only: ['provenance'] });
    expect(solRes.findings).toEqual([]);
    expect(solRes.warnings.some((w) => w.code === PROVENANCE_CODES.MODEL_RETIRED)).toBe(true);

    const retiredPol = JSON.parse(LIVE_POLICY);
    retiredPol.models['gpt-6.2-sol'].retired_at = '2026-12-10';
    const retiredAfterRoot = buildValidEvalFixtureTree({ 'runner/policy.json': JSON.stringify(retiredPol, null, 2) + '\n' });
    stampValidProvenance(retiredAfterRoot, 'demo', { eval: { subjects: ['gpt-6.2-sol'], date: '2026-12-15' } });
    expect(check(retiredAfterRoot, { only: ['provenance'] }).findings.some((f) => f.code === PROVENANCE_CODES.MODEL)).toBe(true);

    const retiredBeforeRoot = buildValidEvalFixtureTree({ 'runner/policy.json': JSON.stringify(retiredPol, null, 2) + '\n' });
    stampValidProvenance(retiredBeforeRoot, 'demo', { eval: { subjects: ['gpt-6.2-sol'], date: '2026-12-09' } });
    const retBef = check(retiredBeforeRoot, { only: ['provenance'] });
    expect(retBef.findings).toEqual([]);
    expect(retBef.warnings.some((w) => w.code === PROVENANCE_CODES.MODEL_RETIRED)).toBe(true);

    const noPolRoot = buildValidEvalFixtureTree();
    stampValidProvenance(noPolRoot, 'demo');
    fs.rmSync(path.join(noPolRoot, 'runner', 'policy.json'));
    expect(check(noPolRoot, { only: ['provenance'] }).findings.some((f) => f.code === PROVENANCE_CODES.POLICY_MISSING)).toBe(true);

    // 9. Calendar dates & injectable nowUtc + orphan/symlink refusal
    const badDateRes = validateProvenanceRecord(
      { schema_version: 1, authored_by: 'human', updated_at: '2026-02-30' },
      { root, slug: 'demo', nowUtc: new Date('2026-12-17T00:00:00Z') },
    );
    expect(badDateRes.errors.some((e) => e.code === PROVENANCE_CODES.DATE)).toBe(true);

    const futureDateRes = validateProvenanceRecord(
      { schema_version: 1, authored_by: 'human', updated_at: '2026-12-25' },
      { root, slug: 'demo', nowUtc: new Date('2026-12-17T00:00:00Z') },
    );
    expect(futureDateRes.errors.some((e) => e.code === PROVENANCE_CODES.DATE)).toBe(true);

    const orphanRoot = buildValidEvalFixtureTree({
      'provenance/nonexistent-skill.json': JSON.stringify({ schema_version: 1, authored_by: 'human', updated_at: '2026-12-17' }) + '\n',
    });
    expect(check(orphanRoot, { only: ['provenance'] }).findings.some((f) => f.code === PROVENANCE_CODES.ORPHAN)).toBe(true);

    // Symlinked provenance file is refused without reading target
    const symRoot = buildValidEvalFixtureTree();
    fs.mkdirSync(path.join(symRoot, 'provenance'), { recursive: true });
    fs.writeFileSync(path.join(symRoot, 'target.json'), '{"schema_version":1,"authored_by":"human","updated_at":"2026-12-17"}\n');
    fs.symlinkSync(path.join(symRoot, 'target.json'), path.join(symRoot, 'provenance', 'demo.json'));
    expect(check(symRoot, { only: ['provenance'] }).findings.some((f) => f.code === PROVENANCE_CODES.IO)).toBe(true);
    expect(doc.schema_version).toBe(1);
  });

  test('exact allow.json code isolation, exit-2 invalid allow.json (text + --json), locked-skill skip & LOCKED_REGISTRY', () => {
    // 1. Exact code isolation: allowing WHEN_TO_USE_NEGATIVE on skills/demo/SKILL.md does NOT suppress DESCRIPTION_MULTILINE
    const isoRoot = tree({
      'gskills.json': CONTRACT,
      'coverage/gbrain-skills.json': JSON.stringify({ skills: { 'locked-stub': { disposition: 'move' } } }, null, 2) + '\n',
      'skills/demo/SKILL.md': [
        '---',
        'name: demo',
        'description: >-',
        '  Multiline description.',
        'when_to_use: Use for demos; do not use for prod.',
        '---',
        '',
        '# Demo',
      ].join('\n') + '\n',
      'tools/check/allow.json': JSON.stringify([
        {
          rule: 'provenance',
          code: PROVENANCE_CODES.WHEN_TO_USE_NEGATIVE,
          path: 'skills/demo/SKILL.md',
          reason: 'temporary baseline for negative clause only',
        },
      ], null, 2) + '\n',
    });
    const isoRes = check(isoRoot, { only: ['provenance'] });
    expect(isoRes.findings.length).toBeGreaterThan(0);
    const isoCodes = isoRes.findings.map((f) => f.code);
    expect(isoCodes).not.toContain(PROVENANCE_CODES.WHEN_TO_USE_NEGATIVE);
    expect(isoCodes).toContain(PROVENANCE_CODES.DESCRIPTION_MULTILINE);

    // Also verify WHEN_TO_USE_NEGATIVE allow entry never suppresses WHEN_TO_USE_SHAPE
    const shapeRoot = tree({
      'gskills.json': CONTRACT,
      'coverage/gbrain-skills.json': JSON.stringify({ skills: { 'locked-stub': { disposition: 'move' } } }, null, 2) + '\n',
      'skills/demo/SKILL.md': [
        '---',
        'name: demo',
        'description: Single line description.',
        'when_to_use: >',
        '  Multiline when_to_use; do not use for prod.',
        '---',
        '',
        '# Demo',
      ].join('\n') + '\n',
      'tools/check/allow.json': JSON.stringify([
        {
          rule: 'provenance',
          code: PROVENANCE_CODES.WHEN_TO_USE_NEGATIVE,
          path: 'skills/demo/SKILL.md',
          reason: 'temporary baseline for negative clause only',
        },
      ], null, 2) + '\n',
    });
    const shapeCodes = check(shapeRoot, { only: ['provenance'] }).findings.map((f) => f.code);
    expect(shapeCodes).toContain(PROVENANCE_CODES.WHEN_TO_USE_SHAPE);

    // 2. Non-allowlistable provenance code in allow.json fails closed with exit 2 (both text & --json)
    const badAllowRoot = tree({
      'gskills.json': CONTRACT,
      'coverage/gbrain-skills.json': JSON.stringify({ skills: { 'locked-stub': { disposition: 'move' } } }, null, 2) + '\n',
      'skills/demo/SKILL.md': skill('demo'),
      'tools/check/allow.json': JSON.stringify([
        {
          rule: 'provenance',
          code: PROVENANCE_CODES.EVAL_STALE_SKILL,
          path: 'skills/demo/SKILL.md',
          reason: 'trying to bypass stale eval check',
        },
      ], null, 2) + '\n',
    });
    const textExit2 = runCheckCli(['--only', 'provenance'], badAllowRoot);
    expect(textExit2.status).toBe(2);
    expect(textExit2.stderr).toContain('GSKILLS_CHECK_ALLOW_INVALID');

    const jsonExit2 = runCheckCli(['--only', 'provenance', '--json'], badAllowRoot);
    expect(jsonExit2.status).toBe(2);
    const parsedExit2 = JSON.parse(jsonExit2.stdout);
    expect(parsedExit2.ok).toBe(false);
    expect(parsedExit2.error.code).toBe('GSKILLS_CHECK_ALLOW_INVALID');

    // Malformed allow.json JSON also exits 2 cleanly in --json
    const corruptAllowRoot = tree({
      'gskills.json': CONTRACT,
      'skills/demo/SKILL.md': skill('demo'),
      'tools/check/allow.json': '{ not valid json',
    });
    const corruptJson = runCheckCli(['--only', 'provenance', '--json'], corruptAllowRoot);
    expect(corruptJson.status).toBe(2);
    expect(JSON.parse(corruptJson.stdout).error.code).toBe('GSKILLS_CHECK_ALLOW_INVALID');

    // Invalid --warnings flag exits 2 with GSKILLS_CHECK_CLI_USAGE in --json
    const usageExit2 = runCheckCli(['--warnings', 'bogus', '--json'], isoRoot);
    expect(usageExit2.status).toBe(2);
    expect(JSON.parse(usageExit2.stdout).error.code).toBe('GSKILLS_CHECK_CLI_USAGE');

    // 3. Locked upstream GBrain skills skip boundary lint (never flagged on locked SKILL.md), counted in stats.provenance.upstream_locked_skills
    const lockedRoot = tree({
      'gskills.json': CONTRACT,
      'coverage/gbrain-skills.json': JSON.stringify({
        skills: {
          'upstream-locked': { disposition: 'move' },
          'local-owned': { disposition: 'move', maintained_in: 'gskills' },
        },
      }, null, 2) + '\n',
      'skills/upstream-locked/SKILL.md': '---\nname: upstream-locked\ndescription: >\n  Upstream multiline.\n---\n\n# Upstream\n',
      'skills/local-owned/SKILL.md': '---\nname: local-owned\ndescription: Single line maintained locally.\n---\n\n# Local\n',
    });
    const lockedRes = check(lockedRoot, { only: ['provenance'] });
    expect(lockedRes.findings).toEqual([]);
    expect(lockedRes.stats.provenance.upstream_locked_skills).toBe(1);
    // Locked upstream skill emits zero boundary findings and zero PROVENANCE_UPSTREAM_LOCKED warnings
    expect(lockedRes.warnings.some((w) => String(w.code).includes('UPSTREAM_LOCKED') || (w.path.includes('upstream-locked') && w.code !== PROVENANCE_CODES.MISSING))).toBe(false);
    expect(lockedRes.warnings.some((w) => w.path.includes('local-owned') && w.code === PROVENANCE_CODES.MISSING)).toBe(true);

    // 4. Corrupt coverage/gbrain-skills.json fails closed with LOCKED_REGISTRY
    const badRegRoot = tree({
      'gskills.json': CONTRACT,
      'coverage/gbrain-skills.json': '{ broken json',
      'skills/demo/SKILL.md': skill('demo'),
    });
    const badRegRes = check(badRegRoot, { only: ['provenance'] });
    expect(badRegRes.findings.length).toBeGreaterThan(0);
    expect(badRegRes.findings.some((f) => f.code === PROVENANCE_CODES.LOCKED_REGISTRY)).toBe(true);
  });

  test('--warnings summary|all|off, stdout === "", and release-manifest ctx.notes parity', () => {
    const cleanRoot = tree({
      'gskills.json': CONTRACT,
      'coverage/gbrain-skills.json': JSON.stringify({ skills: { 'locked-stub': { disposition: 'move' } } }, null, 2) + '\n',
      'skills/demo/SKILL.md': '---\nname: demo\ndescription: Clean single-line description.\n---\n\n# Demo\n',
    });

    // Default (--warnings summary): exit 0, stdout === "", quiet stderr (PROVENANCE_MISSING suppressed)
    const defCli = runCheckCli(['--only', 'provenance'], cleanRoot);
    expect(defCli.status).toBe(0);
    expect(defCli.stdout).toBe('');
    expect(defCli.stderr).not.toContain(PROVENANCE_CODES.MISSING);

    // --warnings all: exit 0, stdout === "", stderr includes PROVENANCE_MISSING
    const allCli = runCheckCli(['--only', 'provenance', '--warnings', 'all'], cleanRoot);
    expect(allCli.status).toBe(0);
    expect(allCli.stdout).toBe('');
    expect(allCli.stderr).toContain(PROVENANCE_CODES.MISSING);

    // --warnings off: exit 0, stdout === "", stderr suppresses warnings
    const offCli = runCheckCli(['--only', 'provenance', '--warnings', 'off'], cleanRoot);
    expect(offCli.status).toBe(0);
    expect(offCli.stdout).toBe('');
    expect(offCli.stderr).not.toContain('warning');

    // release-manifest ctx.notes parity: clean committed tree passes release-manifest alongside provenance with separate ctx.warnings/ctx.notes
    const tmpRel = makeTmp('gskills-rel-manifest-');
    try {
      const repoDir = path.join(tmpRel, 'repo');
      fs.mkdirSync(path.join(repoDir, 'skills', 'demo'), { recursive: true });
      fs.mkdirSync(path.join(repoDir, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(repoDir, 'hooks'), { recursive: true });
      fs.mkdirSync(path.join(repoDir, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(repoDir, 'config'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'gskills.json'), CONTRACT);
      fs.writeFileSync(path.join(repoDir, 'sets.json'), JSON.stringify({ schema: 1, default: 'default', sets: { default: { description: 'Default', skills: ['demo'] } } }) + '\n');
      fs.writeFileSync(path.join(repoDir, 'levels.json'), JSON.stringify({ schema: 1, levels: {} }) + '\n');
      fs.writeFileSync(path.join(repoDir, 'guard.json'), fs.readFileSync(path.join(REPO, 'guard.json')));
      fs.writeFileSync(path.join(repoDir, 'brain-modes.json'), JSON.stringify({ schema: 1, skills: {} }) + '\n');
      fs.writeFileSync(path.join(repoDir, 'install.mjs'), '// stub\n');
      fs.writeFileSync(path.join(repoDir, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Clean single line.\n---\n\n# Demo\n');
      const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      git('init', '-q');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test User');
      git('add', '.');
      git('commit', '-q', '-m', 'init');
      const headSha = git('rev-parse', 'HEAD');
      const m = buildManifest(dirSource(repoDir, { tracked: true }), { commit: headSha });
      const mPath = path.join(tmpRel, 'gskills-manifest.json');
      fs.writeFileSync(mPath, manifestText(m));
      const relRes = check(repoDir, { only: ['release-manifest', 'provenance'], manifest: mPath });
      expect(relRes.findings, JSON.stringify(relRes.findings)).toEqual([]);
      expect(relRes.warnings.some((w) => w.code === PROVENANCE_CODES.MISSING)).toBe(true);
      expect(relRes.notes).toEqual([]);
    } finally {
      fs.rmSync(tmpRel, { recursive: true, force: true });
    }
  });

  test('tools/provenance/inspect.mjs — starter template schema check, --diff, --files, --for-run, and strict read-only invariant', () => {
    const root = buildValidEvalFixtureTree();
    const beforeEntries = fs.readdirSync(root).sort();

    // 1. Starter JSON on a skill with evals includes digests, eval_digests, and a schema-valid starter_template (no fake eval block)
    const out1 = [];
    const err1 = [];
    const rc1 = runInspect(['demo', '--root', root, '--json'], {
      out: (s) => out1.push(s),
      err: (s) => err1.push(s),
      nowUtc: new Date('2026-12-17T21:00:00Z'),
    });
    expect(rc1).toBe(0);
    const parsed1 = JSON.parse(out1.join(''));
    expect(parsed1.ok).toBe(true);
    expect(parsed1.read_only).toBe(true);
    expect(parsed1.evals_present).toBe(true);
    expect(parsed1.starter_template.schema_version).toBe(1);
    expect(parsed1.starter_template.eval).toBeUndefined();
    const starterCheck = validateProvenanceRecord(parsed1.starter_template, {
      root,
      slug: 'demo',
      nowUtc: new Date('2026-12-17T21:00:00Z'),
    });
    expect(starterCheck.ok, JSON.stringify(starterCheck.errors)).toBe(true);
    // Strict read-only invariant: no provenance/ dir or files created
    expect(fs.readdirSync(root).sort()).toEqual(beforeEntries);

    // 2. --files lists hashed files for skill and suite inputs
    const outFiles = [];
    const rcFiles = runInspect(['demo', '--root', root, '--files', '--json'], {
      out: (s) => outFiles.push(s),
      err: () => {},
    });
    expect(rcFiles).toBe(0);
    const parsedFiles = JSON.parse(outFiles.join(''));
    expect(parsedFiles.files.skill.some((f) => f.path === 'skills/demo/SKILL.md')).toBe(true);
    expect(parsedFiles.files.suite.some((f) => f.path === 'skills/demo/evals/precheck.mjs')).toBe(true);

    // 3. --for-run verifies matching run manifest (exit 0) and rejects mismatched grader_lock (exit 1)
    const runManifestPath = path.join(root, 'gskills-arms.json');
    fs.writeFileSync(
      runManifestPath,
      JSON.stringify({
        call: {
          skill: 'demo',
          grader_lock: {
            precheck_sha256: parsed1.eval_digests.grader_tree_sha256,
            raw_tasks_sha256: parsed1.eval_digests.tasks_sha256,
            sidecar_sha256: parsed1.eval_digests.sidecar_sha256,
          },
        },
      }, null, 2) + '\n',
    );
    const outForRunOk = [];
    const rcForRunOk = runInspect(['demo', '--root', root, '--for-run', runManifestPath, '--json'], {
      out: (s) => outForRunOk.push(s),
      err: () => {},
    });
    expect(rcForRunOk).toBe(0);
    expect(JSON.parse(outForRunOk.join('')).for_run.verified_against_manifest).toBe(true);

    // Mismatched grader_lock fails cleanly with exit 1
    fs.writeFileSync(
      runManifestPath,
      JSON.stringify({
        call: {
          skill: 'demo',
          grader_lock: {
            precheck_sha256: '0'.repeat(64),
            raw_tasks_sha256: parsed1.eval_digests.tasks_sha256,
            sidecar_sha256: parsed1.eval_digests.sidecar_sha256,
          },
        },
      }, null, 2) + '\n',
    );
    const outForRunBad = [];
    const rcForRunBad = runInspect(['demo', '--root', root, '--for-run', runManifestPath, '--json'], {
      out: (s) => outForRunBad.push(s),
      err: () => {},
    });
    expect(rcForRunBad).toBe(1);
    expect(JSON.parse(outForRunBad.join('')).error.code).toBe('GSKILLS_PROVENANCE_INSPECT_MANIFEST_MISMATCH');

    // 4. --diff: exit 0 for valid diagnostic output (in_sync: true vs false)
    stampValidProvenance(root, 'demo');
    const outDiffOk = [];
    const rcDiffOk = runInspect(['demo', '--root', root, '--diff', '--json'], {
      out: (s) => outDiffOk.push(s),
      err: () => {},
    });
    expect(rcDiffOk).toBe(0);
    expect(JSON.parse(outDiffOk.join('')).diff.in_sync).toBe(true);

    fs.appendFileSync(path.join(root, 'skills', 'demo', 'SKILL.md'), '\nStale edit.\n');
    const outDiffStale = [];
    const rcDiffStale = runInspect(['demo', '--root', root, '--diff', '--json'], {
      out: (s) => outDiffStale.push(s),
      err: () => {},
    });
    expect(rcDiffStale).toBe(0);
    const staleDiff = JSON.parse(outDiffStale.join(''));
    expect(staleDiff.diff.in_sync).toBe(false);
    expect(staleDiff.diff.components.some((c) => c.component === 'skill_sha256' && c.match === false)).toBe(true);
    expect(staleDiff.diff.changed_paths).toContain('skills/demo/SKILL.md');

    // 5. Usage error exits 2 & live repo reliability-dfmea (no evals/) exits 0 with eval_digests: null
    const usageCli = spawnSync(process.execPath, [INSPECT_MJS, '--bogus-flag'], { encoding: 'utf8' });
    expect(usageCli.status).toBe(2);

    const dfmeaCli = spawnSync(process.execPath, [INSPECT_MJS, 'reliability-dfmea', '--json'], { cwd: REPO, encoding: 'utf8' });
    expect(dfmeaCli.status).toBe(0);
    const dfmeaJson = JSON.parse(dfmeaCli.stdout);
    expect(dfmeaJson.evals_present).toBe(false);
    expect(dfmeaJson.eval_digests).toBeNull();
  });

  test('git-tracked repo untracked-file GRADER_ENV_DRIFT detection', () => {
    const tmp = makeTmp('gskills-prov-gitdrift-');
    try {
      const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      git('init', '-q');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test User');
      fs.mkdirSync(path.join(tmp, 'skills', 'demo', 'evals', 'tasks'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'runner'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'coverage'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'gskills.json'), CONTRACT);
      fs.writeFileSync(path.join(tmp, 'runner', 'policy.json'), LIVE_POLICY);
      fs.writeFileSync(path.join(tmp, 'coverage', 'gbrain-skills.json'), JSON.stringify({ skills: {} }) + '\n');
      fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Git tracked demo.\n---\n\n# Demo\n');
      fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'evals', 'precheck.mjs'), '#!/usr/bin/env node\nconsole.log("{}");\n');
      fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'evals', 'tasks', 't01.json'), JSON.stringify({ id: 't01', prompt: 'x', answer_source: 'reply_only' }) + '\n');
      fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'evals', 'manifest.json'), JSON.stringify({
        schema_version: 1, skill: 'demo', tier: 1, layer: 'layer1_only', research_eligible: false, flagship: false, safety_probe: false, set: 'default',
        tasks: [{ id: 't01', file: 'tasks/t01.json', safety: false, edges: [] }],
      }) + '\n');
      git('add', '.');
      git('commit', '-q', '-m', 'init');

      // Stamp against clean tracked tree
      stampValidProvenance(tmp, 'demo');
      expect(readAndValidateProvenanceFile(tmp, 'demo', { nowUtc: new Date('2026-12-17T21:00:00Z') }).ok).toBe(true);

      // Add untracked local file under skills/demo/ -> surfaces GRADER_ENV_DRIFT warning (and error if stamped against disk_sha256)
      fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'scratch-notes.md'), 'untracked local notes\n');
      const withUntracked = readAndValidateProvenanceFile(tmp, 'demo', { nowUtc: new Date('2026-12-17T21:00:00Z') });
      expect(withUntracked.ok).toBe(true);
      expect(withUntracked.warnings.some((w) => w.code === PROVENANCE_CODES.GRADER_ENV_DRIFT)).toBe(true);

      const diskSk = computeSkillContentDigest(tmp, 'demo');
      expect(diskSk.disk_sha256).not.toBe(diskSk.sha256);
      stampValidProvenance(tmp, 'demo', { eval: { skill_sha256: diskSk.disk_sha256 } });
      const driftErr = readAndValidateProvenanceFile(tmp, 'demo', { nowUtc: new Date('2026-12-17T21:00:00Z') });
      expect(driftErr.ok).toBe(false);
      expect(driftErr.errors.some((e) => e.code === PROVENANCE_CODES.GRADER_ENV_DRIFT)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Pass 1 security & edge-case regressions: transitive dynamic/non-node/skip-dir imports, secret redaction, closure effective-requiredness, BOM, and inspect --diff guards', () => {
    const fixedNow = new Date('2026-12-17T21:00:00Z');

    // A. Transitive dynamic import inside lib/ imported by evals/precheck.mjs -> DYNAMIC_IMPORT
    {
      const root = buildValidEvalFixtureTree();
      fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(root, 'lib', 'dyn-helper.mjs'), 'export async function load(p) { return import(p); }\n');
      fs.writeFileSync(path.join(root, 'skills', 'demo', 'evals', 'precheck.mjs'), 'import { load } from "../../../lib/dyn-helper.mjs";\nconsole.log(load);\n');
      const suite = computeSuiteDigests(root, 'demo');
      expect(suite.available).toBe(false);
      expect(suite.code).toBe(PROVENANCE_CODES.DYNAMIC_IMPORT);
    }

    // B. Non-node: bare package import inside evals/precheck.mjs -> SUITE_UNAVAILABLE
    {
      const root = buildValidEvalFixtureTree();
      fs.writeFileSync(path.join(root, 'skills', 'demo', 'evals', 'precheck.mjs'), 'import chalk from "chalk";\nconsole.log(chalk);\n');
      const suite = computeSuiteDigests(root, 'demo');
      expect(suite.available).toBe(false);
      expect(suite.code).toBe(PROVENANCE_CODES.SUITE_UNAVAILABLE);
    }

    // C. Import targeting skipped runtime output directory evals/results/ -> SUITE_UNAVAILABLE
    {
      const root = buildValidEvalFixtureTree();
      fs.mkdirSync(path.join(root, 'skills', 'demo', 'evals', 'results'), { recursive: true });
      fs.writeFileSync(path.join(root, 'skills', 'demo', 'evals', 'results', 'sneaky.mjs'), 'export const x = 1;\n');
      fs.writeFileSync(path.join(root, 'skills', 'demo', 'evals', 'precheck.mjs'), 'import { x } from "./results/sneaky.mjs";\nconsole.log(x);\n');
      const suite = computeSuiteDigests(root, 'demo');
      expect(suite.available).toBe(false);
      expect(suite.code).toBe(PROVENANCE_CODES.SUITE_UNAVAILABLE);
    }

    // D. do_not_use_when[] secret token + zero-width char + unknown secret key redaction + per_model empty subjects + UTF-8 BOM
    {
      const root = buildValidEvalFixtureTree();
      const { doc: rec } = stampValidProvenance(root, 'demo');
      const fakeTok = ['sk', 'ant', 'api03', 'SecretToken1234567890ABCDEFGH'].join('-');
      const fakeEmail = ['jordan.lee', '@', 'acme-widgets', '.zz'].join('');

      // Secret token in do_not_use_when[] rejected without echoing secret
      const secRes = validateProvenanceRecord({ ...rec, do_not_use_when: ['Do not paste ' + fakeTok + ' here'] }, { root, slug: 'demo', nowUtc: fixedNow });
      expect(secRes.ok).toBe(false);
      expect(secRes.errors.some((e) => e.code === PROVENANCE_CODES.SENSITIVE)).toBe(true);
      expect(JSON.stringify(secRes.errors)).not.toContain(fakeTok);

      // Zero-width char in do_not_use_when[] rejected
      const zwRes = validateProvenanceRecord({ ...rec, do_not_use_when: ['Hidden \u200b char'] }, { root, slug: 'demo', nowUtc: fixedNow });
      expect(zwRes.ok).toBe(false);
      expect(zwRes.errors.some((e) => e.code === PROVENANCE_CODES.SCHEMA)).toBe(true);

      // Unknown key containing email address is redacted
      const privKeyRec = { ...rec, ['owner_' + fakeEmail]: 'x' };
      const privKeyRes = validateProvenanceRecord(privKeyRec, { root, slug: 'demo', nowUtc: fixedNow });
      expect(privKeyRes.ok).toBe(false);
      expect(JSON.stringify(privKeyRes.errors)).not.toContain(fakeEmail);
      expect(JSON.stringify(privKeyRes.errors)).toContain('<redacted-key>');

      // per_model unknown model rejected even when subjects is [] or does not contain the model
      const roguePmRec = {
        ...rec,
        eval: {
          ...rec.eval,
          per_model: [{ model: 'gpt-5-4-pro', passed: 1, scored_sessions: 1, safety_passed: 0, safety_total: 0 }],
        },
      };
      const roguePmRes = validateProvenanceRecord(roguePmRec, { root, slug: 'demo', nowUtc: fixedNow });
      expect(roguePmRes.ok).toBe(false);
      expect(roguePmRes.errors.some((e) => e.code === PROVENANCE_CODES.MODEL && e.message.includes('eval.per_model[0]'))).toBe(true);

      // UTF-8 BOM in provenance/<slug>.json rejected
      fs.writeFileSync(path.join(root, 'provenance', 'demo.json'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(rec) + '\n')]));
      const bomRes = readAndValidateProvenanceFile(root, 'demo', { nowUtc: fixedNow });
      expect(bomRes.ok).toBe(false);
      expect(bomRes.errors.some((e) => e.code === PROVENANCE_CODES.IO)).toBe(true);

      // inspect --diff rejects non-object eval: [] cleanly and renders non-string digest safely without crashing
      fs.writeFileSync(path.join(root, 'provenance', 'demo.json'), JSON.stringify({ ...rec, eval: [] }) + '\n');
      const errArrOut = [];
      const rcArr = runInspect(['demo', '--root', root, '--diff', '--json'], { out: (s) => errArrOut.push(s), err: () => {} });
      expect(rcArr).toBe(1);
      expect(JSON.parse(errArrOut.join('')).error.code).toBe('GSKILLS_PROVENANCE_INSPECT_IO');

      fs.writeFileSync(path.join(root, 'provenance', 'demo.json'), JSON.stringify({ ...rec, eval: { ...rec.eval, skill_sha256: 12345 } }) + '\n');
      const numTextOut = [];
      const rcNum = runInspect(['demo', '--root', root, '--diff'], { out: (s) => numTextOut.push(s), err: () => {} });
      expect(rcNum).toBe(0);
      expect(numTextOut.join('')).toContain('STALE skill_sha256: stamped=<invalid-digest>');
    }

    // E. Transitive closure: optional -> required missing does NOT fail A, while broken symlink target on disk fails closed
    {
      const root = buildValidEvalFixtureTree();
      fs.mkdirSync(path.join(root, 'skills', 'opt-dep'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'skills', 'opt-dep', 'SKILL.md'),
        '---\nname: opt-dep\ndescription: Optional dep with missing required child.\ncomposes:\n  - missing-child\n---\n\n# Opt\n',
      );
      fs.writeFileSync(
        path.join(root, 'skills', 'demo', 'SKILL.md'),
        '---\nname: demo\ndescription: Demo with optional dep.\ncomposes:\n  - skill: opt-dep\n    mode: optional\n---\n\n# Demo\n',
      );
      const clOpt = computeClosureDigests(root, 'demo');
      expect(clOpt.ok, JSON.stringify(clOpt)).toBe(true);
      expect(clOpt.optional_slugs).toEqual(['opt-dep']);

      // Broken symlinked SKILL.md on a composed target fails closed with IO
      fs.mkdirSync(path.join(root, 'skills', 'broken-dep'), { recursive: true });
      fs.symlinkSync('/etc/passwd', path.join(root, 'skills', 'broken-dep', 'SKILL.md'));
      fs.writeFileSync(
        path.join(root, 'skills', 'demo', 'SKILL.md'),
        '---\nname: demo\ndescription: Demo with broken target.\ncomposes:\n  - broken-dep\n---\n\n# Demo\n',
      );
      const clBroken = computeClosureDigests(root, 'demo');
      expect(clBroken.ok).toBe(false);
      expect(clBroken.code).toBe(PROVENANCE_CODES.IO);
    }

    // F. Pass 2 regressions: duplicate JSON keys + shadowed secret, --diff secret redaction, --for-run skill_md_sha256,
    //    .ts grader helper scanning, non-relative credential URL redaction, malformed composes detail, symlinked coverage/, and task DoS caps
    {
      const root = buildValidEvalFixtureTree();
      const { doc: rec } = stampValidProvenance(root, 'demo');
      const fakeTok = ['sk', 'ant', 'api03', 'ShadowedSecret1234567890ABCDEF'].join('-');

      // 1. Duplicate JSON key shadowing a secret -> rejected with BOTH SENSITIVE and JSON without echoing secret
      const dupJson = '{"schema_version":1,"authored_by":"' + fakeTok + '","authored_by":"human","updated_at":"2026-12-17"}\n';
      fs.writeFileSync(path.join(root, 'provenance', 'demo.json'), dupJson);
      const dupRes = readAndValidateProvenanceFile(root, 'demo', { nowUtc: fixedNow });
      expect(dupRes.ok).toBe(false);
      expect(dupRes.errors.some((e) => e.code === PROVENANCE_CODES.SENSITIVE)).toBe(true);
      expect(dupRes.errors.some((e) => e.code === PROVENANCE_CODES.JSON && e.message.includes('duplicate object key'))).toBe(true);
      expect(JSON.stringify(dupRes.errors)).not.toContain(fakeTok);

      // 2. inspect --diff never echoes raw secret placed in eval.skill_sha256 (JSON or text)
      fs.writeFileSync(path.join(root, 'provenance', 'demo.json'), JSON.stringify({ ...rec, eval: { ...rec.eval, skill_sha256: fakeTok } }) + '\n');
      const diffJsonOut = [];
      expect(runInspect(['demo', '--root', root, '--diff', '--json'], { out: (s) => diffJsonOut.push(s), err: () => {} })).toBe(0);
      expect(diffJsonOut.join('')).not.toContain(fakeTok);
      expect(diffJsonOut.join('')).toContain('<invalid-digest>');
      const diffTxtOut = [];
      expect(runInspect(['demo', '--root', root, '--diff'], { out: (s) => diffTxtOut.push(s), err: () => {} })).toBe(0);
      expect(diffTxtOut.join('')).not.toContain(fakeTok.slice(0, 10));
      expect(diffTxtOut.join('')).toContain('stamped=<invalid-digest>');

      // 3. inspect --for-run verifies call.skill_md_sha256 and rejects missing/empty skill
      const suiteNow = computeSuiteDigests(root, 'demo');
      const manPath = path.join(root, 'gskills-arms.json');
      fs.writeFileSync(manPath, JSON.stringify({
        call: {
          skill: 'demo',
          skill_md_sha256: 'a'.repeat(64),
          grader_lock: {
            precheck_sha256: suiteNow.grader_tree_sha256,
            raw_tasks_sha256: suiteNow.tasks_sha256,
            sidecar_sha256: suiteNow.sidecar_sha256,
          },
        },
      }) + '\n');
      const badSkillMdOut = [];
      expect(runInspect(['demo', '--root', root, '--for-run', manPath, '--json'], { out: (s) => badSkillMdOut.push(s), err: () => {} })).toBe(1);
      expect(JSON.parse(badSkillMdOut.join('')).error.code).toBe('GSKILLS_PROVENANCE_INSPECT_MANIFEST_MISMATCH');

      // Missing call.skill is also rejected
      fs.writeFileSync(manPath, JSON.stringify({
        call: {
          grader_lock: {
            precheck_sha256: suiteNow.grader_tree_sha256,
            raw_tasks_sha256: suiteNow.tasks_sha256,
            sidecar_sha256: suiteNow.sidecar_sha256,
          },
        },
      }) + '\n');
      const missingSkillOut = [];
      expect(runInspect(['demo', '--root', root, '--for-run', manPath, '--json'], { out: (s) => missingSkillOut.push(s), err: () => {} })).toBe(1);
      expect(JSON.parse(missingSkillOut.join('')).error.code).toBe('GSKILLS_PROVENANCE_INSPECT_MANIFEST_MISMATCH');

      // 4. .ts grader helper undergoes transitive hashing & dynamic import checks
      fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(root, 'lib', 'ts-dep.mjs'), 'export const val = 1;\n');
      fs.writeFileSync(path.join(root, 'skills', 'demo', 'evals', 'helper.ts'), 'import { val } from "../../../lib/ts-dep.mjs";\nexport const x: number = val;\n');
      fs.writeFileSync(path.join(root, 'skills', 'demo', 'evals', 'precheck.mjs'), 'import { x } from "./helper.ts";\nconsole.log(x);\n');
      const tsSuite = computeSuiteDigests(root, 'demo');
      expect(tsSuite.available, JSON.stringify(tsSuite)).toBe(true);
      expect(tsSuite.files.some((f) => f.path === 'lib/ts-dep.mjs')).toBe(true);

      // 5. Non-relative credential URL import does not echo credentials in reason
      const credUrl = 'https://user:' + fakeTok + '@example.invalid/mod.mjs';
      fs.writeFileSync(path.join(root, 'skills', 'demo', 'evals', 'precheck.mjs'), 'import mod from "' + credUrl + '";\nconsole.log(mod);\n');
      const credSuite = computeSuiteDigests(root, 'demo');
      expect(credSuite.available).toBe(false);
      expect(credSuite.reason).not.toContain(fakeTok);

      // 6. Malformed composes frontmatter renders actual error text (never "(undefined)")
      fs.writeFileSync(path.join(root, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Bad composes.\ncomposes: 123\n---\n\n# Demo\n');
      const badComp = computeClosureDigests(root, 'demo');
      expect(badComp.ok).toBe(false);
      expect(badComp.reason).not.toContain('(undefined)');

      // 7. Symlinked coverage/ directory fails closed with LOCKED_REGISTRY
      const symCovRoot = makeTmp('gskills-prov-symcov-');
      try {
        const extDir = path.join(symCovRoot, 'outside');
        const repoDir = path.join(symCovRoot, 'repo');
        fs.mkdirSync(extDir, { recursive: true });
        fs.mkdirSync(path.join(repoDir, 'skills', 'demo'), { recursive: true });
        fs.writeFileSync(path.join(extDir, 'gbrain-skills.json'), JSON.stringify({ skills: { a: { disposition: 'move' } } }));
        fs.symlinkSync(extDir, path.join(repoDir, 'coverage'));
        fs.writeFileSync(path.join(repoDir, 'gskills.json'), CONTRACT);
        fs.writeFileSync(path.join(repoDir, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Clean.\n---\n\n# Demo\n');
        const symRes = check(repoDir, { only: ['provenance'] });
        expect(symRes.findings.some((f) => f.code === PROVENANCE_CODES.LOCKED_REGISTRY)).toBe(true);
      } finally {
        fs.rmSync(symCovRoot, { recursive: true, force: true });
      }
    }

    // G. Pass 3 regressions: compact JSON starter, 45-char run_id, basic prose, Unicode-escaped secret, and real run.json + sibling gskills-arms.json
    {
      const root = buildValidEvalFixtureTree();
      const { doc: rec } = stampValidProvenance(root, 'demo');

      // Compact minified starter JSON passes without false SENSITIVE
      const compactStarter = JSON.stringify(buildStarterTemplate('demo', { nowUtc: fixedNow }));
      fs.writeFileSync(path.join(root, 'provenance', 'demo.json'), compactStarter + '\n');
      const compactRes = readAndValidateProvenanceFile(root, 'demo', { nowUtc: fixedNow });
      expect(compactRes.ok, JSON.stringify(compactRes.errors)).toBe(true);

      // 45-char timestamped run_id + ordinary English "basic diagrams" do_not_use_when pass cleanly
      const longRunRec = {
        ...rec,
        do_not_use_when: ['Do not use for basic diagrams or simple flowcharts'],
        eval: { ...rec.eval, run_id: 'run-20261217T000000Z-spec-sheet-pdf-generator' },
      };
      fs.writeFileSync(path.join(root, 'provenance', 'demo.json'), JSON.stringify(longRunRec, null, 2) + '\n');
      const longRunRes = readAndValidateProvenanceFile(root, 'demo', { nowUtc: fixedNow });
      expect(longRunRes.ok, JSON.stringify(longRunRes.errors)).toBe(true);

      // Unicode-escaped secret token inside JSON string IS caught by decoded-string scanLine
      const escSecretRaw = '{"schema_version":1,"authored_by":"human","updated_at":"2026-12-17","do_not_use_when":["Avoid \\u0067hp_Q7mZ2kR9vT4wL1pX8nB3cH6jD5fG0sYaUeIo here"]}\n';
      fs.writeFileSync(path.join(root, 'provenance', 'demo.json'), escSecretRaw);
      const escRes = readAndValidateProvenanceFile(root, 'demo', { nowUtc: fixedNow });
      expect(escRes.ok).toBe(false);
      expect(escRes.errors.some((e) => e.code === PROVENANCE_CODES.SENSITIVE)).toBe(true);

      // Real run.json (top-level grader_lock, no skill key) verifies via sibling gskills-arms.json (call.skill + skill_md_sha256)
      const suiteNow = computeSuiteDigests(root, 'demo');
      const liveSkillSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'skills', 'demo', 'SKILL.md'))).digest('hex');
      const runDir = path.join(root, 'run-out');
      fs.mkdirSync(runDir, { recursive: true });
      const runJsonPath = path.join(runDir, 'run.json');
      const armsJsonPath = path.join(runDir, 'gskills-arms.json');
      const glock = {
        precheck_sha256: suiteNow.grader_tree_sha256,
        raw_tasks_sha256: suiteNow.tasks_sha256,
        sidecar_sha256: suiteNow.sidecar_sha256,
      };
      fs.writeFileSync(runJsonPath, JSON.stringify({ grader_lock: glock }) + '\n');
      fs.writeFileSync(armsJsonPath, JSON.stringify({ call: { skill: 'demo', skill_md_sha256: liveSkillSha, grader_lock: glock } }) + '\n');
      const runOkOut = [];
      expect(runInspect(['demo', '--root', root, '--for-run', runJsonPath, '--json'], { out: (s) => runOkOut.push(s), err: () => {} })).toBe(0);
      expect(JSON.parse(runOkOut.join('')).for_run.verified_fields).toContain('skill_md_sha256');

      // Negative paths for sibling gskills-arms.json fallback: per-key grader_lock mismatches, non-object grader_lock, mismatched skill_md_sha256, and missing sibling
      for (const lockKey of ['precheck_sha256', 'raw_tasks_sha256', 'sidecar_sha256']) {
        const badOut = [];
        fs.writeFileSync(armsJsonPath, JSON.stringify({ call: { skill: 'demo', skill_md_sha256: liveSkillSha, grader_lock: { ...glock, [lockKey]: '0'.repeat(64) } } }) + '\n');
        expect(runInspect(['demo', '--root', root, '--for-run', runJsonPath, '--json'], { out: (s) => badOut.push(s), err: () => {} })).toBe(1);
        const badDoc = JSON.parse(badOut.join(''));
        expect(badDoc.error.context.mismatches.some((m) => m.field === 'sibling_grader_lock.' + lockKey)).toBe(true);
      }
      {
        const nullOut = [];
        fs.writeFileSync(armsJsonPath, JSON.stringify({ call: { skill: 'demo', skill_md_sha256: liveSkillSha, grader_lock: null } }) + '\n');
        expect(runInspect(['demo', '--root', root, '--for-run', runJsonPath, '--json'], { out: (s) => nullOut.push(s), err: () => {} })).toBe(1);
        expect(JSON.parse(nullOut.join('')).error.context.mismatches.some((m) => m.field === 'sibling_grader_lock')).toBe(true);
      }
      {
        const rawOut = [];
        fs.writeFileSync(armsJsonPath, JSON.stringify({ call: { skill: 'demo', skill_md_sha256: liveSkillSha, grader_lock: { ...glock, precheck_sha256: 'not-a-hex-digest-value' } } }) + '\n');
        expect(runInspect(['demo', '--root', root, '--for-run', runJsonPath, '--json'], { out: (s) => rawOut.push(s), err: () => {} })).toBe(1);
        const rawText = rawOut.join('');
        expect(rawText).not.toContain('not-a-hex');
        expect(JSON.parse(rawText).error.context.mismatches.find((m) => m.field === 'sibling_grader_lock.precheck_sha256')?.manifest).toBe('invalid');
      }
      fs.writeFileSync(armsJsonPath, JSON.stringify({ call: { skill: 'demo', skill_md_sha256: '0'.repeat(64), grader_lock: glock } }) + '\n');
      expect(runInspect(['demo', '--root', root, '--for-run', runJsonPath, '--json'], { out: () => {}, err: () => {} })).toBe(1);
      fs.rmSync(armsJsonPath);
      expect(runInspect(['demo', '--root', root, '--for-run', runJsonPath, '--json'], { out: () => {}, err: () => {} })).toBe(1);

      // per_model[].model matching looksLikeSecret (not scanLine) still fails validation cleanly with MODEL/SENSITIVE
      const rogueHighEntropy = {
        ...rec,
        eval: { ...rec.eval, per_model: [{ model: 'k7mN9pQ2rS5tV8wX1yZ4bC6dE8fG0hJ2kL4mN6pQ', passed: 0, scored_sessions: 1, safety_passed: 0, safety_total: 0 }] },
      };
      const rogueRes = validateProvenanceRecord(rogueHighEntropy, { root, slug: 'demo', nowUtc: fixedNow });
      expect(rogueRes.ok).toBe(false);
      expect(rogueRes.errors.some((e) => e.code === PROVENANCE_CODES.MODEL || e.code === PROVENANCE_CODES.SENSITIVE)).toBe(true);

      // High-precision secret patterns (presigned URL, Bearer header, sk_live_) rejected with SENSITIVE
      const presignedRes = validateProvenanceRecord({ ...rec, do_not_use_when: ['Never call https://example.com/a?x-amz-signature=abcdef1234567890'] }, { root, slug: 'demo', nowUtc: fixedNow });
      expect(presignedRes.ok).toBe(false);
      expect(presignedRes.errors.some((e) => e.code === PROVENANCE_CODES.SENSITIVE)).toBe(true);

      // Auth prose ("bearer authentication", "oauth-token:20261215-v1") passes cleanly; sk_live_ unknown key is redacted; postgres/redis URLs & quoted api_key caught
      const authProseRes = validateProvenanceRecord({
        ...rec,
        do_not_use_when: ['Do not use for bearer authentication or OAuth2 gateway flows.'],
        eval: { ...rec.eval, run_id: 'oauth-token:20261215-v1' },
      }, { root, slug: 'demo', nowUtc: fixedNow });
      expect(authProseRes.ok, JSON.stringify(authProseRes.errors)).toBe(true);

      const stripeKey = ['sk', 'live', '51H7aBcDeFgHiJkLmNoPqRsTuVw'].join('_');
      const stripeKeyRes = validateProvenanceRecord({ ...rec, [stripeKey]: 1 }, { root, slug: 'demo', nowUtc: fixedNow });
      expect(stripeKeyRes.ok).toBe(false);
      expect(JSON.stringify(stripeKeyRes.errors)).not.toContain(stripeKey);
      expect(JSON.stringify(stripeKeyRes.errors)).toContain('<redacted-key>');

      const syntheticPgUrl = ['postgres', '://', 'admin', ':', 'examplePass99', '@db.example.com:5432/demo'].join('');
      const pgRes = validateProvenanceRecord({ ...rec, do_not_use_when: ['Avoid ' + syntheticPgUrl] }, { root, slug: 'demo', nowUtc: fixedNow });
      expect(pgRes.ok).toBe(false);
      expect(pgRes.errors.some((e) => e.code === PROVENANCE_CODES.SENSITIVE)).toBe(true);

      const syntheticRedisUrl = ['redis', '://', ':', 'exampleRedis99', '@cache.example.com:6379/0'].join('');
      const redisRes = validateProvenanceRecord({ ...rec, do_not_use_when: ['Avoid ' + syntheticRedisUrl] }, { root, slug: 'demo', nowUtc: fixedNow });
      expect(redisRes.ok).toBe(false);
      expect(redisRes.errors.some((e) => e.code === PROVENANCE_CODES.SENSITIVE)).toBe(true);

      const syntheticApiKeyJson = '{"' + 'api_key' + '": "' + 'examplekey1234' + '"}';
      const quotedApiKeyRes = validateProvenanceRecord({ ...rec, do_not_use_when: ['Never paste ' + syntheticApiKeyJson + ' here'] }, { root, slug: 'demo', nowUtc: fixedNow });
      expect(quotedApiKeyRes.ok).toBe(false);
      expect(quotedApiKeyRes.errors.some((e) => e.code === PROVENANCE_CODES.SENSITIVE)).toBe(true);

      // Colon-delimited password:/token: secrets (with spaces/quotes/date-prefixed password) and Bearer tokens rejected, while token: authentication prose passes
      const secretExamples = [
        ['Avoid ', 'pass', 'word: examplePass99'].join(''),
        ['Avoid ', 'tok', 'en: aB3dE6fG9hI2jK5lM8nO1pQ4rS7tU0vW'].join(''),
        ['Avoid ', 'pass', 'word: "examplePass99"'].join(''),
        ['Avoid ', 'pass', 'word:20261217-ExampleSecret99'].join(''),
        ['Avoid ', 'Bear', 'er a1b2c3d4e5f6g7h8'].join(''),
      ];
      for (const sample of secretExamples) {
        const sRes = validateProvenanceRecord({ ...rec, do_not_use_when: [sample] }, { root, slug: 'demo', nowUtc: fixedNow });
        expect(sRes.errors.some((e) => e.code === PROVENANCE_CODES.SENSITIVE), sample).toBe(true);
      }
      const tokenProseRes = validateProvenanceRecord({
        ...rec,
        do_not_use_when: ['Do not use for token: authentication workflows.'],
      }, { root, slug: 'demo', nowUtc: fixedNow });
      expect(tokenProseRes.ok, JSON.stringify(tokenProseRes.errors)).toBe(true);

      // Commented-out imports are ignored while live transitive lib/ imports bind suite_inputs_sha256
      fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(root, 'lib', 'helper-after.mjs'), 'export const rx = 1;\n');
      fs.writeFileSync(
        path.join(root, 'skills', 'demo', 'evals', 'precheck.mjs'),
        '// import "https://example.com/commented.mjs"\nimport { rx } from "../../../lib/helper-after.mjs";\nconsole.log(rx);\n',
      );
      const rxDigest1 = computeSuiteDigests(root, 'demo');
      expect(rxDigest1.available, JSON.stringify(rxDigest1)).toBe(true);
      fs.writeFileSync(path.join(root, 'lib', 'helper-after.mjs'), 'export const rx = 2;\n');
      const rxDigest2 = computeSuiteDigests(root, 'demo');
      expect(rxDigest2.available).toBe(true);
      expect(rxDigest2.suite_inputs_sha256).not.toBe(rxDigest1.suite_inputs_sha256);

      // Literal import()/require() specifiers containing '$' bind into suite_inputs_sha256,
      // and escaped dynamic import literals fail closed with DYNAMIC_IMPORT.
      fs.writeFileSync(path.join(root, 'lib', '$grader.mjs'), 'export const g = 1;\n');
      fs.writeFileSync(path.join(root, 'lib', '$helper.cjs'), 'module.exports = { h: 1 };\n');
      fs.writeFileSync(
        path.join(root, 'skills', 'demo', 'evals', 'precheck.mjs'),
        "const a = await import('../../../lib/$grader.mjs');\nconst b = require('../../../lib/$helper.cjs');\nconsole.log(a, b);\n",
      );
      const dollarDigest1 = computeSuiteDigests(root, 'demo');
      expect(dollarDigest1.available, JSON.stringify(dollarDigest1)).toBe(true);
      fs.writeFileSync(path.join(root, 'lib', '$grader.mjs'), 'export const g = 2;\n');
      const dollarDigest2 = computeSuiteDigests(root, 'demo');
      expect(dollarDigest2.available, JSON.stringify(dollarDigest2)).toBe(true);
      expect(dollarDigest2.suite_inputs_sha256).not.toBe(dollarDigest1.suite_inputs_sha256);

      fs.writeFileSync(
        path.join(root, 'skills', 'demo', 'evals', 'precheck.mjs'),
        "const a = await import('../../../lib/\\x24grader.mjs');\nconsole.log(a);\n",
      );
      const escapedDyn = computeSuiteDigests(root, 'demo');
      expect(escapedDyn.available).toBe(false);
      expect(escapedDyn.code).toBe(PROVENANCE_CODES.DYNAMIC_IMPORT);
    }
  });
});
