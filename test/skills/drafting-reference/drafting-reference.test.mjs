import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateComposeDirs } from '../../../lib/compose-check.mjs';
import { buildSkillIndex, resolveSkills } from '../../../lib/core/resolver.js';
import { resolverRuntime } from '../../../lib/install/resolver.mjs';
import { gskillsPaths, shellQuote } from '../../../lib/install/util.mjs';
import { gskills, install, makeEnv, readJson, shimBin, testDir, whichReal } from '../../install/helpers.mjs';
import {
  buildSpecSheet,
  computeLayout,
  lintSpec,
  renderPdf,
  renderSvg,
  runCli,
  sampleSpec,
} from '../../../skills/spec-sheet-pdf-generator/scripts/spec-sheet.mjs';

setDefaultTimeout(60_000);

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLI = path.join(REPO, 'lib', 'install', 'cli.mjs');
const SPEC_SCRIPT = path.join(REPO, 'skills', 'spec-sheet-pdf-generator', 'scripts', 'spec-sheet.mjs');

function machine(label) {
  const root = testDir(label);
  const shim = shimBin(root, {
    claude: 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(REPO, 'test/install/stand-ins/claude.mjs')) + ' "$@"',
    codex: 'echo "codex-cli 0.170.0"',
  });
  for (const [name, bin] of [['bun', process.execPath], ['node', whichReal('node')], ['git', whichReal('git')], ['env', whichReal('env')]]) {
    fs.symlinkSync(bin, path.join(shim, name));
  }
  const env = makeEnv(root, {
    PATH: shim,
    GSKILLS_STATE_ROOT: path.join(root, 'resolver'),
    GBRAIN_TEST_SKILL_LANE_DEADLINE_MS: '10000',
    GBRAIN_TEST_SKILL_LANE_START_MS: '10000',
  });
  return { root, env, paths: gskillsPaths(env) };
}

