import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUCKETS,
  analyzeRoutingPrefix,
  analyzeStyleHygiene,
  checkSingleLineYamlDescription,
  evaluateInstall,
  isHeldoutRow,
  loadCatalogMetadata,
  classifyParentVsReferenceHit,
  loadTriggerMatrixProbes,
  renderMarkdownReport,
  resolveInstallSlugs,
  runTriggerMatrix,
} from '../../tools/eval/trigger-matrix.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CLI_PATH = path.join(REPO_ROOT, 'tools', 'eval', 'trigger-matrix.mjs');

const tempDirs = [];

function makeTempDir(prefix = 'gskills-tm-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function buildSyntheticFixture({
  breakQrTriggers = false,
  disableQrInvocation = false,
  rivalWorkflowTrigger = false,
  addNoisyTriggers = false,
  tightClosureTokens = false,
  duplicateTrigger = false,
} = {}) {
  const root = makeTempDir();
  const skillsDir = path.join(root, 'skills');
  const benchRowsDir = path.join(root, 'bench', 'rows');
  const setsFile = path.join(root, 'sets.json');

  const docHelperBody = tightClosureTokens
    ? `# Shared Formatting Rules\n\n${'Use deterministic margins and verify print output integrity across layout checks. '.repeat(260)}\n`
    : `# Shared Formatting Rules\n\nKeep typography readable, verify table alignment, and export UTF-8 outputs cleanly.\n`;

  const noisyTriggersYaml = addNoisyTriggers
    ? [
        '  - "shared formatting rules"',
        '  - "explain how this works"',
        '  - "what is the difference between"',
        '  - "help me debug this error"',
        '  - "write a quick summary of this"',
      ].join('\n')
    : '  - "shared formatting rules"\n  - "apply typography guidelines"';

  writeFile(
    path.join(skillsDir, 'doc-helper', 'SKILL.md'),
    `---
name: doc-helper
description: Shared formatting rules and typography checklist for generated reports.
mutating: false
triggers:
${noisyTriggersYaml}
---

${docHelperBody}`,
  );
  writeFile(
    path.join(skillsDir, 'doc-helper', 'routing-eval.jsonl'),
    [
      JSON.stringify({ intent: 'Apply typography guidelines and shared formatting rules to this report', expected_skill: 'doc-helper' }),
      JSON.stringify({ intent: 'Explain how this works in plain language', expected_skill: null }),
    ].join('\n') + '\n',
  );

  const pdfBody = tightClosureTokens
    ? `# PDF Builder\n\n${'Render paged PDF documents with embedded fonts, headers, and section breaks cleanly. '.repeat(260)}\n\n## Composed Skills\n\n- doc-helper\n`
    : `# PDF Builder\n\nRender paged PDF documents with embedded fonts, custom margins, and clean print headers.\n\n## Composed Skills\n\n- doc-helper\n`;

  writeFile(
    path.join(skillsDir, 'pdf-builder', 'SKILL.md'),
    `---
name: pdf-builder
description: Render print-ready PDF documents from structured markdown briefs.
mutating: false
hardening_docs:
  - hardening.md
composes:
  - skill: doc-helper
    mode: required
triggers:
  - "render print-ready pdf"
  - "export markdown brief to pdf"
  - "pdf builder workflow"
---

${pdfBody}`,
  );
  writeFile(path.join(skillsDir, 'pdf-builder', 'hardening.md'), '# Hardening\n\nVerify page bounds before writing PDF output.\n');
  writeFile(
    path.join(skillsDir, 'pdf-builder', 'routing-eval.jsonl'),
    [
      JSON.stringify({ intent: 'Export this markdown brief to a print-ready PDF document', expected_skill: 'pdf-builder' }),
      JSON.stringify({ intent: 'Render a print-ready PDF from my quarterly summary', expected_skill: 'pdf-builder' }),
      JSON.stringify({ intent: 'Heldout PDF prompt that must never enter dev evaluation', expected_skill: 'pdf-builder', half: 'heldout' }),
      JSON.stringify({ intent: 'What is the difference between TCP and UDP?', expected_skill: null }),
    ].join('\n') + '\n',
  );

  const qrSkillContent = disableQrInvocation
    ? `---
name: qr-studio
description: Generate scannable QR barcode labels with quiet zones and Wi-Fi payloads.
disable-model-invocation: true
mutating: false
triggers:
  - "generate qr barcode"
  - "qr studio workflow"
---

# QR Studio

Generate scannable QR barcode images and Wi-Fi credential payloads.
`
    : breakQrTriggers
      ? `---
name: qr-studio
description: |
  Unrelated placeholder metadata for an unconfigured entry.
mutating: false
triggers:
  - "zxqv unrelated placeholder phrase"
---

# Placeholder Entry

Nothing matching barcode encoding or matrix labels appears here.
`
      : `---
name: qr-studio
description: |
  Generate scannable QR barcode labels with quiet zones and Wi-Fi credential payloads.
mutating: false
triggers:
  - "generate qr barcode"
  - "qr code wifi payload"
  - "qr studio workflow"
---

# QR Studio

Generate scannable QR barcode labels, verify quiet zones, and encode Wi-Fi credentials.
`;

  writeFile(path.join(skillsDir, 'qr-studio', 'SKILL.md'), qrSkillContent);
  writeFile(
    path.join(skillsDir, 'qr-studio', 'routing-eval.jsonl'),
    [
      JSON.stringify({ intent: 'Generate a scannable QR barcode for our guest Wi-Fi credential payload', expected_skill: 'qr-studio' }),
      JSON.stringify({ intent: 'Create a QR code label with proper quiet zone margins', expected_skill: 'qr-studio' }),
      JSON.stringify({ intent: 'Render a print-ready PDF from this brief instead of a QR label', expected_skill: 'pdf-builder', ambiguous_with: ['qr-studio'] }),
      JSON.stringify({ intent: 'Help me debug this error in my loop', expected_skill: null }),
    ].join('\n') + '\n',
  );

  const chartTriggers = duplicateTrigger
    ? '  - "build svg data chart"\n  - "render print-ready pdf"'
    : rivalWorkflowTrigger
      ? '  - "build svg data chart"\n  - "run the qr studio workflow"'
      : '  - "build svg data chart"\n  - "chart maker workflow"';

  writeFile(
    path.join(skillsDir, 'chart-maker', 'SKILL.md'),
    `---
name: chart-maker
description: Build SVG charts and statistical plots from tabular CSV datasets.
mutating: false
triggers:
${chartTriggers}
---

# Chart Maker

Build clean SVG data charts and statistical plots from CSV files.
`,
  );
  writeFile(
    path.join(skillsDir, 'chart-maker', 'references', 'sparklines.md'),
    `---
name: sparklines-guide
description: Tufte sparkline micro-charts and choropleth cartograms for dense tables.
triggers:
  - "tufte sparkline micro-chart"
  - "choropleth cartogram scale"
---

# Sparklines and Choropleth Cartograms

Use inline sparkline micro-charts and choropleth cartogram scales when embedding dense trendlines inside tables.
`,
  );
  writeFile(
    path.join(skillsDir, 'chart-maker', 'routing-eval.jsonl'),
    [
      JSON.stringify({ intent: 'Build an SVG data chart from this quarterly CSV dataset', expected_skill: 'chart-maker' }),
      JSON.stringify({ intent: 'Draw a Tufte sparkline micro-chart with choropleth cartogram scales', expected_skill: 'chart-maker' }),
      JSON.stringify({ intent: 'Write a quick summary of this paragraph', expected_skill: null }),
    ].join('\n') + '\n',
  );

  const longCodeBlock = '```js\n' + 'const sampleLine = 42;\n'.repeat(160) + '```\n';
  writeFile(
    path.join(skillsDir, 'invoice-audit', 'SKILL.md'),
    `---
name: invoice-audit
description: Reconcile vendor invoice line items and tax totals against purchase orders.
mutating: false
triggers:
  - "reconcile vendor invoice"
  - "invoice audit workflow"
---

# Invoice Audit

${longCodeBlock}
Verify invoice line items against purchase order totals and flag tax discrepancies.
`,
  );
  writeFile(
    path.join(skillsDir, 'invoice-audit', 'routing-eval.jsonl'),
    [
      JSON.stringify({ intent: 'Reconcile this vendor invoice against the purchase order tax totals', expected_skill: 'invoice-audit' }),
      JSON.stringify({ intent: 'Secret heldout row marked via split field', expected_skill: 'invoice-audit', split: 'heldout' }),
    ].join('\n') + '\n',
  );

  writeFile(
    setsFile,
    JSON.stringify(
      {
        schema_version: 1,
        sets: {
          default: {
            description: 'Core synthetic set.',
            skills: ['doc-helper', 'pdf-builder', 'qr-studio'],
          },
          analytics: {
            description: 'Charts and auditing.',
            skills: ['chart-maker', 'invoice-audit'],
          },
        },
      },
      null,
      2,
    ),
  );

  writeFile(
    path.join(benchRowsDir, 'dev-only.jsonl'),
    [
      JSON.stringify({ id: 'dev-pos-1', intent: 'Reconcile vendor invoice line items and tax discrepancies', expected_skill: 'invoice-audit', source: 'skill-text', half: 'dev' }),
      JSON.stringify({ id: 'heldout-pos-1', intent: 'NEVER_LOAD_HELDOUT_POS_SENTINEL', expected_skill: 'invoice-audit', source: 'skill-text', half: 'heldout' }),
      JSON.stringify({ id: 'unassigned-pos-1', intent: 'NEVER_LOAD_UNASSIGNED_BENCH_SENTINEL', expected_skill: 'invoice-audit', source: 'skill-text' }),
      JSON.stringify({ id: 'dev-neg-1', intent: 'What is the difference between a stack and a queue?', expected_skill: null, source: 'task-list', half: 'dev' }),
      JSON.stringify({ id: 'dev-neg-2', intent: 'Explain how this works in binary search trees', expected_skill: null, source: 'task-list', half: 'dev' }),
      JSON.stringify({ id: 'dev-neg-3', intent: 'Help me debug this error in my recursive factorial', expected_skill: null, source: 'task-list', half: 'dev' }),
      JSON.stringify({ id: 'heldout-neg-1', intent: 'NEVER_LOAD_HELDOUT_NEG_SENTINEL', expected_skill: null, source: 'task-list', half: 'heldout' }),
    ].join('\n') + '\n',
  );

  return { root, skillsDir, benchRowsDir, setsFile };
}

