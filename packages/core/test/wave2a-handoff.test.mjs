import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BLOCK_TOKEN_CAP,
  OPENCLAW_SKILL_DIR_NOTE,
  PERMANENT_COMPOSE_DEFECTS,
  RESOLVER_FEATURES,
  SKILL_DIR_FOOTER_NOTE,
  SKILL_DIR_FOOTER_NOTE_NATIVE,
  buildSkillIndex,
  composeHostShadowedFix,
  resolveSkills,
  stripNegatedClauses,
} from '@gskills/core/resolver';
import { renderPinnedBlock, sessionStartPinnedBlock } from '../dist/resolver/pinned-block.js';
import { runSkillResolverLane } from '@gskills/core/hook-lane';
import { renderPinned, renderSessionStart } from '../../../hooks/render.mjs';
import { runtime } from './runtime.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const SKILLS_ROOT = join(REPO_ROOT, 'skills');

function mkTmp(t, label) {
  const dir = mkdtempSync(join(tmpdir(), `gskills-w2a-${label}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSkill(root, slug, opts = {}) {
  const dir = join(root, slug);
  mkdirSync(dir, { recursive: true });
  const lines = [
    '---',
    `name: ${opts.name ?? slug}`,
    `description: ${JSON.stringify(opts.description ?? `Helper skill ${slug}.`)}`,
  ];
  if (opts.triggers?.length) {
    lines.push('triggers:');
    for (const tr of opts.triggers) lines.push(`  - ${JSON.stringify(tr)}`);
  }
  if (opts.composes?.length) {
    lines.push('composes:');
    for (const c of opts.composes) {
      if (typeof c === 'string') {
        lines.push(`  - ${c}`);
      } else {
        lines.push(`  - skill: ${c.skill}`);
        if (c.mode) lines.push(`    mode: ${c.mode}`);
        if (c.role) lines.push(`    role: ${JSON.stringify(c.role)}`);
        if (c.sections?.length) {
          lines.push('    sections:');
          for (const s of c.sections) lines.push(`      - ${JSON.stringify(s)}`);
        }
      }
    }
  }
  if (opts.audience) lines.push(`audience: ${opts.audience}`);
  lines.push('---', '', `# ${slug}`, '', opts.body ?? `Instructions for ${slug}.`);
  writeFileSync(join(dir, 'SKILL.md'), lines.join('\n'));
  return join(dir, 'SKILL.md');
}

function linkDefaultStandaloneCatalog(t, { includeHardware = false } = {}) {
  const dir = mkTmp(t, includeHardware ? 'repo-hw' : 'repo-st');
  const sets = JSON.parse(readFileSync(join(REPO_ROOT, 'sets.json'), 'utf8'));
  const bm = JSON.parse(readFileSync(join(REPO_ROOT, 'brain-modes.json'), 'utf8'));
  const optInOnly = new Set();
  for (const [, setDef] of Object.entries(sets.sets)) {
    if (setDef.opt_in_only === true) {
      for (const sk of setDef.skills ?? []) optInOnly.add(sk);
    }
  }
  const hwSet = new Set(sets.sets.hardware?.skills ?? []);
  const skillsDir = join(dir, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  for (const [slug, mode] of Object.entries(bm.skills)) {
    const brainMode = typeof mode === 'string' ? mode : mode?.brain_mode;
    if (brainMode === 'required') continue;
    if (!existsSync(join(SKILLS_ROOT, slug, 'SKILL.md'))) continue;
    if (!optInOnly.has(slug) || (includeHardware && hwSet.has(slug))) {
      symlinkSync(join(SKILLS_ROOT, slug), join(skillsDir, slug));
    }
  }
  return { dir, skillsDir };
}

test('A01 + A04 + A10: short requests, ~/ path demotion, weak-guess suppression, 2-turn handoff, KiCad cues, and explicit contrasts', async (t) => {
  const { dir: stRoot, skillsDir: stSkills } = linkDefaultStandaloneCatalog(t, { includeHardware: false });
  const { dir: hwRoot, skillsDir: hwSkills } = linkDefaultStandaloneCatalog(t, { includeHardware: true });
  const host = runtime(stRoot);
  await buildSkillIndex({ catalog: 'standalone', dirs: [stSkills], harness: 'codex' }, { runtime: host });
  await buildSkillIndex({ catalog: 'with-hw', dirs: [hwSkills], harness: 'codex' }, { runtime: host });

  // A01: short strong-field requests & home-path artifact prompts route #1
  for (const prompt of ['Make a spreadsheet', 'turn this into a spreadsheet', 'Build an Excel workbook']) {
    const r = await resolveSkills({ message: prompt, harness: 'codex' }, { runtime: host, catalogs: ['standalone'], offline: true });
    assert.equal(r.output.suggestions[0]?.id, 'spreadsheet-author', `expected spreadsheet-author #1 for "${prompt}"`);
    assert.equal(r.output.suggestions.length, 1, `expected 0 weak guesses for "${prompt}"`);
    assert.equal(r.output.block_reason, null);
  }
  const pdfHome = await resolveSkills(
    { message: 'Read ~/Downloads/example-report.pdf into my notes.', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.equal(pdfHome.output.suggestions[0]?.id, 'pdf-ingest');
  assert.equal(pdfHome.output.block_reason, null);

  // Negatives, homonyms, and short coding chatter stay quiet
  for (const neg of [
    'Thanks!',
    'Explain why this function returns null.',
    'Can you explain what a postal zip code prefix means in California?',
    'fix this bug',
    'run git status',
    'add a test',
  ]) {
    const r = await resolveSkills({ message: neg, harness: 'codex' }, { runtime: host, catalogs: ['standalone'], offline: true });
    assert.equal(r.output.suggestions.length, 0, `expected quiet for "${neg}", got ${r.output.suggestions.map(s => s.id)}`);
  }

  // A04: Turn-1 QR drops weak guesses before render & state.last; Turn-2 works both via "use excalidraw" AND non-explicit follow-up
  const qr1 = await resolveSkills(
    { message: 'Make a QR code SVG at ./proof.svg for https://example.com', session_id: 'w2a-s1', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.deepEqual(qr1.output.suggestions.map(s => s.id), ['qr-code']);
  assert.ok(!qr1.pending?.delta.suggested.includes('excalidraw'), 'excalidraw must not pollute state.last on QR turn');
  assert.ok(qr1.output.block_tokens < 140, `expected compact QR block, got ${qr1.output.block_tokens} tok`);

  const exc2 = await resolveSkills(
    { message: 'use excalidraw', session_id: 'w2a-s1', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.deepEqual(exc2.output.suggestions.map(s => s.id), ['excalidraw']);
  assert.equal(exc2.output.suggestions[0]?.match_strength, 'named');
  assert.deepEqual(exc2.output.deduped, []);

  // Standalone "please use <name>." explicit guard matches, while prose "we use <name> as ..." does not force explicit bypass
  const excPolite = await resolveSkills(
    { message: 'Please use excalidraw!', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.equal(excPolite.output.suggestions[0]?.id, 'excalidraw');
  assert.equal(excPolite.output.suggestions[0]?.match_strength, 'named');

  const notExplicitUse = await resolveSkills(
    { message: 'We use excalidraw as a benchmark metric in our paper', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.notEqual(notExplicitUse.output.suggestions[0]?.match_strength, 'named');

  // Non-explicit Turn 2 after QR still routes excalidraw cleanly (proving Turn 1 did not poison state.last)
  await resolveSkills(
    { message: 'Make a QR code SVG at ./proof.svg for https://example.com', session_id: 'w2a-s2', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  const excNonExplicit = await resolveSkills(
    { message: 'Draw a quick architecture diagram on a whiteboard', session_id: 'w2a-s2', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.ok(!excNonExplicit.output.deduped.includes('excalidraw'));

  // Multi-intent preserves both strong skills
  const multi = await resolveSkills(
    { message: 'Make a QR code SVG at ./proof.svg for https://example.com and build an Excel spreadsheet', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  const multiIds = multi.output.suggestions.map(s => s.id);
  assert.ok(multiIds.includes('qr-code'), 'multi-intent keeps qr-code');
  assert.ok(multiIds.includes('spreadsheet-author'), 'multi-intent keeps spreadsheet-author');

  // top_gate: 0 override still returns un-gated top_k candidates
  const unGated = await resolveSkills(
    { message: 'Make a QR code SVG at ./proof.svg for https://example.com', top_gate: 0, harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.ok(unGated.output.suggestions.length > 1, 'top_gate: 0 preserves full top_k');

  // A04: KiCad PCB keeps all 3 required helpers with sections:, role:, and <this-skill-dir> footer inside 400 tokens
  const kicad = await resolveSkills(
    { message: 'Please design a PCB in KiCad with a USB-C connector.', harness: 'codex' },
    { runtime: host, catalogs: ['with-hw'], offline: true },
  );
  assert.equal(kicad.output.suggestions[0]?.id, 'kicad-atopile-pcb');
  assert.equal(kicad.output.suggestions.length, 4, 'KiCad parent + 3 required helpers without trailing weak groups');
  assert.ok(kicad.output.block_tokens <= BLOCK_TOKEN_CAP, `KiCad block must stay <= ${BLOCK_TOKEN_CAP}, got ${kicad.output.block_tokens}`);
  assert.ok(kicad.output.block.includes('sections: ['), 'KiCad block preserves sections cues');
  assert.ok(kicad.output.block.includes('role: '), 'KiCad block preserves role cues');
  assert.ok(kicad.output.block.includes(SKILL_DIR_FOOTER_NOTE), 'KiCad block includes <this-skill-dir> footer');

  // A10: explicit contrasts, method-vs-goal infinitive preservation, pure prohibitions, and additive "not only"
  for (const prompt of ['Make a PDF, not a slide deck.', 'Make a PDF instead of a slide deck.', 'Make a PDF (not a slide deck).']) {
    const r = await resolveSkills({ message: prompt, harness: 'codex' }, { runtime: host, catalogs: ['standalone'], offline: true });
    assert.equal(r.output.suggestions[0]?.id, 'render-pdf', `expected render-pdf #1 for "${prompt}"`);
    assert.ok(!r.output.suggestions.some(s => s.id === 'slide-deck'), `rejected slide-deck must not appear for "${prompt}"`);
  }
  const sheetContrast = await resolveSkills(
    { message: 'Build a spreadsheet rather than a slide deck.', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.equal(sheetContrast.output.suggestions[0]?.id, 'spreadsheet-author');
  assert.ok(!sheetContrast.output.suggestions.some(s => s.id === 'slide-deck'));

  const methodGoal = await resolveSkills(
    { message: "Don't use a browser to turn the markdown notes into a PDF.", harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.equal(methodGoal.output.suggestions[0]?.id, 'render-pdf');
  assert.ok(!methodGoal.output.suggestions.some(s => s.id === 'browser-use'));

  const pureProhib = await resolveSkills(
    { message: 'No need to generate a QR code.', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.equal(pureProhib.output.suggestions.length, 0);
  assert.equal(pureProhib.output.no_skill_reason, 'no_match');

  const notOnly = stripNegatedClauses('Make not only a PDF but also a slide deck.');
  assert.ok(notOnly.includes('PDF') && notOnly.includes('slide deck'), 'not only ... but also preserved');
  assert.ok(stripNegatedClauses('When would you call an item "waiting on client" instead of "in progress"?').includes('in progress'));
  assert.ok(stripNegatedClauses('Can you make this read like conclusions, not a diary of the investigation?').includes('diary'));
  assert.ok(existsSync(hwRoot));
});

test('A03: pointer footer states <this-skill-dir> = dirname(path) once across block, OpenClaw 148-tok cap, pinned-block, and hooks/render.mjs without cd', async (t) => {
  const dir = mkTmp(t, 'a03-footer');
  const skillsDir = join(dir, 'skills');
  writeSkill(skillsDir, 'alpha-tool', { description: 'Generate printable charts and tables.', triggers: ['generate alpha chart'] });
  writeSkill(skillsDir, 'beta-tool', { description: 'Generate printable alpha summary sheets.', triggers: ['generate alpha sheet'] });
  writeSkill(skillsDir, 'gamma-tool', { description: 'Generate printable alpha index cards.', triggers: ['generate alpha cards'] });

  const host = runtime(dir);
  await buildSkillIndex({ catalog: 'c1', dirs: [skillsDir], harness: 'codex' }, { runtime: host });

  for (const harness of ['codex', 'gemini', 'muse', 'pi', 'cursor']) {
    const r = await resolveSkills({ message: 'generate alpha chart', harness }, { runtime: host, catalogs: ['c1'], offline: true });
    assert.ok(r.output.block.includes(SKILL_DIR_FOOTER_NOTE), `${harness} block must include <this-skill-dir> footer`);
    assert.equal(r.output.block.split('<this-skill-dir>').length - 1, 1, `${harness} must state <this-skill-dir> exactly once`);
    assert.ok(!/\bcd\s+/.test(r.output.block), `${harness} footer must never emit cd`);
    assert.ok(r.output.block_tokens <= BLOCK_TOKEN_CAP);
  }

  // Claude native vs path-routed
  const claudeNative = await resolveSkills({ message: 'generate alpha chart', harness: 'claude-code' }, { runtime: host, catalogs: ['c1'], offline: true });
  assert.ok(claudeNative.output.block.includes(SKILL_DIR_FOOTER_NOTE_NATIVE));
  const claudePath = await resolveSkills({ message: 'generate alpha chart', harness: 'claude-code' }, { runtime: host, catalogs: ['c1'], offline: true, pathRouted: true });
  assert.ok(claudePath.output.block.includes(SKILL_DIR_FOOTER_NOTE));

  // OpenClaw stays inside 148-token target even with 3 skills
  const oc = await resolveSkills({ message: 'generate alpha chart sheet cards', harness: 'openclaw', top_gate: 0 }, { runtime: host, catalogs: ['c1'], offline: true });
  assert.ok(oc.output.block.includes(OPENCLAW_SKILL_DIR_NOTE));
  assert.ok(oc.output.block_tokens <= 148, `OpenClaw 3-skill block must stay <= 148 tokens, got ${oc.output.block_tokens}`);

  // Custom loadHint preserved verbatim
  const custom = await resolveSkills({ message: 'generate alpha chart', harness: 'codex' }, { runtime: host, catalogs: ['c1'], offline: true, loadHint: 'Custom loader hint.' });
  assert.ok(custom.output.block.includes('Custom loader hint.'));
  assert.ok(!custom.output.block.includes('<this-skill-dir>'));

  // pinned-block.ts & hooks/render.mjs
  const pPath = new Map([['alpha-tool', join(skillsDir, 'alpha-tool', 'SKILL.md')]]);
  const pinBlk = renderPinnedBlock([{ name: 'alpha-tool', line: 'when charting' }], { harness: 'codex', known: new Set(['alpha-tool']), paths: pPath });
  assert.ok(pinBlk.block.includes(SKILL_DIR_FOOTER_NOTE));

  const hookState = {
    level: 2,
    skills_dir: skillsDir,
    pins: { codex: [{ id: 'alpha-tool', name: 'alpha-tool', line: 'when charting' }] },
    session_start: { codex: [{ id: 'alpha-tool', name: 'alpha-tool', level: 2 }] },
  };
  const hPinned = renderPinned(hookState, 'codex', { rule: 'Ask first.' });
  const hStart = renderSessionStart(hookState, 'codex', { rule: 'Ask first.', levels: { '2': { name: 'Helper' } } });
  assert.ok(hPinned.includes(SKILL_DIR_FOOTER_NOTE));
  assert.ok(hStart.includes(SKILL_DIR_FOOTER_NOTE));
  assert.ok(!/\bcd\s+/.test(hPinned) && !/\bcd\s+/.test(hStart));
});

test('A07: hostShadowedSkills suppresses stock duplicates per host and emits incomplete_required + compose_host_shadowed with branching runnable fixes and non-owner redaction', async (t) => {
  assert.ok(PERMANENT_COMPOSE_DEFECTS.has('compose_host_shadowed'));
  assert.ok(RESOLVER_FEATURES.includes('host_shadowed'));

  const dir = mkTmp(t, 'a07-shadow');
  const skillsDir = join(dir, 'skills');
  writeSkill(skillsDir, 'deck-builder', {
    description: 'Build an executive presentation deck with visual design rules.',
    triggers: ['build executive deck'],
    composes: [
      { skill: 'design-guide', mode: 'required', role: 'layout typography rules' },
      { skill: 'optional-polish', mode: 'optional', role: 'extra polish' },
    ],
  });
  writeSkill(skillsDir, 'design-guide', {
    description: 'Visual typography and layout standards for slide decks.',
    triggers: ['apply design guide'],
  });
  writeSkill(skillsDir, 'optional-polish', {
    description: 'Optional color harmony polish.',
    triggers: ['color harmony polish'],
  });
  writeSkill(skillsDir, 'standalone-only-parent', {
    description: 'Assemble quarterly board memo from templates.',
    triggers: ['assemble quarterly board memo'],
    composes: [{ skill: 'skipped-stock-helper', mode: 'required', role: 'stock template helper' }],
  });

  const baseHost = runtime(dir);
  await buildSkillIndex({ catalog: 'codex-user', dirs: [skillsDir], harness: 'codex' }, { runtime: baseHost });

  // 1. Direct primary + pin suppression on shadowed host (while unshadowed host still sees stock)
  const shadowedHost = {
    ...baseHost,
    rebuildCommandPrefix: ['gskills'],
    hostShadowedSkills: ['design-guide', 'optional-polish', 'skipped-stock-helper'],
    hostShadowedReasons: {
      'design-guide': { stockInstalled: true, catalog: 'codex-user', harness: 'codex' },
      'skipped-stock-helper': { stockInstalled: false, catalog: 'codex-user', harness: 'codex' },
    },
  };
  const unshadowedRes = await resolveSkills({ message: 'apply design guide', harness: 'codex' }, { runtime: baseHost, catalogs: ['codex-user'], offline: true });
  assert.equal(unshadowedRes.output.suggestions[0]?.id, 'design-guide');

  const shadowedPrimary = await resolveSkills({ message: 'apply design guide', harness: 'codex' }, { runtime: shadowedHost, catalogs: ['codex-user'], offline: true });
  assert.ok(!shadowedPrimary.output.suggestions.some(s => s.id === 'design-guide'), 'stock duplicate suppressed on shadowed host');

  const pinsShadowed = sessionStartPinnedBlock(
    baseHost.paths.stateRoot,
    'codex',
    [{ name: 'design-guide' }, { name: 'deck-builder' }],
    baseHost.paths.claudeUserSkillsDir,
    { catalog: 'codex-user', hostShadowed: shadowedHost.hostShadowedSkills },
  );
  assert.deepEqual(pinsShadowed.ids, ['deck-builder'], 'hostShadowed stock skill suppressed from pins');

  // 2. Branch (i): stock installed in catalog but host-shadowed -> incomplete_required + compose_host_shadowed + index build fix
  const branch1 = await resolveSkills(
    { message: 'build executive deck', harness: 'codex' },
    { runtime: shadowedHost, catalogs: ['codex-user'], offline: true },
  );
  assert.equal(branch1.output.compose?.groups[0]?.status, 'incomplete_required');
  assert.equal(branch1.output.compose?.groups[0]?.reason, 'compose_host_shadowed');
  assert.ok(branch1.output.compose?.groups[0]?.fix?.includes('gskills skills index build --catalog codex-user'));
  assert.ok(branch1.output.block.includes('incomplete_required: "design-guide" reason: "compose_host_shadowed"'));
  assert.ok(!branch1.output.suggestions.some(s => s.id === 'design-guide'), 'personal copy must never satisfy stock prerequisite');

  // 3. Branch (ii): stock skipped at single-host install (absent from index) -> incomplete_required + compose_host_shadowed + gskills sync fix
  const branch2 = await resolveSkills(
    { message: 'assemble quarterly board memo', harness: 'codex' },
    { runtime: shadowedHost, catalogs: ['codex-user'], offline: true },
  );
  assert.equal(branch2.output.compose?.groups[0]?.status, 'incomplete_required');
  assert.equal(branch2.output.compose?.groups[0]?.reason, 'compose_host_shadowed');
  assert.ok(branch2.output.compose?.groups[0]?.fix?.includes('gskills sync'));
  assert.ok(!branch2.output.compose?.groups[0]?.fix?.includes('gskills add <set>'));

  // 4. Non-owner redaction (audience: 'others') hides personal skill ID & catalog name
  const nonOwner = await resolveSkills(
    { message: 'build executive deck', harness: 'openclaw' },
    { runtime: shadowedHost, catalogs: ['codex-user'], offline: true, audience: 'others' },
  );
  assert.equal(nonOwner.output.compose?.groups[0]?.status, 'incomplete_required');
  assert.equal(nonOwner.output.compose?.groups[0]?.reason, 'compose_host_shadowed');
  const shadowDiag = nonOwner.output.compose?.diagnostics.find(d => d.code === 'compose_host_shadowed');
  assert.equal(shadowDiag?.child, undefined, 'non-owner diagnostic must omit shadowed skill ID');
  assert.ok(!nonOwner.output.block.includes('design-guide'), 'non-owner block must not disclose shadowed skill ID');
  assert.ok(nonOwner.output.block.includes('unavailable_prerequisite'));
  assert.equal(composeHostShadowedFix(undefined), 'this prerequisite is shadowed by a local skill in the current host configuration');
});

test('ADJ-4: supportsProjectCatalogBuild gates hook-lane project catalog builds (0 dead spawns for standalone gskills)', async (t) => {
  const dir = mkTmp(t, 'adj4-proj');
  const userSkills = join(dir, 'user-skills');
  const projDir = join(dir, 'project');
  const projSkills = join(projDir, '.agents', 'skills');
  writeSkill(userSkills, 'qr-helper', { description: 'Generate QR codes.', triggers: ['make qr code'] });
  writeSkill(projSkills, 'local-proj-skill', { description: 'Project helper.', triggers: ['project helper'] });

  const baseHost = runtime(dir);
  writeFileSync(baseHost.paths.configFile, JSON.stringify({
    skills: { resolver: { enabled: true, harnesses: ['codex'], auto_rebuild: true } },
  }));
  await buildSkillIndex({ catalog: 'codex-user', dirs: [userSkills], harness: 'codex' }, { runtime: baseHost });

  const spawnedStandalone = [];
  const standaloneHost = { ...baseHost, hostId: 'gskills' };
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: standaloneHost,
    adapters: {
      spawn: {
        spawnDetached(argv) { spawnedStandalone.push(argv); return true; },
        spawnSync() { return { status: 0, stdout: '', stderr: '', timedOut: false }; },
      },
    },
    event: { sessionId: 'adj4-1', prompt: 'make qr code', cwd: projDir },
    cwd: projDir,
    write: async () => {},
    exit: () => {},
  });
  assert.equal(spawnedStandalone.length, 0, 'standalone gskills must emit 0 dead spawnDetached calls for unbuilt project dirs');

  const spawnedGbrain = [];
  const gbrainHost = { ...baseHost, hostId: 'gbrain' };
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: gbrainHost,
    adapters: {
      spawn: {
        spawnDetached(argv) { spawnedGbrain.push(argv); return true; },
        spawnSync() { return { status: 0, stdout: '', stderr: '', timedOut: false }; },
      },
    },
    event: { sessionId: 'adj4-2', prompt: 'make qr code', cwd: projDir },
    cwd: projDir,
    write: async () => {},
    exit: () => {},
  });
  assert.equal(spawnedGbrain.length, 1, 'gbrain host keeps default supportsProjectCatalogBuild=true');
  assert.ok(spawnedGbrain[0].includes('--scope') && spawnedGbrain[0].includes('project'));

  const spawnedExplicitOff = [];
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: { ...gbrainHost, supportsProjectCatalogBuild: false },
    adapters: {
      spawn: {
        spawnDetached(argv) { spawnedExplicitOff.push(argv); return true; },
        spawnSync() { return { status: 0, stdout: '', stderr: '', timedOut: false }; },
      },
    },
    event: { sessionId: 'adj4-3', prompt: 'make qr code', cwd: projDir },
    cwd: projDir,
    write: async () => {},
    exit: () => {},
  });
  assert.equal(spawnedExplicitOff.length, 0, 'explicit supportsProjectCatalogBuild: false suppresses project build');
});

test('A11: deterministic core handoff stages and planted-mutation selftest fail distinct stages', async (t) => {
  const { dir, skillsDir } = linkDefaultStandaloneCatalog(t, { includeHardware: false });
  const host = runtime(dir);
  await buildSkillIndex({ catalog: 'standalone', dirs: [skillsDir], harness: 'codex' }, { runtime: host });

  function evaluateHandoffStages(turn1, turn2) {
    const stages = {
      eligible_and_ranked: turn1.output.suggestions[0]?.id === 'qr-code',
      printed_clean_no_weak_guesses: turn1.output.suggestions.length === 1 && turn1.output.block.includes('- id: "qr-code"'),
      footer_dirname_maps_real_skill: (() => {
        if (!turn1.output.block.includes(SKILL_DIR_FOOTER_NOTE)) return false;
        const p = turn1.output.suggestions[0]?.path;
        return typeof p === 'string' && existsSync(p) && existsSync(join(dirname(p), 'scripts', 'qr.mjs'));
      })(),
      turn2_unpolluted: turn2.output.suggestions[0]?.id === 'excalidraw' && !turn2.output.deduped.includes('excalidraw'),
    };
    return stages;
  }

  const t1 = await resolveSkills(
    { message: 'Make a QR code SVG at ./proof.svg for https://example.com', session_id: 'a11-h', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  const t2 = await resolveSkills(
    { message: 'use excalidraw', session_id: 'a11-h', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );

  // Healthy baseline passes all 4 core handoff stages
  const ok = evaluateHandoffStages(t1, t2);
  assert.deepEqual(ok, {
    eligible_and_ranked: true,
    printed_clean_no_weak_guesses: true,
    footer_dirname_maps_real_skill: true,
    turn2_unpolluted: true,
  });

  // Planted-mutation selftest: each single defect fails its own distinct stage
  const mutDroppedWinner = { ...t1, output: { ...t1.output, suggestions: [] } };
  assert.equal(evaluateHandoffStages(mutDroppedWinner, t2).eligible_and_ranked, false);

  const mutWeakGuess = { ...t1, output: { ...t1.output, suggestions: [...t1.output.suggestions, { ...t1.output.suggestions[0], id: 'excalidraw' }] } };
  assert.equal(evaluateHandoffStages(mutWeakGuess, t2).eligible_and_ranked, true);
  assert.equal(evaluateHandoffStages(mutWeakGuess, t2).printed_clean_no_weak_guesses, false);

  const mutBrokenFooter = { ...t1, output: { ...t1.output, block: t1.output.block.replace(SKILL_DIR_FOOTER_NOTE, '') } };
  assert.equal(evaluateHandoffStages(mutBrokenFooter, t2).printed_clean_no_weak_guesses, true);
  assert.equal(evaluateHandoffStages(mutBrokenFooter, t2).footer_dirname_maps_real_skill, false);

  const mutPoisonedTurn2 = { ...t2, output: { ...t2.output, deduped: ['excalidraw'] } };
  assert.equal(evaluateHandoffStages(t1, mutPoisonedTurn2).footer_dirname_maps_real_skill, true);
  assert.equal(evaluateHandoffStages(t1, mutPoisonedTurn2).turn2_unpolluted, false);
});