describe('drafting-reference opt-in composable pair — metadata, static graph, CLI & install route', () => {
  test('sets.json marks drafting-reference opt_in_only: true, brain_mode: none, never in default, and validateComposeGraph returns 0 errors / 0 warnings', () => {
    const sets = JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8')).sets;
    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;

    expect(sets.default.skills).not.toContain('open-drafting-standard');
    expect(sets.default.skills).not.toContain('spec-sheet-pdf-generator');
    expect(sets['drafting-reference'].opt_in_only).toBe(true);
    expect(sets['drafting-reference'].skills).toEqual(['open-drafting-standard', 'spec-sheet-pdf-generator']);
    expect(modes['open-drafting-standard']).toEqual({ brain_mode: 'none' });
    expect(modes['spec-sheet-pdf-generator']).toEqual({ brain_mode: 'none' });

    const res = validateComposeDirs([path.join(REPO, 'skills')], {
      rootDir: REPO,
      sets,
      brainModes: modes,
      aliasMode: 'error',
      targetSlugs: ['open-drafting-standard', 'spec-sheet-pdf-generator'],
    });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);

    const parentGraph = res.graphs['spec-sheet-pdf-generator'];
    expect(parentGraph.descendants.map((d) => ({ slug: d.slug, mode: d.effectiveMode, sections: d.sections }))).toEqual([
      { slug: 'open-drafting-standard', mode: 'required', sections: ['§1', '§2', '§4', '§5', '§6'] },
    ]);
    expect(parentGraph.requiredClosureTokens).toBeLessThanOrEqual(parentGraph.tokenBudget);
    expect(res.skills.get('open-drafting-standard').hasComposabilityContract).toBe(true);
    expect(res.skills.get('open-drafting-standard').mutating).toBe(false);
    expect(res.skills.get('spec-sheet-pdf-generator').composedSkillsSection).not.toBeNull();
  });

  test('gskills skills tree and resolve inspect the pair cleanly (composed parent expansion AND standalone base routing)', () => {
    const { env } = machine('drafting-cli-inspect');
    const skillsDir = path.join(REPO, 'skills');

    const treeRun = spawnSync(process.execPath, [CLI, 'skills', 'tree', 'spec-sheet-pdf-generator', '--dir', skillsDir, '--json'], { encoding: 'utf8', env });
    expect(treeRun.status, treeRun.stdout + treeRun.stderr).toBe(0);
    const treeOut = JSON.parse(treeRun.stdout.trim());
    expect(treeOut.status).toBe('runnable');
    expect(treeOut.within_budget).toBe(true);
    expect(treeOut.cycles).toEqual([]);
    expect(treeOut.resolved.map((d) => d.slug)).toEqual(['open-drafting-standard']);

    const resolveSlugRun = spawnSync(process.execPath, [CLI, 'skills', 'resolve', 'spec-sheet-pdf-generator', '--dir', skillsDir, '--json'], { encoding: 'utf8', env });
    expect(resolveSlugRun.status, resolveSlugRun.stdout + resolveSlugRun.stderr).toBe(0);
    const resolveSlugOut = JSON.parse(resolveSlugRun.stdout.trim());
    expect(resolveSlugOut.status).toBe('runnable');
    expect(resolveSlugOut.missing).toEqual([]);
    expect(resolveSlugOut.blocked).toEqual([]);

    // Parent prompt expands open-drafting-standard as composed required child
    const parentQuery = spawnSync(
      process.execPath,
      [CLI, 'skills', 'resolve', '--text', 'generate component spec sheet PDF and SVG blueprint from JSON', '--dir', skillsDir, '--json'],
      { encoding: 'utf8', env },
    );
    expect(parentQuery.status, parentQuery.stdout + parentQuery.stderr).toBe(0);
    const parentOut = JSON.parse(parentQuery.stdout.trim());
    const parentIds = (parentOut.suggestions ?? []).map((s) => s.id);
    expect(parentIds).toContain('spec-sheet-pdf-generator');
    expect(parentIds).toContain('open-drafting-standard');
    expect(parentOut.compose?.groups?.find((g) => g.primary === 'spec-sheet-pdf-generator')?.required_children).toEqual(['open-drafting-standard']);
    expect(parentOut.block).toContain('required_by: "spec-sheet-pdf-generator"');

    // Direct domain query ranks open-drafting-standard #1 standalone with 0 required composed children
    const baseQuery = spawnSync(
      process.execPath,
      [CLI, 'skills', 'resolve', '--text', 'check engineering drawing tolerances and audit GD&T datum frame rules', '--dir', skillsDir, '--json'],
      { encoding: 'utf8', env },
    );
    expect(baseQuery.status, baseQuery.stdout + baseQuery.stderr).toBe(0);
    const baseOut = JSON.parse(baseQuery.stdout.trim());
    expect(baseOut.suggestions?.[0]?.id).toBe('open-drafting-standard');
    expect(baseOut.compose?.groups?.[0]).toMatchObject({ primary: 'open-drafting-standard', status: 'runnable', required_children: [] });
  });

  test('fresh standalone install skips opt-in drafting-reference; explicit --set drafting-reference installs and resolves both standalone + composed', async () => {
    const fresh = machine('drafting-opt-in-fresh');
    const freshRes = install(REPO, ['--yes', '--harness', 'codex'], fresh.env);
    expect(freshRes.status, freshRes.out).toBe(0);
    const freshState = readJson(fresh.paths.state);
    expect(freshState.sets).not.toContain('drafting-reference');
    expect(freshState.skills['open-drafting-standard']).toBeUndefined();
    expect(freshState.skills['spec-sheet-pdf-generator']).toBeUndefined();

    // Opt in via gskills add drafting-reference
    const added = gskills(['add', 'drafting-reference', '--yes'], fresh.env);
    expect(added.status, added.out).toBe(0);
    const optedState = readJson(fresh.paths.state);
    expect(optedState.sets).toContain('drafting-reference');
    expect(optedState.skills['open-drafting-standard']).toBeDefined();
    expect(optedState.skills['spec-sheet-pdf-generator']).toBeDefined();

    const runtime = resolverRuntime(fresh.paths, optedState, fresh.env);
    const catalog = optedState.harnesses.codex.catalog;

    const parentTurn = await resolveSkills(
      { message: 'generate component spec sheet PDF from bracket JSON', harness: 'codex' },
      { runtime, catalogs: [catalog], router: false },
    );
    expect(parentTurn.output.suggestions.map((s) => s.id)).toContain('spec-sheet-pdf-generator');
    expect(parentTurn.output.suggestions.map((s) => s.id)).toContain('open-drafting-standard');

    const baseTurn = await resolveSkills(
      { message: 'review GD&T datum frame and check engineering drawing tolerances', harness: 'codex' },
      { runtime, catalogs: [catalog], router: false },
    );
    expect(baseTurn.output.suggestions?.[0]?.id).toBe('open-drafting-standard');
    expect(baseTurn.output.compose?.groups?.[0]).toMatchObject({ primary: 'open-drafting-standard', status: 'runnable', required_children: [] });
  });

  test('routing-eval.jsonl verifies standalone base non-cannibalization (<5% false parent load)', async () => {
    const root = testDir('drafting-routing-eval');
    const dir = path.join(root, 'skills');
    fs.mkdirSync(dir, { recursive: true });
    const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills;
    for (const name of Object.keys(modes)) {
      if (modes[name].brain_mode !== 'required') {
        fs.cpSync(path.join(REPO, 'skills', name), path.join(dir, name), { recursive: true });
      }
    }
    const stateRoot = path.join(root, 'state');
    fs.mkdirSync(stateRoot, { recursive: true });
    const runtime = {
      hostId: 'gskills',
      hostVersion: '1.0.0',
      rebuildCommandPrefix: ['gskills'],
      allowedRebuildPrefixes: ['gskills'],
      paths: {
        stateRoot,
        configFile: path.join(stateRoot, 'config.json'),
        claudeUserSettings: path.join(root, '.claude', 'settings.json'),
        claudeManagedSettings: [],
        claudeUserSkillsDir: path.join(root, '.claude', 'skills'),
        codexHooksFile: path.join(root, '.codex', 'hooks.json'),
        codexConfigFile: path.join(root, '.codex', 'config.toml'),
        codexManagedHooks: [],
      },
    };
    await buildSkillIndex({ catalog: 'drafting-standalone', harness: 'codex', dirs: [dir] }, { runtime });

    const baseRows = fs
      .readFileSync(path.join(REPO, 'skills', 'open-drafting-standard', 'routing-eval.jsonl'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith('//'))
      .map((l) => JSON.parse(l));
    const basePos = baseRows.filter((r) => r.expected_skill === 'open-drafting-standard');
    let baseHits = 0;
    let falseParentLoads = 0;
    for (const row of basePos) {
      const { output } = await resolveSkills({ message: row.intent, harness: 'codex' }, { runtime, catalogs: ['drafting-standalone'], router: false });
      const top = output.suggestions?.[0];
      if (top?.id === 'open-drafting-standard') baseHits++;
      if (top?.id === 'spec-sheet-pdf-generator') falseParentLoads++;
    }
    expect(baseHits / basePos.length).toBe(1);
    expect(falseParentLoads).toBe(0);

    const parentRows = fs
      .readFileSync(path.join(REPO, 'skills', 'spec-sheet-pdf-generator', 'routing-eval.jsonl'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith('//'))
      .map((l) => JSON.parse(l));
    const parentPos = parentRows.filter((r) => r.expected_skill === 'spec-sheet-pdf-generator');
    let parentHits = 0;
    for (const row of parentPos) {
      const { output } = await resolveSkills({ message: row.intent, harness: 'codex' }, { runtime, catalogs: ['drafting-standalone'], router: false });
      const ids = (output.suggestions ?? []).map((s) => s.id);
      if (ids.includes('spec-sheet-pdf-generator') && ids.includes('open-drafting-standard')) parentHits++;
    }
    expect(parentHits / parentPos.length).toBeGreaterThanOrEqual(0.8);
  });
});

describe('skills/spec-sheet-pdf-generator/scripts/spec-sheet.mjs — offline linter & SVG/PDF generator', () => {
  test('sample spec passes lint with 0 errors and builds valid SVG, valid PDF 1.4, and lint JSON', () => {
    const root = testDir('spec-sheet-build');
    const specFile = path.join(root, 'bracket.spec.json');
    const outDir = path.join(root, 'out');

    const initRun = spawnSync(process.execPath, [SPEC_SCRIPT, 'init', specFile, '--json'], { encoding: 'utf8' });
    expect(initRun.status, initRun.stderr).toBe(0);
    expect(fs.existsSync(specFile)).toBe(true);

    const lintRun = spawnSync(process.execPath, [SPEC_SCRIPT, 'lint', specFile, '--json'], { encoding: 'utf8' });
    expect(lintRun.status, lintRun.stdout + lintRun.stderr).toBe(0);
    const lintJson = JSON.parse(lintRun.stdout);
    expect(lintJson.ok).toBe(true);
    expect(lintJson.error_count).toBe(0);
    expect(lintJson.warning_count).toBe(0);

    const buildRun = spawnSync(process.execPath, [SPEC_SCRIPT, 'build', specFile, '--out', outDir, '--json'], { encoding: 'utf8' });
    expect(buildRun.status, buildRun.stdout + buildRun.stderr).toBe(0);
    const buildJson = JSON.parse(buildRun.stdout);
    expect(buildJson.ok).toBe(true);
    expect(fs.existsSync(buildJson.artifacts.svg)).toBe(true);
    expect(fs.existsSync(buildJson.artifacts.pdf)).toBe(true);
    expect(fs.existsSync(buildJson.artifacts.lint)).toBe(true);

    const svg = fs.readFileSync(buildJson.artifacts.svg, 'utf8');
    expect(svg).toContain('data-projection="THIRD-ANGLE-ANSI"');
    expect(svg).toContain('PN-4020-A REV-A');
    expect(svg).toContain('FRONT VIEW');
    expect(svg).toContain('TOP VIEW');
    expect(svg).toContain('RIGHT VIEW');

    const pdfBuf = fs.readFileSync(buildJson.artifacts.pdf);
    const pdfStr = pdfBuf.toString('utf8');
    expect(pdfStr.startsWith('%PDF-1.4\n')).toBe(true);
    expect(pdfStr.trimEnd().endsWith('%%EOF')).toBe(true);
    // Verify xref byte offset matches actual position of "xref\n"
    const startxrefMatch = /startxref\n(\d+)\n%%EOF/.exec(pdfStr);
    expect(startxrefMatch).not.toBeNull();
    const declaredXref = Number(startxrefMatch[1]);
    expect(pdfBuf.subarray(declaredXref, declaredXref + 5).toString('utf8')).toBe('xref\n');
  });

  test('THIRD-ANGLE-ANSI vs FIRST-ANGLE-ISO swaps orthographic view placement and projection symbol', () => {
    const third = sampleSpec();
    third.sheet.projection = 'THIRD-ANGLE-ANSI';
    const thirdLayout = computeLayout(third);
    expect(thirdLayout.views.top.y).toBeLessThan(thirdLayout.views.front.y);
    expect(thirdLayout.views.side.x).toBeGreaterThan(thirdLayout.views.front.x);

    const first = sampleSpec();
    first.sheet.projection = 'FIRST-ANGLE-ISO';
    const firstLayout = computeLayout(first);
    expect(firstLayout.views.top.y).toBeGreaterThan(firstLayout.views.front.y);
    expect(firstLayout.views.side.x).toBeLessThan(firstLayout.views.front.x);

    const thirdSvg = renderSvg(third, thirdLayout);
    const firstSvg = renderSvg(first, firstLayout);
    expect(thirdSvg).toContain('data-projection="THIRD-ANGLE-ANSI"');
    expect(firstSvg).toContain('data-projection="FIRST-ANGLE-ISO"');
    expect(thirdSvg).not.toBe(firstSvg);
  });

  test('linter catches title-block, NTS scale, orphan datum, datum order, planar MMC, critical finish, closed chain, font floor, and title-block collision defects', () => {
    const bad = sampleSpec();
    bad.part.revision = '';
    bad.part.date = '12/08/2026';
    bad.sheet.scale = 'NTS';
    bad.sheet.font_height_mm = 1.8;
    bad.fcf.push({ id: 'G_BAD1', control: 'flatness', tolerance: 0.05, modifier: 'M', datums: [], feature_kind: 'planar', applies_to: 'face' });
    bad.fcf.push({ id: 'G_BAD2', control: 'position', tolerance: 0.1, modifier: 'M', datums: ['B', 'Z'], feature_kind: 'size', applies_to: 'hole' });
    bad.features[0].ra_um = null;
    // Remove reference flag on D3 so D2 (42) + D3 (78) == D1 (120) over-constrains the X chain
    bad.dimensions[2].reference = false;

    const res = lintSpec(bad);
    expect(res.ok).toBe(false);
    const codes = new Set(res.errors.map((e) => e.code));
    expect(codes.has('SS_TITLE_BLOCK')).toBe(true);
    expect(codes.has('SS_SCALE_NTS')).toBe(true);
    expect(codes.has('SS_FONT_HEIGHT')).toBe(true);
    expect(codes.has('SS_MODIFIER_INVALID')).toBe(true);
    expect(codes.has('SS_DATUM_MISSING')).toBe(true);
    expect(codes.has('SS_DATUM_ORDER')).toBe(true);
    expect(codes.has('SS_CRITICAL_FINISH')).toBe(true);
    expect(codes.has('SS_CHAIN_OVERCONSTRAINED')).toBe(true);

    // Oversized part on A4 triggers layout collision/bounds error
    const big = sampleSpec();
    big.sheet.size = 'A4';
    big.envelope = { width: 220, height: 140, depth: 80 };
    const bigRes = lintSpec(big);
    expect(bigRes.ok).toBe(false);
    expect(bigRes.errors.some((e) => e.code === 'SS_LAYOUT_BOUNDS' || e.code === 'SS_LAYOUT_COLLISION')).toBe(true);
  });

  test('refuses build on lint error unless --force-draft watermarks outputs, escapes XML/PDF injection, refuses symlinks and unknown flags', () => {
    const root = testDir('spec-sheet-security');
    const outDir = path.join(root, 'out');
    const bad = sampleSpec();
    bad.part.title = 'BRACKET <script>alert(1)</script> (TEST)\\X';
    bad.sheet.font_height_mm = 1.5;

    const refused = buildSpecSheet(bad, outDir);
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe('SS_LINT_FAILED');

    const draft = buildSpecSheet(bad, outDir, { forceDraft: true });
    expect(draft.ok).toBe(true);
    expect(draft.code).toBe('OK_DRAFT');
    const svg = fs.readFileSync(draft.artifacts.svg, 'utf8');
    expect(svg).toContain('DRAFT - LINT ERRORS');
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('&lt;script&gt;');

    const pdfStr = fs.readFileSync(draft.artifacts.pdf, 'utf8');
    expect(pdfStr).toContain('[WATERMARKED DRAFT]');
    expect(pdfStr).toContain('\\(TEST\\)');

    // Symlink --out refusal
    const realOut = path.join(root, 'real-out');
    fs.mkdirSync(realOut, { recursive: true });
    const symOut = path.join(root, 'sym-out');
    fs.symlinkSync(realOut, symOut);
    expect(buildSpecSheet(sampleSpec(), symOut).code).toBe('SS_PATH_UNSAFE');

    // Unknown flag fails closed
    expect(runCli(['lint', '--unknown-flag']).status).toBe(2);
    expect(runCli(['nope']).status).toBe(2);

    // Direct renderPdf sanity
    const good = sampleSpec();
    const lint = lintSpec(good);
    const pdfBuf = renderPdf(good, lint.layout, lint);
    expect(pdfBuf.toString('utf8')).toContain('COMPLIANCE LINT: PASS \\(0 ERRORS\\)');
  });

  test('renders critical feature tolerances/Ra across SVG, PDF, and lint report, draws every declared datum including B, and honors supplied dimensions[] + label_offset_mm', () => {
    const root = testDir('spec-sheet-fidelity');
    const outDir = path.join(root, 'out');
    const spec = sampleSpec();
    const res = buildSpecSheet(spec, outDir);
    expect(res.ok).toBe(true);

    const svg = fs.readFileSync(res.artifacts.svg, 'utf8');
    const pdf = fs.readFileSync(res.artifacts.pdf, 'utf8');
    const report = JSON.parse(fs.readFileSync(res.artifacts.lint, 'utf8'));

    // 1. Critical feature tolerances and Ra finish present in SVG, PDF, and lint JSON
    expect(svg).toContain('id="feature-specs"');
    expect(svg).toContain('+0.02/-0.00');
    expect(svg).toContain('Ra 0.8');
    expect(svg).toContain('+0.05/-0.05');
    expect(svg).toContain('Ra 1.6');
    expect(pdf).toContain('4. FEATURE TOLERANCES & SURFACE FINISH');
    expect(pdf).toContain('+0.02/-0.00');
    expect(pdf).toContain('Ra 0.8');
    expect(report.features_summary.find((f) => f.id === 'F1')).toMatchObject({
      critical: true,
      tolerance: '+0.02/-0.00',
      ra_um: 0.8,
    });

    // 2. Every declared datum (A, B, C) rendered as a datum symbol on the blueprint
    for (const label of ['A', 'B', 'C']) {
      expect(svg).toContain('data-datum="' + label + '"');
    }
    expect(report.datums_rendered.map((d) => d.label)).toEqual(['A', 'B', 'C']);

    // Unsupported datum view or unknown feature_id fails lint before building
    const badDatumView = sampleSpec();
    badDatumView.datums[1].view = 'isometric';
    expect(lintSpec(badDatumView).errors.some((e) => e.code === 'SS_DATUM_PLACEMENT')).toBe(true);
    const badDatumFeat = sampleSpec();
    badDatumFeat.datums[1].feature_id = 'F99';
    expect(lintSpec(badDatumFeat).errors.some((e) => e.code === 'SS_DATUM_PLACEMENT')).toBe(true);

    // Ambiguous hole datum without feature_id fails lint rather than silently binding F1
    const ambigDatum = sampleSpec();
    ambigDatum.datums[1] = { label: 'B', feature: 'Mounting hole axis', view: 'front' };
    expect(lintSpec(ambigDatum).errors.some((e) => e.code === 'SS_DATUM_PLACEMENT')).toBe(true);

    // Specific hole wording ("Left mounting hole") without feature_id resolves to F2, NOT F1
    const leftHoleDatum = sampleSpec();
    leftHoleDatum.datums[1] = { label: 'B', feature: 'Left mounting hole', view: 'front' };
    const leftHoleRes = buildSpecSheet(leftHoleDatum, path.join(root, 'out-left-hole'));
    expect(leftHoleRes.ok).toBe(true);
    const leftReport = JSON.parse(fs.readFileSync(leftHoleRes.artifacts.lint, 'utf8'));
    expect(leftReport.datums_rendered.find((d) => d.label === 'B').placement).toBe('feature:F2');

    // Overall dimension nominal mismatch and segment overflow fail lint instead of silently clamping
    const badOverall = sampleSpec();
    badOverall.dimensions[0].nominal = 100;
    expect(lintSpec(badOverall).errors.some((e) => e.code === 'SS_DIM_SPAN_MISMATCH')).toBe(true);

    const overflowSeg = sampleSpec();
    overflowSeg.dimensions = [
      { id: 'D1', axis: 'x', view: 'front', nominal: 80, tol_plus: 0.1, tol_minus: 0.1, span: 'segment', reference: false, label_offset_mm: 12 },
      { id: 'D2', axis: 'x', view: 'front', nominal: 60, tol_plus: 0.1, tol_minus: 0.1, span: 'segment', reference: false, label_offset_mm: 12 },
    ];
    expect(lintSpec(overflowSeg).errors.some((e) => e.code === 'SS_DIM_SPAN_OVERFLOW')).toBe(true);

    // Non-projected view/axis pairs (front:z, top:y, side:x) fail lint with SS_DIM_INVALID
    const badViewAxis = sampleSpec();
    badViewAxis.dimensions.push({ id: 'D6', axis: 'z', view: 'front', nominal: 40, span: 'overall', reference: false, label_offset_mm: 12 });
    expect(lintSpec(badViewAxis).errors.some((e) => e.code === 'SS_DIM_INVALID')).toBe(true);
    const badTopY = sampleSpec();
    badTopY.dimensions.push({ id: 'D7', axis: 'y', view: 'top', nominal: 60, span: 'overall', reference: false, label_offset_mm: 12 });
    expect(lintSpec(badTopY).errors.some((e) => e.code === 'SS_DIM_INVALID')).toBe(true);

    // 3. Supplied dimensions[] rendered with tolerances, (REF) parentheses, and reactive label_offset_mm
    expect(svg).toContain('data-dim-id="D1"');
    expect(svg).toContain('data-dim-id="D2"');
    expect(svg).toContain('data-dim-id="D3"');
    expect(svg).toContain('data-dim-id="D4"');
    expect(svg).toContain('data-dim-id="D5"');
    expect(svg).toContain('42 +0.1/-0.1 mm');
    expect(svg).toContain('(78 mm)');
    expect(report.dimensions_rendered).toBe(5);

    const moved = sampleSpec();
    moved.dimensions.find((d) => d.id === 'D2').label_offset_mm = 28;
    const movedOut = path.join(root, 'out-moved');
    const movedRes = buildSpecSheet(moved, movedOut);
    expect(movedRes.ok).toBe(true);
    const movedSvg = fs.readFileSync(movedRes.artifacts.svg, 'utf8');
    const extractDimY = (doc) => {
      const m = /data-dim-id="D2"[^>]*>[\s\S]*?<text[^>]*y="([0-9.]+)"/.exec(doc);
      return m ? Number(m[1]) : NaN;
    };
    expect(extractDimY(movedSvg) - extractDimY(svg)).toBeCloseTo(8, 2);
  });
});