describe('held-out split isolation and YAML/prefix hygiene helpers', () => {
  test('isHeldoutRow strictly catches heldout and test splits', () => {
    expect(isHeldoutRow({ half: 'heldout' })).toBe(true);
    expect(isHeldoutRow({ half: 'HELDOUT' })).toBe(true);
    expect(isHeldoutRow({ split: 'heldout' })).toBe(true);
    expect(isHeldoutRow({ split: 'test' })).toBe(true);
    expect(isHeldoutRow({ half: 'dev' })).toBe(false);
    expect(isHeldoutRow({ intent: 'ordinary colocated row' })).toBe(false);
  });

  test('loadTriggerMatrixProbes excludes every heldout and unassigned bench/rows entry', () => {
    const fx = buildSyntheticFixture();
    const meta = loadCatalogMetadata({ skillsDir: fx.skillsDir, setsFile: fx.setsFile, coverageFile: null });
    const { probes, counts } = loadTriggerMatrixProbes({
      catalogMeta: meta,
      installedSlugs: meta.diskSlugs,
      benchRowsDir: fx.benchRowsDir,
    });

    const intents = probes.map((p) => p.intent);
    expect(intents.some((t) => t.includes('NEVER_LOAD_HELDOUT'))).toBe(false);
    expect(intents.some((t) => t.includes('NEVER_LOAD_UNASSIGNED'))).toBe(false);
    expect(intents.some((t) => t.includes('Heldout PDF prompt'))).toBe(false);
    expect(intents.some((t) => t.includes('Secret heldout row'))).toBe(false);
    expect(counts.excluded_heldout_rows).toBe(4);
    expect(counts.explicit).toBe(10);
    expect(counts.implicit).toBeGreaterThanOrEqual(7);
    expect(counts.contextual).toBeGreaterThanOrEqual(6);
    expect(counts.negative_control).toBeGreaterThanOrEqual(6);
  });

  test('checkSingleLineYamlDescription distinguishes single-line vs block scalars', () => {
    expect(checkSingleLineYamlDescription('name: a\ndescription: Single line summary.\n').ok).toBe(true);
    expect(checkSingleLineYamlDescription('name: a\ndescription: |\n  Block scalar text.\n')).toEqual({
      ok: false,
      style: 'literal_block',
    });
    expect(checkSingleLineYamlDescription('name: a\ndescription: >-\n  Folded block text.\n')).toEqual({
      ok: false,
      style: 'folded_block',
    });
    expect(checkSingleLineYamlDescription('name: a\ndescription: First line\n  continued line\n')).toEqual({
      ok: false,
      style: 'multiline_wrapped',
    });
  });

  test('analyzeRoutingPrefix detects 4096-byte truncation and heavy code-fence prefixes', () => {
    const heavyCode = '```js\n' + 'const x = 1;\n'.repeat(400) + '```\n';
    const res = analyzeRoutingPrefix(heavyCode, ['audit invoice'], 'Audit invoices');
    expect(res.truncated).toBe(true);
    expect(res.indexed_bytes).toBeLessThanOrEqual(4096);
    expect(res.code_fence_share).toBeGreaterThan(0.9);
    expect(res.low_density).toBe(true);
  });
});

