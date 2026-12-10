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

  test('Pass-2 review regressions: precision preservation, ISO/ANSI projection symbol orientation, escaped sheet counts, multi-page PDF without drops, Unicode PDF transliteration, side-view feature datum, feature bounds/boss/null safety, normalized closed chains, NOT TO SCALE preview, init --force guard, and symlink CLI entry', () => {
    const root = testDir('spec-sheet-pass2-regressions');

    // 1. Sub-0.01 tolerances and 3-decimal nominals are never rounded away
    const precSpec = sampleSpec();
    precSpec.fcf[0].tolerance = 0.004;
    precSpec.features[0].diameter = 24.125;
    precSpec.features[0].tol_plus = 0.005;
    precSpec.features[0].tol_minus = 0.002;
    const precOut = buildSpecSheet(precSpec, path.join(root, 'prec'));
    expect(precOut.ok).toBe(true);
    const precSvg = fs.readFileSync(precOut.artifacts.svg, 'utf8');
    const precPdf = fs.readFileSync(precOut.artifacts.pdf, 'utf8');
    expect(precSvg).toContain('>0.004<');
    expect(precSvg).toContain('DIA 24.125');
    expect(precSvg).toContain('+0.005/-0.002');
    expect(precPdf).toContain('0.004');
    expect(precPdf).toContain('DIA 24.125');

    // 2. ISO 128 / ASME Y14.3 projection symbol matching open-drafting-standard §2:
    // THIRD-ANGLE: truncated cone on LEFT (big end left, small end right facing circles), concentric circles on RIGHT.
    // FIRST-ANGLE: concentric circles on LEFT, truncated cone on RIGHT (big end left facing circles, small end right).
    const thirdSym = /<g id="projection-symbol" data-projection="THIRD-ANGLE-ANSI">([\s\S]*?)<\/g>/.exec(precSvg)?.[1] ?? '';
    const thirdCircX = Number(/<circle[^>]*cx="([0-9.]+)"/.exec(thirdSym)?.[1]);
    const thirdPts = /<polygon[^>]*points="([^"]+)"/.exec(thirdSym)?.[1].trim().split(/\s+/).map((pt) => pt.split(',').map(Number));
    expect(thirdPts[1][0]).toBeLessThan(thirdCircX);
    expect(Math.abs(thirdPts[3][1] - thirdPts[0][1])).toBeGreaterThan(Math.abs(thirdPts[2][1] - thirdPts[1][1]));

    const firstSpec = sampleSpec();
    firstSpec.sheet.projection = 'FIRST-ANGLE-ISO';
    const firstSvg = renderSvg(firstSpec, computeLayout(firstSpec));
    const firstSym = /<g id="projection-symbol" data-projection="FIRST-ANGLE-ISO">([\s\S]*?)<\/g>/.exec(firstSvg)?.[1] ?? '';
    const firstCircX = Number(/<circle[^>]*cx="([0-9.]+)"/.exec(firstSym)?.[1]);
    const firstPts = /<polygon[^>]*points="([^"]+)"/.exec(firstSym)?.[1].trim().split(/\s+/).map((pt) => pt.split(',').map(Number));
    expect(firstCircX).toBeLessThan(firstPts[0][0]);
    expect(Math.abs(firstPts[3][1] - firstPts[0][1])).toBeGreaterThan(Math.abs(firstPts[2][1] - firstPts[1][1]));

    // 3. Escaped sheet_index/sheet_count under --force-draft + null-safe list entries without crash
    const xssSpec = sampleSpec();
    xssSpec.part.sheet_index = '<script>alert(1)</script>';
    xssSpec.part.sheet_count = '1" onload="x';
    xssSpec.features.push(null);
    xssSpec.dimensions.push(null);
    xssSpec.datums.push(null);
    xssSpec.fcf.push(null);
    const xssRes = buildSpecSheet(xssSpec, path.join(root, 'xss'), { forceDraft: true });
    expect(xssRes.ok).toBe(true);
    expect(xssRes.code).toBe('OK_DRAFT');
    const xssSvg = fs.readFileSync(xssRes.artifacts.svg, 'utf8');
    expect(xssSvg).not.toContain('<script>');
    expect(xssSvg).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');

    // 4 & 5 & 9. Multi-page PDF with zero silent drops + SVG general notes + Unicode ASCII transliteration + honest NOT TO SCALE schematic header
    const denseSpec = sampleSpec();
    denseSpec.notes = [
      'NOTE-1: Break all sharp edges 0.25 ±0.05 mm.',
      'NOTE-2: Main bore Ø24 ±0.02 at 90° Ra 0.8µm ⌖0.05.',
      'NOTE-3: Anodize clear.',
      'NOTE-4: Deburr slots.',
      'NOTE-5: Inspect critical bores.',
      'NOTE-6: SIXTH-NOTE-MUST-SURVIVE-PAGINATION.',
      'NOTE-7: SEVENTH-NOTE-MUST-SURVIVE-PAGINATION.',
      'NOTE-8: EIGHTH-NOTE.',
      'NOTE-9: NINTH-NOTE.',
      'NOTE-10: TENTH-NOTE.',
      'NOTE-11: ELEVENTH-NOTE.',
      'NOTE-12: TWELFTH-NOTE-ON-PAGE-2.',
    ];
    for (let k = 0; k < 14; k++) {
      denseSpec.fcf.push({
        control: 'flatness',
        symbol: 'FLAT',
        tolerance: 0.015,
        diameter_zone: false,
        datums: [],
        applies_to: 'EXTRA-FCF-' + (k + 1),
      });
    }
    const denseOut = buildSpecSheet(denseSpec, path.join(root, 'dense'));
    expect(denseOut.ok).toBe(true);
    const densePdf = fs.readFileSync(denseOut.artifacts.pdf, 'utf8');
    const denseSvg = fs.readFileSync(denseOut.artifacts.svg, 'utf8');
    expect(densePdf).toContain('/Count 2');
    expect(densePdf).toContain('NOT TO SCALE');
    expect(densePdf).toContain('SIXTH-NOTE-MUST-SURVIVE-PAGINATION');
    expect(densePdf).toContain('SEVENTH-NOTE-MUST-SURVIVE-PAGINATION');
    expect(densePdf).toContain('EXTRA-FCF-14');
    expect(densePdf).toContain('TWELFTH-NOTE-ON-PAGE-2');
    expect(densePdf).toContain('DIA 24 +/-0.02 at 90 deg Ra 0.8um POS0.05');
    expect(denseSvg).toContain('id="general-notes"');
    expect(denseSvg).toContain('SEVENTH-NOTE-MUST-SURVIVE-PAGINATION');

    // 6. Side-view datum with feature_id binds to feature:F1 (never falls back to edge:left)
    const sideDatumSpec = sampleSpec();
    sideDatumSpec.datums[1] = { label: 'B', feature: 'Main bore axis', feature_id: 'F1', view: 'side' };
    const sideOut = buildSpecSheet(sideDatumSpec, path.join(root, 'side-datum'));
    expect(sideOut.ok).toBe(true);
    const sideReport = JSON.parse(fs.readFileSync(sideOut.artifacts.lint, 'utf8'));
    expect(sideReport.datums_rendered.find((d) => d.label === 'B')).toEqual({
      label: 'B',
      view: 'side',
      placement: 'feature:F1',
    });

    // 7. Feature validation catches invalid/mixed-case kind and out-of-bounds geometry, and renders boss cleanly
    const badFeat = sampleSpec();
    badFeat.features.push({ id: 'F9', kind: 'chamfer', x: 10, y: 10, diameter: 4 });
    badFeat.features.push({ id: 'F10', kind: 'bore', x: 500, y: 10, diameter: 6 });
    const badFeatLint = lintSpec(badFeat);
    expect(badFeatLint.errors.some((e) => e.code === 'SS_FEATURE_INVALID')).toBe(true);
    expect(badFeatLint.errors.some((e) => e.code === 'SS_FEATURE_BOUNDS')).toBe(true);
    const mixedCaseFeat = sampleSpec();
    mixedCaseFeat.features[0].kind = 'Bore';
    expect(lintSpec(mixedCaseFeat).errors.some((e) => e.code === 'SS_FEATURE_INVALID')).toBe(true);

    const bossSpec = sampleSpec();
    bossSpec.features.push({ id: 'F4', kind: 'boss', label: 'CENTER BOSS', x: 85, y: 30, diameter: 14 });
    const bossOut = buildSpecSheet(bossSpec, path.join(root, 'boss'));
    expect(bossOut.ok).toBe(true);
    expect(fs.readFileSync(bossOut.artifacts.svg, 'utf8')).toContain('BOSS DIA 14');

    // 8. Closed-chain detection normalizes view aliases ("right" vs "side") and axis casing ("Z" vs "z")
    const aliasChain = sampleSpec();
    aliasChain.dimensions = [
      { id: 'D1', axis: 'Z', view: 'side', nominal: 40, span: 'overall', reference: false, label_offset_mm: 12 },
      { id: 'D2', axis: 'z', view: 'right', nominal: 15, span: 'segment', reference: false, label_offset_mm: 12 },
      { id: 'D3', axis: 'z', view: 'SIDE', nominal: 25, span: 'segment', reference: false, label_offset_mm: 12 },
    ];
    expect(lintSpec(aliasChain).errors.some((e) => e.code === 'SS_CHAIN_OVERCONSTRAINED')).toBe(true);

    // 10. init refuses overwriting an existing spec unless --force is passed
    const initTarget = path.join(root, 'my-spec.json');
    expect(runCli(['init', initTarget, '--json']).status).toBe(0);
    fs.writeFileSync(initTarget, '{"sentinel":true}\n');
    const secondInit = runCli(['init', initTarget, '--json']);
    expect(secondInit.status).toBe(1);
    expect(JSON.parse(secondInit.stdout).code).toBe('SS_FILE_EXISTS');
    expect(JSON.parse(fs.readFileSync(initTarget, 'utf8')).sentinel).toBe(true);
    const forcedInit = runCli(['init', initTarget, '--force', '--json']);
    expect(forcedInit.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(initTarget, 'utf8')).schema_version).toBe(1);

    // 12. Invoking spec-sheet.mjs through a symlinked skill path runs the CLI instead of exiting silently
    const symCli = path.join(root, 'spec-sheet-link.mjs');
    fs.symlinkSync(SPEC_SCRIPT, symCli);
    const symRun = spawnSync(process.execPath, [symCli, '--help'], { encoding: 'utf8', cwd: REPO });
    expect(symRun.status).toBe(0);
    expect(symRun.stdout).toContain('Usage:');

    // 13. Round-2 regressions: tolerance validation & SVG/PDF parity, non-array fcf.datums, PDF feature coords & vector geometry, U+2212 + SS_UNSUPPORTED_TEXT, sourcePath collision, and 0o600 mode preservation
    const badTol = sampleSpec();
    badTol.dimensions[0].tol_plus = -0.1;
    badTol.dimensions[1].tol_plus = undefined;
    badTol.features[1].tol_plus = -0.05;
    const badTolLint = lintSpec(badTol);
    expect(badTolLint.errors.filter((e) => e.code === 'SS_DIM_INVALID').length).toBeGreaterThanOrEqual(2);
    expect(badTolLint.errors.some((e) => e.code === 'SS_FEATURE_INVALID')).toBe(true);

    const badFcfDatums = sampleSpec();
    badFcfDatums.fcf[0].datums = 'A';
    expect(lintSpec(badFcfDatums).errors.some((e) => e.code === 'SS_FCF_INVALID' && e.field.endsWith('.datums'))).toBe(true);

    // PDF feature schedule includes (x, y) coordinates and PDF schematic renders vector feature geometry (Bezier circles)
    expect(precPdf).toContain('@ \\(42, 30\\) mm');
    expect(precPdf).toContain(' c S');

    // U+2212 minus passes lint and transliterates cleanly; unmapped non-ASCII fails with SS_UNSUPPORTED_TEXT
    const minusSpec = sampleSpec();
    minusSpec.notes.push('Thermal range −20°C to +85°C.');
    const minusOut = buildSpecSheet(minusSpec, path.join(root, 'minus'));
    expect(minusOut.ok, JSON.stringify(minusOut.lint?.errors)).toBe(true);
    expect(fs.readFileSync(minusOut.artifacts.pdf, 'utf8')).toContain('-20 degC to +85 degC.');

    const unsupportedSpec = sampleSpec();
    unsupportedSpec.notes.push('Inspect housing 検査完了.');
    const unsupLint = lintSpec(unsupportedSpec);
    expect(unsupLint.ok).toBe(false);
    expect(unsupLint.errors.some((e) => e.code === 'SS_UNSUPPORTED_TEXT')).toBe(true);

    // Newline/tab control chars in title-block fields fail SS_UNSUPPORTED_TEXT instead of silently rendering '?' in PDF
    const ctrlSpec = sampleSpec();
    ctrlSpec.part.part_number = 'PN-1\nB';
    expect(lintSpec(ctrlSpec).errors.some((e) => e.code === 'SS_UNSUPPORTED_TEXT' && e.field === '$.part.part_number')).toBe(true);
    const ctrlDraft = buildSpecSheet(ctrlSpec, path.join(root, 'ctrl-draft'), { forceDraft: true });
    expect(ctrlDraft.ok).toBe(true);
    expect(fs.readFileSync(ctrlDraft.artifacts.pdf, 'utf8')).not.toContain('PN-1?B');

    // sourcePath collision guard refuses overwriting input file with generated artifact
    const collDir = path.join(root, 'collision');
    fs.mkdirSync(collDir, { recursive: true });
    const collSpecPath = path.join(collDir, 'pn-4020-a.lint.json');
    fs.writeFileSync(collSpecPath, JSON.stringify(sampleSpec(), null, 2));
    const collRun = runCli(['build', collSpecPath, '--out', collDir, '--json']);
    expect(collRun.status).toBe(1);
    expect(JSON.parse(collRun.stdout).code).toBe('SS_PATH_COLLISION');
    expect(JSON.parse(fs.readFileSync(collSpecPath, 'utf8')).part.part_number).toBe('PN-4020-A');

    // writeAtomicBundle preserves restrictive existing file mode (0o600) on rebuild
    const modeDir = path.join(root, 'mode-keep');
    const firstBuild = buildSpecSheet(sampleSpec(), modeDir);
    expect(firstBuild.ok).toBe(true);
    fs.chmodSync(firstBuild.artifacts.pdf, 0o600);
    const secondBuild = buildSpecSheet(sampleSpec(), modeDir);
    expect(secondBuild.ok).toBe(true);
    expect(fs.statSync(secondBuild.artifacts.pdf).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(modeDir, '.pn-4020-a.build.lock'))).toBe(false);

    // Exclusive per-slug publish lock prevents concurrent builders from publishing mixed revisions
    const lockFile = path.join(modeDir, '.pn-4020-a.build.lock');
    fs.writeFileSync(lockFile, '{"pid":999999}\n');
    const lockedBuild = buildSpecSheet(sampleSpec(), modeDir);
    expect(lockedBuild.ok).toBe(false);
    expect(lockedBuild.code).toBe('SS_IO_ERROR');
    expect(lockedBuild.error).toMatch(/lock/i);
    fs.unlinkSync(lockFile);
  });
  test('renderPdf draws stacked dimension callout lines and labels directly on Page 1 schematic for both ANSI and ISO projections', () => {
    const spec = sampleSpec();
    spec.envelope = { width: 140, height: 80, depth: 50 };
    spec.dimensions = [
      { id: 'D1', axis: 'x', view: 'front', nominal: 140, tol_plus: 0.2, tol_minus: 0.2, span: 'overall', reference: false, label_offset_mm: 12 },
      { id: 'D2', axis: 'x', view: 'front', nominal: 42, tol_plus: 0.1, tol_minus: 0.1, span: 'segment', reference: false, label_offset_mm: 20 },
      { id: 'D3', axis: 'x', view: 'front', nominal: 98, span: 'segment', reference: true, label_offset_mm: 28 },
      { id: 'D4', axis: 'y', view: 'front', nominal: 80, tol_plus: 0.15, tol_minus: 0.15, span: 'overall', reference: false, label_offset_mm: 12 },
    ];
    for (const projection of ['THIRD-ANGLE-ANSI', 'FIRST-ANGLE-ISO']) {
      const s = structuredClone(spec);
      s.sheet.projection = projection;
      const lint = lintSpec(s);
      expect(lint.ok, projection + ' ' + JSON.stringify(lint.errors)).toBe(true);
      const pdfText = renderPdf(s, lint.layout, lint).toString('utf8');
      // Dimension callout block sets lighter stroke gray (0.25 G 0.15 g) and draws labels inside left-side schematic box (x < 434)
      expect(pdfText).toContain('0.25 G 0.15 g');
      const dimMatches = [...pdfText.matchAll(/BT \/F1 [0-9.]+ Tf ([0-9.]+) ([0-9.]+) Td \(((?:\\.|[^)\\])+)\) Tj ET/g)]
        .map((m) => ({ x: Number(m[1]), y: Number(m[2]), text: m[3].replace(/\\([()\\])/g, '$1') }))
        .filter((t) => t.x < 434 && t.y >= 170 && t.y <= 500);
      const d1 = dimMatches.find((t) => t.text.includes('140 +0.2/-0.2'));
      const d2 = dimMatches.find((t) => t.text.includes('42 +0.1/-0.1'));
      const d3 = dimMatches.find((t) => t.text.includes('(98 mm)'));
      expect(d1, projection + ' D1 schematic label').toBeDefined();
      expect(d2, projection + ' D2 schematic label').toBeDefined();
      expect(d3, projection + ' D3 schematic label').toBeDefined();
      // Stacked X offsets (12, 20, 28 mm) must render at strictly descending PDF Y coordinates with >= 6 pt separation
      expect(d1.y - d2.y).toBeGreaterThanOrEqual(6);
      expect(d2.y - d3.y).toBeGreaterThanOrEqual(6);
      // Vertical Y dimension is drawn rotated 90 degrees inside the schematic box
      expect(pdfText).toMatch(/0 1 -1 0 [0-9.]+ [0-9.]+ Tm \(80 \+0\.15\/-0\.15 mm\) Tj ET/);
    }
  });
});