describe('4-bucket matrix evaluation and 4-axis diagnostic scorecard', () => {
  test('emits complete 4-axis scorecards across default and all installs with process and hygiene signals', async () => {
    const fx = buildSyntheticFixture();
    const report = await runTriggerMatrix({
      install: 'both',
      skillsDir: fx.skillsDir,
      setsFile: fx.setsFile,
      coverageFile: null,
      benchRowsDir: fx.benchRowsDir,
      counterfactual: true,
    });

    expect(report.installs).toHaveLength(2);
    const defaultInst = report.installs.find((i) => i.profile === 'default');
    const allInst = report.installs.find((i) => i.profile === 'all');

    expect(defaultInst.catalog.installed_skills).toBe(3);
    expect(allInst.catalog.installed_skills).toBe(5);

    for (const bucket of BUCKETS) {
      expect(allInst.by_bucket[bucket]).toBeDefined();
      expect(allInst.by_bucket[bucket].outcome.total).toBeGreaterThan(0);
      expect(allInst.by_bucket[bucket].efficiency.latency_ms.p50).toBeGreaterThanOrEqual(0);
    }

    // Outcome: healthy baseline achieves strong explicit/implicit recall and low FP
    expect(allInst.by_bucket.explicit.outcome.top1_strict_accuracy).toBe(1);
    expect(allInst.by_bucket.implicit.outcome.topk_strict_recall).toBe(1);
    expect(allInst.by_bucket.negative_control.outcome.false_trigger_rate).toBe(0);

    // Process: hardening_docs gap, compose closure activation, and reference-doc hit attribution
    const proc = allInst.scorecard.process;
    expect(proc.hardening_docs_visibility.declared_skills_count).toBe(1);
    expect(proc.hardening_docs_visibility.visibility_gap_count).toBe(1);
    expect(proc.hardening_docs_visibility.visibility_gap_skills[0].slug).toBe('pdf-builder');
    expect(proc.compose_closure.composable_skills_installed).toBe(1);
    expect(proc.compose_closure.activation_rate).toBe(1);
    expect(
      proc.parent_vs_reference_hit_share.skills_with_references.reference
      + proc.parent_vs_reference_hit_share.skills_with_references.hybrid,
    ).toBeGreaterThanOrEqual(1);

    // Style / hygiene: single-line YAML check and prefix density
    const hy = allInst.scorecard.style_hygiene;
    expect(hy.single_line_yaml_description.fail_count).toBe(1);
    expect(hy.single_line_yaml_description.multiline_skills[0].slug).toBe('qr-studio');
    expect(hy.routing_prefix_4096.low_density_skills.some((s) => s.slug === 'invoice-audit')).toBe(true);

    // Per-set and per-skill scorecards
    expect(Object.keys(allInst.by_set).sort()).toEqual(['analytics', 'default']);
    expect(allInst.per_skill).toHaveLength(5);

    // Markdown renderer includes all four axis headings and counterfactual table
    const md = renderMarkdownReport(report);
    expect(md).toContain('### Axis 1: Outcome (Per Bucket)');
    expect(md).toContain('### Axis 2: Process');
    expect(md).toContain('### Axis 3: Style / Hygiene');
    expect(md).toContain('### Axis 4: Efficiency');
    expect(md).toContain('### Offline Dev Counterfactual Gate Sweep');
  });

  test('planted regression: broken trigger drops Explicit and Implicit recall', async () => {
    const baseFx = buildSyntheticFixture();
    const brokenFx = buildSyntheticFixture({ breakQrTriggers: true, rivalWorkflowTrigger: true });
    const disabledFx = buildSyntheticFixture({ disableQrInvocation: true });

    const baseMeta = loadCatalogMetadata({ skillsDir: baseFx.skillsDir, setsFile: baseFx.setsFile, coverageFile: null });
    const brokenMeta = loadCatalogMetadata({ skillsDir: brokenFx.skillsDir, setsFile: brokenFx.setsFile, coverageFile: null });
    const disabledMeta = loadCatalogMetadata({ skillsDir: disabledFx.skillsDir, setsFile: disabledFx.setsFile, coverageFile: null });

    const baseRes = await evaluateInstall({ catalogMeta: baseMeta, profile: 'all', benchRowsDir: baseFx.benchRowsDir });
    const brokenRes = await evaluateInstall({ catalogMeta: brokenMeta, profile: 'all', benchRowsDir: brokenFx.benchRowsDir });
    const disabledRes = await evaluateInstall({ catalogMeta: disabledMeta, profile: 'all', benchRowsDir: disabledFx.benchRowsDir });

    const baseQr = baseRes.per_skill.find((s) => s.slug === 'qr-studio');
    const brokenQr = brokenRes.per_skill.find((s) => s.slug === 'qr-studio');
    const disabledQr = disabledRes.per_skill.find((s) => s.slug === 'qr-studio');

    // Healthy baseline triggers on both explicit and implicit probes
    expect(baseQr.outcome.explicit_top1).toBe(1);
    expect(baseQr.outcome.implicit_topk).toBe(1);

    // Broken triggers drop BOTH explicit workflow top-1 and implicit top-k recall sharply
    expect(brokenRes.by_bucket.explicit.outcome.top1_strict_accuracy).toBeLessThan(baseRes.by_bucket.explicit.outcome.top1_strict_accuracy);
    expect(brokenRes.by_bucket.implicit.outcome.topk_strict_recall).toBeLessThan(baseRes.by_bucket.implicit.outcome.topk_strict_recall);
    expect(brokenQr.outcome.explicit_top1).toBeLessThan(baseQr.outcome.explicit_top1);
    expect(brokenQr.outcome.implicit_topk).toBe(0);
    expect(brokenRes.scorecard.outcome.zero_activation_non_explicit_skills).toContain('qr-studio');

    // Non-invocable skill drops direct selector explicit recall to 0% as well
    expect(disabledQr.indexed).toBe(false);
    expect(disabledQr.outcome.explicit_topk).toBe(0);
    expect(disabledQr.outcome.implicit_topk).toBe(0);
    expect(disabledRes.scorecard.outcome.zero_activation_all_skills).toContain('qr-studio');
  });

  test('planted regression: noisy trigger spikes Negative Control FP rate', async () => {
    const baseFx = buildSyntheticFixture();
    const noisyFx = buildSyntheticFixture({ addNoisyTriggers: true });

    const baseMeta = loadCatalogMetadata({ skillsDir: baseFx.skillsDir, setsFile: baseFx.setsFile, coverageFile: null });
    const noisyMeta = loadCatalogMetadata({ skillsDir: noisyFx.skillsDir, setsFile: noisyFx.setsFile, coverageFile: null });

    const baseRes = await evaluateInstall({ catalogMeta: baseMeta, profile: 'all', benchRowsDir: baseFx.benchRowsDir });
    const noisyRes = await evaluateInstall({ catalogMeta: noisyMeta, profile: 'all', benchRowsDir: noisyFx.benchRowsDir });

    expect(baseRes.by_bucket.negative_control.outcome.false_trigger_rate).toBe(0);
    expect(noisyRes.by_bucket.negative_control.outcome.false_trigger_rate).toBeGreaterThanOrEqual(0.5);
    expect(noisyRes.by_bucket.negative_control.outcome.false_triggers).toBeGreaterThan(baseRes.by_bucket.negative_control.outcome.false_triggers);
    expect(noisyRes.scorecard.outcome.top_false_trigger_skills[0].skill).toBe('doc-helper');
  });

  test('flags closure token headroom within 10% of cap and exact static trigger collisions', () => {
    const fx = buildSyntheticFixture({ tightClosureTokens: true, duplicateTrigger: true });
    const meta = loadCatalogMetadata({ skillsDir: fx.skillsDir, setsFile: fx.setsFile, coverageFile: null });
    const hygiene = analyzeStyleHygiene(meta, meta.diskSlugs);

    expect(hygiene.closure_token_headroom.within_10pct_cap_count).toBeGreaterThanOrEqual(1);
    expect(hygiene.closure_token_headroom.within_10pct_cap_skills.some((s) => s.slug === 'pdf-builder')).toBe(true);

    expect(hygiene.static_trigger_overlap_pairs.length).toBeGreaterThanOrEqual(1);
    const pair = hygiene.static_trigger_overlap_pairs.find(
      (p) => (p.skill_a === 'chart-maker' && p.skill_b === 'pdf-builder'),
    );
    expect(pair).toBeDefined();
    expect(pair.exact_shared_triggers).toContain('render print-ready pdf');
  });

  test('offline evaluation is deterministic across runs and counterfactual sweep quantifies FP reduction', async () => {
    const noisyFx = buildSyntheticFixture({ addNoisyTriggers: true });
    const opts = {
      install: 'all',
      skillsDir: noisyFx.skillsDir,
      setsFile: noisyFx.setsFile,
      coverageFile: null,
      benchRowsDir: noisyFx.benchRowsDir,
      counterfactual: true,
    };

    const run1 = await runTriggerMatrix(opts);
    const run2 = await runTriggerMatrix(opts);

    expect(run1.installs[0].catalog.catalog_hash).toBe(run2.installs[0].catalog.catalog_hash);
    expect(run1.installs[0].catalog.index_hash).toBe(run2.installs[0].catalog.index_hash);
    expect(run1.installs[0].scorecard.outcome).toEqual(run2.installs[0].scorecard.outcome);
    expect(run1.installs[0].scorecard.process).toEqual(run2.installs[0].scorecard.process);
    expect(run1.installs[0].scorecard.style_hygiene).toEqual(run2.installs[0].scorecard.style_hygiene);
    expect(run1.installs[0].counterfactual_gates).toEqual(run2.installs[0].counterfactual_gates);

    const cf = run1.installs[0].counterfactual_gates;
    expect(cf.baseline_neg_fp).toBeGreaterThan(0);
    expect(cf.candidates.length).toBeGreaterThanOrEqual(6);
    expect(cf.candidates.every((c) => c.neg_fp_after + c.neg_fp_removed === c.neg_fp_before)).toBe(true);
  });

  test('excludes conflicting dev+heldout bench rows and cross-source heldout intent collisions', () => {
    const fx = buildSyntheticFixture();
    const benchFile = path.join(fx.benchRowsDir, 'collision.jsonl');
    writeFile(
      benchFile,
      [
        JSON.stringify({ id: 'b-conflict-1', half: 'dev', split: 'heldout', intent: 'CONFLICT_SPLIT_HELDOUT_TOKEN', expected_skill: 'qr-studio' }),
        JSON.stringify({ id: 'b-conflict-2', half: 'dev', split: 'test', intent: 'CONFLICT_SPLIT_TEST_TOKEN', expected_skill: 'qr-studio' }),
        JSON.stringify({ id: 'b-heldout-dup', half: 'heldout', intent: 'Shared heldout prompt text!', expected_skill: null }),
      ].join('\n') + '\n',
    );
    const colocFile = path.join(fx.skillsDir, 'qr-studio', 'routing-eval.jsonl');
    const existing = fs.readFileSync(colocFile, 'utf8');
    writeFile(
      colocFile,
      existing + JSON.stringify({ id: 'qr-dup-dev', half: 'dev', intent: '  shared heldout prompt text  ', expected_skill: null }) + '\n',
    );

    const meta = loadCatalogMetadata({ skillsDir: fx.skillsDir, setsFile: fx.setsFile, coverageFile: null });
    const { probes, counts } = loadTriggerMatrixProbes({
      catalogMeta: meta,
      installedSlugs: meta.diskSlugs,
      benchRowsDir: fx.benchRowsDir,
    });

    const punctuatedBenchFile = path.join(fx.benchRowsDir, 'punctuated-dup.jsonl');
    writeFile(
      punctuatedBenchFile,
      [
        JSON.stringify({ id: 'b-punc-heldout', half: 'heldout', intent: 'Punctuated held-out bench prompt!', expected_skill: null }),
        JSON.stringify({ id: 'b-punc-dev-exact', half: 'dev', intent: 'Punctuated held-out bench prompt!', expected_skill: null }),
        JSON.stringify({ id: 'b-punc-dev-variant', half: 'dev', intent: '  punctuated held-out bench prompt? ', expected_skill: null }),
      ].join('\n') + '\n',
    );
    const meta2 = loadCatalogMetadata({ skillsDir: fx.skillsDir, setsFile: fx.setsFile, coverageFile: null });
    const { probes: probes2, counts: counts2 } = loadTriggerMatrixProbes({
      catalogMeta: meta2,
      installedSlugs: meta2.diskSlugs,
      benchRowsDir: fx.benchRowsDir,
    });

    const intents = probes2.map((p) => p.intent);
    expect(intents.some((t) => t.includes('CONFLICT_SPLIT_HELDOUT_TOKEN'))).toBe(false);
    expect(intents.some((t) => t.includes('CONFLICT_SPLIT_TEST_TOKEN'))).toBe(false);
    expect(intents.some((t) => t.toLowerCase().includes('shared heldout prompt text'))).toBe(false);
    expect(intents.some((t) => t.toLowerCase().includes('punctuated held-out bench prompt'))).toBe(false);
    expect(counts2.excluded_heldout_intent_collisions).toBe(3);

    const emptyBenchDir = makeTempDir('gskills-tm-empty-bench-');
    const repoMeta = loadCatalogMetadata({});
    const repoGuard = loadTriggerMatrixProbes({
      catalogMeta: repoMeta,
      installedSlugs: repoMeta.diskSlugs,
      benchRowsDir: emptyBenchDir,
    });
    expect(repoGuard.counts.excluded_heldout_intent_collisions).toBeGreaterThanOrEqual(1);
  });

  test('rejects missing expected_skill instead of coercing undefined to negative_control', () => {
    const fx = buildSyntheticFixture();
    const colocFile = path.join(fx.skillsDir, 'qr-studio', 'routing-eval.jsonl');
    const existing = fs.readFileSync(colocFile, 'utf8');
    writeFile(
      colocFile,
      existing + JSON.stringify({ id: 'bad-row', half: 'dev', intent: 'Create a vector barcode' }) + '\n',
    );

    const meta = loadCatalogMetadata({ skillsDir: fx.skillsDir, setsFile: fx.setsFile, coverageFile: null });
    expect(() => loadTriggerMatrixProbes({
      catalogMeta: meta,
      installedSlugs: meta.diskSlugs,
      benchRowsDir: fx.benchRowsDir,
    })).toThrow(/Missing required expected_skill/);
  });

  test('named install profiles include default set unless isolatedSets is set, keep subset hashes deterministic, handle long multi-set profiles, and report N/A for 0-denominator compose', async () => {
    const fx = buildSyntheticFixture();
    const longSets = {
      default: { description: 'Default set.', skills: ['qr-studio', 'doc-helper', 'invoice-audit'] },
      'alpha-long-workflow-set': { description: 'Set A.', skills: ['chart-maker'] },
      'bravo-long-workflow-set': { description: 'Set B.', skills: ['pdf-builder'] },
      'charlie-long-workflow-set': { description: 'Set C.', skills: ['qr-studio'] },
      'delta-long-workflow-set': { description: 'Set D.', skills: ['doc-helper'] },
      'echo-long-workflow-set': { description: 'Set E.', skills: ['invoice-audit'] },
    };
    writeFile(fx.setsFile, JSON.stringify({ sets: longSets }, null, 2));
    const meta = loadCatalogMetadata({ skillsDir: fx.skillsDir, setsFile: fx.setsFile, coverageFile: null });

    const withDefault = resolveInstallSlugs(meta, 'alpha-long-workflow-set');
    expect(withDefault).toContain('qr-studio');
    expect(withDefault).toContain('doc-helper');
    expect(withDefault).toContain('chart-maker');

    const isolated = resolveInstallSlugs(meta, 'alpha-long-workflow-set', { isolatedSets: true });
    expect(isolated).toEqual(['chart-maker']);

    const subRun1 = await evaluateInstall({
      catalogMeta: meta,
      profile: 'alpha-long-workflow-set',
      isolatedSets: true,
      benchRowsDir: fx.benchRowsDir,
    });
    const subRun2 = await evaluateInstall({
      catalogMeta: meta,
      profile: 'alpha-long-workflow-set',
      isolatedSets: true,
      benchRowsDir: fx.benchRowsDir,
    });
    expect(subRun1.catalog.catalog_hash).toBe(subRun2.catalog.catalog_hash);
    expect(subRun1.catalog.index_hash).toBe(subRun2.catalog.index_hash);

    expect(subRun1.scorecard.process.compose_closure.triggered_turns).toBe(0);
    expect(subRun1.scorecard.process.compose_closure.activation_rate).toBeNull();
    const md = renderMarkdownReport({
      schema_version: 1,
      generated_at: '2026-12-11T00:00:00.000Z',
      ranker_id: subRun1.ranker.id,
      ranker_version: subRun1.ranker.version,
      installs: [subRun1],
    });
    expect(md).toContain('Compose-closure activation rate:** N/A (0/0');

    const longProfile = 'alpha-long-workflow-set,bravo-long-workflow-set,charlie-long-workflow-set,delta-long-workflow-set,echo-long-workflow-set';
    expect(longProfile.length).toBeGreaterThan(64);
    const longRes = await evaluateInstall({
      catalogMeta: meta,
      profile: longProfile,
      benchRowsDir: fx.benchRowsDir,
    });
    expect(longRes.catalog.indexed_skills).toBe(5);
    expect(longRes.profile).toBe(longProfile);
  });

  test('winning-scope hit attribution does not miscount shared vocabulary as hybrid and avoids self-overlap pairs', async () => {
    const fx = buildSyntheticFixture();
    writeFile(
      path.join(fx.skillsDir, 'chart-maker', 'SKILL.md'),
      [
        '---',
        'name: chart-maker',
        'description: Build SVG and PNG charts from tabular CSV metrics.',
        'triggers:',
        '  - "Chart Builder"',
        '  - "chart builder"',
        '  - "plot scatter chart"',
        '---',
        '',
        '# Chart Maker',
        '',
        'Use this skill to plot CSV data as charts.',
      ].join('\n') + '\n',
    );
    writeFile(
      path.join(fx.skillsDir, 'doc-helper', 'SKILL.md'),
      [
        '---',
        'name: doc-helper',
        'description: Draft concise executive summary briefs.',
        'triggers:',
        '  - "summary brief"',
        '---',
        '',
        '# Doc Helper',
        '',
        'Draft clean summary briefs.',
      ].join('\n') + '\n',
    );
    writeFile(
      path.join(fx.skillsDir, 'doc-helper', 'references', 'extended.md'),
      [
        '---',
        'name: extended-brief-guide',
        'description: Extended guidance for quarterly board summary brief decks and appendices.',
        'triggers:',
        '  - "quarterly board summary brief deck appendix"',
        '  - "board appendix checklist"',
        '---',
        '',
        '# Extended Brief Guide',
        '',
        'Use this reference for quarterly board appendix formatting and checklist steps.',
      ].join('\n') + '\n',
    );
    writeFile(
      path.join(fx.skillsDir, 'doc-helper', 'routing-eval.jsonl'),
      [
        JSON.stringify({ id: 'dh-parent-exact', half: 'dev', intent: 'summary brief', expected_skill: 'doc-helper' }),
        JSON.stringify({ id: 'dh-ref-only', half: 'dev', intent: 'board appendix checklist formatting', expected_skill: 'doc-helper' }),
      ].join('\n') + '\n',
    );

    const meta = loadCatalogMetadata({ skillsDir: fx.skillsDir, setsFile: fx.setsFile, coverageFile: null });
    const hygiene = analyzeStyleHygiene(meta, meta.diskSlugs);
    expect(hygiene.static_trigger_overlap_pairs.some((p) => p.skill_a === p.skill_b)).toBe(false);

    const res = await evaluateInstall({
      catalogMeta: meta,
      profile: 'all',
      benchRowsDir: fx.benchRowsDir,
      includeContextWrappers: false,
    });
    const dhHits = res.scorecard.process.parent_vs_reference_hit_share.skills_with_references.by_skill['doc-helper'];
    expect(dhHits).toBeDefined();
    expect(dhHits.reference + dhHits.hybrid).toBeGreaterThanOrEqual(1);
    expect(dhHits.parent + dhHits.ambiguous).toBeGreaterThanOrEqual(1);

    const mockIx = {
      docRefCount: [1],
      docPhraseCount: [2],
      phraseDoc: [0, 0],
      phraseRef: [0, 1],
      phraseKind: [0, 0],
      termIndex: (t) => (t === 'summary' ? 0 : t === 'brief' ? 1 : -1),
      phrasePostings: () => [0, 1],
      postings: () => ({ docs: [0], tfs: [0, 1, 0] }),
      refPostings: () => ({ refs: [0], tfs: [1, 0] }),
      refDoc: [0],
    };
    expect(
      classifyParentVsReferenceHit(mockIx, new Map([['doc-helper', 0]]), {
        id: 'doc-helper',
        match_strength: 'strong',
        reason: 'triggers: summary, brief; description: summary',
      }),
    ).toBe('ambiguous');
  });
});

describe('CLI interface', () => {
  test('supports --json, --markdown, --out, --help, and fails cleanly on invalid flags', () => {
    const fx = buildSyntheticFixture();
    const jsonOut = path.join(fx.root, 'out.json');
    const mdOut = path.join(fx.root, 'out.md');

    execFileSync(
      'node',
      [
        CLI_PATH,
        '--install', 'all',
        '--skills-dir', fx.skillsDir,
        '--sets-file', fx.setsFile,
        '--bench-rows-dir', fx.benchRowsDir,
        '--json',
        '--out', jsonOut,
      ],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    expect(parsed.schema_version).toBe(1);
    expect(parsed.installs).toHaveLength(1);
    expect(parsed.installs[0].catalog.installed_skills).toBe(5);

    execFileSync(
      'node',
      [
        CLI_PATH,
        '--install', 'default',
        '--skills-dir', fx.skillsDir,
        '--sets-file', fx.setsFile,
        '--bench-rows-dir', fx.benchRowsDir,
        '--markdown',
        '--out', mdOut,
      ],
      { encoding: 'utf8' },
    );
    const md = fs.readFileSync(mdOut, 'utf8');
    expect(md).toContain('# 4-Bucket Skill-Trigger Matrix Diagnostic Scorecard');
    expect(md).toContain('Install Profile: `default`');

    const help = execFileSync('node', [CLI_PATH, '--help'], { encoding: 'utf8' });
    expect(help).toContain('Usage: node tools/eval/trigger-matrix.mjs');

    let badExit = 0;
    try {
      execFileSync('node', [CLI_PATH, '--not-a-real-flag'], { stdio: 'pipe' });
    } catch (err) {
      badExit = err.status;
    }
    expect(badExit).toBe(2);
  });
});
