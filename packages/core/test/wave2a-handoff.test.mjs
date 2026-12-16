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
  renderBlockGroups,
  openCatalog,
  resolveClaudeSkillActivation,
  resolveSkills,
  stripNegatedClauses,
} from '@gskills/core/resolver';
import { renderPinnedBlock, sessionStartPinnedBlock } from '../dist/resolver/pinned-block.js';
import { applyBookIndexSurfacing, readBookSurfacingGate } from '../dist/resolver/book-index.js';
import { createInprocResolverWorker } from '@gskills/core/inproc-worker';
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
  for (const p of ['Read ~/Downloads/example-report.pdf into my notes.', 'Read ~/Downloads/example-report.pdf.']) {
    const pdfHome = await resolveSkills({ message: p, harness: 'codex' }, { runtime: host, catalogs: ['standalone'], offline: true });
    assert.equal(pdfHome.output.suggestions[0]?.id, 'pdf-ingest', `expected pdf-ingest for "${p}"`);
    assert.equal(pdfHome.output.block_reason, null);
  }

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
  assert.equal(await qr1.commit(), true);

  const exc2 = await resolveSkills(
    { message: 'use excalidraw', session_id: 'w2a-s1', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.deepEqual(exc2.output.suggestions.map(s => s.id), ['excalidraw']);
  assert.equal(exc2.output.suggestions[0]?.match_strength, 'named');
  assert.deepEqual(exc2.output.deduped, []);

  // Standalone "please use <name>." and punctuated contrasts with "use <name>" preserve explicit selector status
  for (const p of ['Please use excalidraw!', 'Use excalidraw, not mermaid.', 'Instead of mermaid, use excalidraw.']) {
    const excExplicit = await resolveSkills({ message: p, harness: 'codex' }, { runtime: host, catalogs: ['standalone'], offline: true });
    assert.equal(excExplicit.output.suggestions[0]?.id, 'excalidraw', `expected excalidraw #1 for "${p}"`);
    assert.equal(excExplicit.output.suggestions[0]?.match_strength, 'named', `expected named strength for "${p}"`);
    assert.ok(!excExplicit.output.suggestions.some(s => s.id === 'mermaid'), `mermaid must not appear for "${p}"`);
  }

  const notExplicitUse = await resolveSkills(
    { message: 'We use excalidraw as a benchmark metric in our paper', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.notEqual(notExplicitUse.output.suggestions[0]?.match_strength, 'named');

  // Non-explicit Turn 2 after committed QR Turn 1 still suggests excalidraw (proving Turn 1 did not poison state.last)
  const qrCommitted = await resolveSkills(
    { message: 'Make a QR code SVG at ./proof.svg for https://example.com', session_id: 'w2a-s2', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.equal(await qrCommitted.commit(), true);
  const excNonExplicit = await resolveSkills(
    { message: 'Draw a hand-drawn whiteboard diagram sketch in excalidraw format', session_id: 'w2a-s2', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.ok(excNonExplicit.output.suggestions.some(s => s.id === 'excalidraw'), 'committed Turn 1 must not suppress Turn 2 excalidraw');
  assert.ok(!excNonExplicit.output.deduped.includes('excalidraw'));

  // Goal splitting never resurfaces an explicitly prohibited skill
  for (const prohib of ["Don't use $qr-code to make a qr-code SVG.", "Don't use excalidraw to make an excalidraw diagram."]) {
    const r = await resolveSkills({ message: prohib, harness: 'codex' }, { runtime: host, catalogs: ['standalone'], offline: true });
    const banned = prohib.includes('qr-code') ? 'qr-code' : 'excalidraw';
    assert.ok(!r.output.suggestions.some(s => s.id === banned), `prohibited skill ${banned} must never resurface for "${prohib}"`);
  }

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

  writeSkill(skillsDir, 'standalone-ok', {
    description: 'Standalone helper with no shadowed prerequisites.',
    triggers: ['run standalone ok'],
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

  // Standalone pick in a composable catalog still emits compose.groups[0] as runnable
  const standaloneInComp = await resolveSkills({ message: 'run standalone ok', harness: 'codex' }, { runtime: baseHost, catalogs: ['codex-user'], offline: true });
  assert.equal(standaloneInComp.output.suggestions[0]?.id, 'standalone-ok');
  assert.deepEqual(standaloneInComp.output.compose?.groups[0], { primary: 'standalone-ok', status: 'runnable', required_children: [], optional_children: [] });

  const pinsShadowed = sessionStartPinnedBlock(
    baseHost.paths.stateRoot,
    'codex',
    [{ name: 'design-guide' }, { name: 'deck-builder' }, { name: 'standalone-ok' }],
    baseHost.paths.claudeUserSkillsDir,
    { catalog: 'codex-user', hostShadowed: shadowedHost.hostShadowedSkills },
  );
  assert.deepEqual(pinsShadowed.ids, ['standalone-ok'], 'shadowed skill and parent requiring shadowed stock dep are both withheld from SessionStart pins');

  // renderPinnedBlock redacts shadowed deps on non-owner turns while keeping unrelated plugin namespaces intact
  const convPins = renderPinnedBlock(
    [{ name: 'deck-builder' }, { name: 'acme:deck' }, { name: 'standalone-ok' }],
    {
      harness: 'openclaw',
      known: new Set(['deck-builder', 'acme:deck', 'standalone-ok']),
      pinClass: 'conversation',
      hostShadowed: new Set(['design-guide']),
      composes: new Map([['deck-builder', ['design-guide']], ['acme:deck', ['design-guide']]]),
      requiredComposes: new Map([['deck-builder', ['design-guide']], ['acme:deck', ['design-guide']]]),
    },
  );
  assert.deepEqual(convPins.ids, ['acme:deck', 'standalone-ok']);
  assert.ok(convPins.block.includes('acme:deck'), 'unrelated plugin namespace pin stays runnable');
  assert.ok(!convPins.block.includes('deck-builder'), 'stock parent requiring shadowed dep is withheld from pinned block');

  // Optional shadowed dep is redacted from visible pin composes even when requiredComposes is omitted
  const optPins = renderPinnedBlock(
    [{ name: 'opt-pin' }],
    {
      harness: 'openclaw',
      known: new Set(['opt-pin', 'design-guide']),
      pinClass: 'conversation',
      hostShadowed: new Set(['design-guide']),
      composes: new Map([['opt-pin', ['design-guide']]]),
    },
  );
  assert.deepEqual(optPins.ids, ['opt-pin'], 'pin with only optional shadowed dep stays visible');
  assert.ok(!optPins.block.includes('design-guide'), 'optional shadowed dep is redacted from composes list');

  // Non-gsk plugin parent whose bare dep falls back to bare stock dep (when own-ns absent) IS withheld,
  // while own-ns target stays runnable, and depth-2 transitive required shadowed dep IS withheld
  const transPins = renderPinnedBlock(
    [{ name: 'top-parent' }, { name: 'acme:fallback-parent' }, { name: 'acme:own-ns-parent' }],
    {
      harness: 'openclaw',
      known: new Set(['top-parent', 'mid-helper', 'design-guide', 'acme:fallback-parent', 'acme:own-ns-parent', 'acme:design-guide']),
      pinClass: 'conversation',
      hostShadowed: new Set(['design-guide']),
      requiredComposes: new Map([
        ['top-parent', ['mid-helper']],
        ['mid-helper', ['design-guide']],
        ['acme:fallback-parent', ['design-guide']],
        ['acme:own-ns-parent', ['design-guide']],
      ]),
    },
  );
  assert.ok(!transPins.ids.includes('top-parent'), 'depth-2 transitive required shadowed dep withholds top-parent');
  assert.ok(transPins.ids.includes('acme:own-ns-parent'), 'non-gsk parent with own-ns target stays visible');
  const fallbackOnlyPins = renderPinnedBlock(
    [{ name: 'acme:fallback-parent' }],
    {
      harness: 'openclaw',
      known: new Set(['acme:fallback-parent', 'design-guide']),
      pinClass: 'conversation',
      hostShadowed: new Set(['design-guide']),
      requiredComposes: new Map([['acme:fallback-parent', ['design-guide']]]),
    },
  );
  assert.deepEqual(fallbackOnlyPins.ids, [], 'non-gsk parent falling back to shadowed bare stock dep is withheld');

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
  // GBrain-hosted install still emits gskills sync (never gbrain sync) when stockInstalled is false
  const gbrainFixSkipped = composeHostShadowedFix('skipped-stock-helper', { stockInstalled: false, cliPrefix: ['gbrain'] });
  assert.ok(gbrainFixSkipped.includes('gskills sync') && !gbrainFixSkipped.includes('gbrain sync'));
  const gbrainFixInstalled = composeHostShadowedFix('design-guide', { stockInstalled: true, catalog: 'codex-user', cliPrefix: ['gbrain'] });
  assert.ok(gbrainFixInstalled.includes('gbrain skills index build --catalog codex-user'));

  // 5. Cross-namespace plugin composition stays runnable when stock slug is shadowed (and missing bare ref stays compose_missing)
  const nsJson = join(dir, 'ns-skills.json');
  writeFileSync(nsJson, JSON.stringify([
    { id: 'acme:design-guide', name: 'design-guide', namespace: 'acme', description: 'Acme guide.', body: 'Acme rules', tok: 100 },
    { id: 'acme:deck', name: 'deck', namespace: 'acme', description: 'Build acme branded deck.', triggers: ['build acme branded deck'], body: 'Acme deck', tok: 100, composes: ['design-guide'] },
    { id: 'acme:missing-parent', name: 'missing-parent', namespace: 'acme', description: 'Acme missing dep test.', triggers: ['run acme missing dep'], body: 'Missing', tok: 100, composes: ['skipped-stock-helper'] },
  ]));
  await buildSkillIndex({ catalog: 'ns-cat', fromJson: nsJson }, { runtime: baseHost });
  const acmeOk = await resolveSkills({ message: 'build acme branded deck', harness: 'codex' }, { runtime: shadowedHost, catalogs: ['ns-cat'], offline: true });
  assert.equal(acmeOk.output.compose?.groups[0]?.status, 'runnable', 'acme:deck -> acme:design-guide must stay runnable when stock design-guide is shadowed');
  const acmeMiss = await resolveSkills({ message: 'run acme missing dep', harness: 'codex' }, { runtime: shadowedHost, catalogs: ['ns-cat'], offline: true });
  assert.equal(acmeMiss.output.compose?.groups[0]?.reason, 'compose_missing', 'missing bare ref from non-gsk namespace must stay compose_missing');

  // 6. resolveClaudeSkillActivation suppresses shadowed skill activation & emits compose_host_shadowed (redacted on audience: others)
  writeFileSync(baseHost.paths.configFile, JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['claude-code'] } } }));
  const actShadowed = await resolveClaudeSkillActivation(
    baseHost.paths.stateRoot,
    { id: 'design-guide', session_id: 'act-s1' },
    { configFile: baseHost.paths.configFile, catalogs: ['codex-user'], hostShadowed: shadowedHost.hostShadowedSkills, hostShadowedReasons: shadowedHost.hostShadowedReasons, rebuildCommandPrefix: ['gskills'] },
  );
  assert.equal(actShadowed.skipped, 'host_shadowed');
  assert.equal(actShadowed.block, '');
  const actShadowedOthers = await resolveClaudeSkillActivation(
    baseHost.paths.stateRoot,
    { id: 'design-guide', session_id: 'act-s1-others' },
    { configFile: baseHost.paths.configFile, catalogs: ['codex-user'], audience: 'others', hostShadowed: shadowedHost.hostShadowedSkills, hostShadowedReasons: shadowedHost.hostShadowedReasons, rebuildCommandPrefix: ['gskills'] },
  );
  assert.equal(actShadowedOthers.skipped, 'withheld', 'non-owner activation must not leak host_shadowed oracle');
  const actParentOthers = await resolveClaudeSkillActivation(
    baseHost.paths.stateRoot,
    { id: 'deck-builder', session_id: 'act-s2' },
    { configFile: baseHost.paths.configFile, catalogs: ['codex-user'], audience: 'others', hostShadowed: shadowedHost.hostShadowedSkills, hostShadowedReasons: shadowedHost.hostShadowedReasons, rebuildCommandPrefix: ['gskills'] },
  );
  assert.ok(actParentOthers.diagnostics.some(d => d.code === 'compose_host_shadowed' && d.child === undefined));
  assert.ok(!actParentOthers.block.includes('design-guide'));

  // 7. Inproc worker readSkill denies gsk:design-guide and recordActivation suppresses gsk:design-guide when design-guide is shadowed
  const gskJson = join(dir, 'gsk-worker.json');
  const dgPath = join(skillsDir, 'design-guide', 'SKILL.md');
  writeFileSync(gskJson, JSON.stringify([
    { id: 'gsk:design-guide', name: 'design-guide', namespace: 'gsk', description: 'Stock design guide.', path: dgPath, body: 'Rules', tok: 80 },
  ]));
  await buildSkillIndex({ catalog: 'gsk-worker', fromJson: gskJson }, { runtime: baseHost });
  const worker = createInprocResolverWorker({ harness: 'codex', catalogs: ['gsk-worker'], runtime: shadowedHost, deadlineMs: 2000 });
  t.after(() => worker.close());
  const rd = await worker.readSkill({ id: 'gsk:design-guide', allowedRoot: skillsDir, audience: 'owner' });
  assert.equal(rd.ok, false);
  assert.equal(rd.code, 'GSKILLS_READ_HIDDEN');
  const act = await worker.recordActivation({ filePath: dgPath, sessionId: 'w-s1' });
  assert.equal(act.activated, false);

  // 8. book-index surfacing merges runtime.hostShadowedSkills cleanly without stripping explicitly disabled_skills from hidden
  const bookDir = join(baseHost.paths.stateRoot, 'books', 'state', 'default-test');
  mkdirSync(bookDir, { recursive: true });
  writeFileSync(join(baseHost.paths.stateRoot, 'state.json'), JSON.stringify({ disabled_skills: ['design-guide'] }));
  const gate = readBookSurfacingGate(baseHost.paths.stateRoot, {}, 'codex', {}, null, {
    audience: 'owner',
    hostShadowedSkills: ['design-guide'],
  });
  assert.ok(gate.disabledSkills.includes('design-guide'), 'explicitly disabled skill stays in disabledSkills even when also hostShadowed');
  assert.ok(gate.hostShadowedSkills?.includes('design-guide'));
  // readBookSurfacingGate separates opts.exclude (preloaded pins) from disabledSkills & reports host_shadowed on book-to-skills
  const gateExcl = readBookSurfacingGate(baseHost.paths.stateRoot, {}, 'codex', {}, null, {
    audience: 'owner',
    exclude: ['standalone-ok'],
  });
  assert.ok(!gateExcl.disabledSkills.includes('standalone-ok'), 'opts.exclude must stay separate from disabledSkills');
  assert.ok(gateExcl.excludedSkills?.includes('standalone-ok'));
  const gateShadowedBookSkill = readBookSurfacingGate(baseHost.paths.stateRoot, {}, 'codex', {}, null, {
    audience: 'owner',
    hostShadowedSkills: ['book-to-skills'],
  });
  assert.equal(gateShadowedBookSkill.enabled, false);
  assert.equal(gateShadowedBookSkill.reason, 'host_shadowed');

  const booksStore = join(baseHost.paths.stateRoot, 'books', 'state', gate.defaultStoreId);
  mkdirSync(booksStore, { recursive: true });
  writeFileSync(join(booksStore, 'book-index.json'), JSON.stringify({
    store_id: gate.defaultStoreId,
    books: [{ shelf_slug: 'design-book', title: 'Typography Handbook', visibility: 'public', sensitivity: 'public', concepts: ['kerning', 'leading', 'typography'], skill_slug: 'design-guide' }],
  }));
  const bareGate = { ...gate, enabled: true, disabledSkills: [], hostShadowedSkills: [] };
  const emptyTurn = await resolveSkills({ message: 'unrelated xyzzy', harness: 'codex' }, { runtime: baseHost, catalogs: ['codex-user'], offline: true });
  // Positive control: unshadowed baseHost surfaces design-guide from book-index
  const bookResControl = applyBookIndexSurfacing(emptyTurn.output, emptyTurn.pending, {
    stateRoot: baseHost.paths.stateRoot,
    runtime: baseHost,
    prompt: 'kerning and leading typography handbook rules',
    harness: 'codex',
    catalogs: ['codex-user'],
    bookSurfacing: bareGate,
  });
  assert.ok(bookResControl.output.suggestions.some(s => s.id === 'design-guide'), 'positive control: unshadowed book-index surfaces design-guide');
  // Shadowed suppression: runtime.hostShadowedSkills suppresses design-guide even when not pre-baked in bookSurfacing
  const bookRes = applyBookIndexSurfacing(emptyTurn.output, emptyTurn.pending, {
    stateRoot: baseHost.paths.stateRoot,
    runtime: shadowedHost,
    prompt: 'kerning and leading typography handbook rules',
    harness: 'codex',
    catalogs: ['codex-user'],
    bookSurfacing: bareGate,
  });
  assert.ok(!bookRes.output.suggestions.some(s => s.id === 'design-guide'), 'applyBookIndexSurfacing suppresses runtime.hostShadowedSkills even when not pre-baked in bookSurfacing');
  // Explicit prohibition in prompt suppresses book-index surfacing too
  const bookProhib = applyBookIndexSurfacing(emptyTurn.output, emptyTurn.pending, {
    stateRoot: baseHost.paths.stateRoot,
    runtime: baseHost,
    prompt: 'Do not use design-guide; kerning and leading typography handbook rules',
    harness: 'codex',
    catalogs: ['codex-user'],
    bookSurfacing: bareGate,
  });
  assert.ok(!bookProhib.output.suggestions.some(s => s.id === 'design-guide'), 'applyBookIndexSurfacing respects explicit skill prohibitions');
  // Inproc worker skips book-index on audience: 'others' and unions req.hiddenIds + rt.hiddenSkills on activate
  const hiddenHost = { ...baseHost, hiddenSkills: ['gsk:design-guide'] };
  const workerHidden = createInprocResolverWorker({ harness: 'codex', catalogs: ['gsk-worker'], runtime: hiddenHost, deadlineMs: 2000 });
  t.after(() => workerHidden.close());
  const actUnion = await workerHidden.recordActivation({ filePath: dgPath, sessionId: 'w-s2', hiddenIds: ['unrelated-skill'] });
  assert.equal(actUnion.activated, false, 'worker activate must union req.hiddenIds with rt.hiddenSkills');
  const workerBooks = createInprocResolverWorker({ harness: 'codex', catalogs: ['codex-user'], runtime: baseHost, deadlineMs: 2000 });
  t.after(() => workerBooks.close());
  const othersBookRes = await workerBooks.resolve(
    { message: 'kerning and leading typography handbook rules', harness: 'codex' },
    { audience: 'others', bookSurfacing: bareGate },
  );
  assert.ok(!othersBookRes.output.suggestions.some(s => s.id === 'design-guide'), 'worker resolve must skip book-index surfacing when audience === others');
  const reqHiddenBookRes = await workerBooks.resolve(
    { message: 'kerning and leading typography handbook rules', harness: 'codex' },
    { audience: 'owner', hidden: ['design-guide'], bookSurfacing: bareGate },
  );
  assert.ok(!reqHiddenBookRes.output.suggestions.some(s => s.id === 'design-guide'), 'worker resolve must forward req.hidden to book-index surfacing');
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
  assert.equal(await t1.commit(), true);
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

  // renderBlockGroups Pass 1 drops trailing groups at full detail before Pass 2 compacts Group 1 summaries
  const mkGroup = (id, summary, deps = []) => ({
    primary: { id, name: id, summary, path: `/skills/${id}/SKILL.md`, isComposedParent: deps.length > 0 },
    requiredChildren: deps,
    optionalChildren: [],
    status: 'runnable',
  });
  const g1Summary = 'Full detailed primary workflow summary that should survive Pass 1 eviction intact and needs trimming when Pass 2 compacts a long summary down.';
  const g1 = mkGroup('primary-one', g1Summary, [
    { id: 'dep-alpha', name: 'dep-alpha', summary: 'Alpha rules with long explanatory description that compacts cleanly in Pass 2.', path: '/skills/dep-alpha/SKILL.md', composedBy: ['primary-one'], composeMode: 'required', sections: ['§1', '§2'], role: 'pinout check' },
    { id: 'dep-beta', name: 'dep-beta', summary: 'Beta rules with long explanatory description that compacts cleanly in Pass 2.', path: '/skills/dep-beta/SKILL.md', composedBy: ['primary-one'], composeMode: 'required', sections: ['§3'], role: 'clearance check' },
  ]);
  const g2 = mkGroup('trailing-two', 'Secondary trailing group that pushes total over cap '.repeat(5));
  const pass1 = renderBlockGroups([g1, g2], { harness: 'codex', cap: 260 });
  assert.deepEqual(pass1.evictedPrimaries, ['trailing-two']);
  assert.ok(pass1.block.includes(g1Summary), 'Pass 1 must keep Group 1 full summary when evicting trailing group fits');
  assert.ok(pass1.block.includes('sections: ["§1","§2"]') && pass1.block.includes('role: "pinout check"'));
  const pass2 = renderBlockGroups([g1], { harness: 'codex', cap: 200 });
  assert.equal(pass2.keptGroups, 1);
  assert.ok(pass2.tokens <= 200);
  assert.ok(!pass2.block.includes(g1Summary), 'Pass 2 compacts long summaries');
  assert.ok(pass2.block.includes('sections: ["§1","§2"]') && pass2.block.includes('role: "pinout check"'), 'Pass 2 preserves cues/roles while compacting summaries');
});

test('Pass-2 regressions: ReDoS/CPU <50ms bounds, prohibition semantics, namespace isolation, and compose exclusion', async (t) => {
  const dir = mkTmp(t, 'p2-reg');
  const host = runtime(dir);
  const skillsJson = join(dir, 'skills.json');
  writeFileSync(skillsJson, JSON.stringify([
    { id: 'qr-code', name: 'qr-code', description: 'Generate QR code SVG or PNG images.', triggers: ['make a qr code', 'generate qr code'], body: 'QR code generator', tok: 80 },
    { id: 'design-guide', name: 'design-guide', description: 'Stock typography and design guide.', triggers: ['typography rules', 'design guide'], body: 'Stock guide', tok: 80 },
    { id: 'acme:design-guide', name: 'design-guide', namespace: 'acme', description: 'Acme corporate design guide.', triggers: ['acme design guide'], body: 'Acme rules', tok: 80 },
    { id: 'deck-parent', name: 'deck-parent', description: 'Build slide deck presentations.', triggers: ['build slide deck'], body: 'Deck workflow', tok: 80, composes: ['design-guide'] },
  ]));
  await buildSkillIndex({ catalog: 'p2-cat', fromJson: skillsJson }, { runtime: host });

  const p2Handle = openCatalog(['p2-cat'], { runtime: host });
  t.after(() => p2Handle.close());
  // Warm up index handles once before tight <50ms hot-path latency assertions
  await p2Handle.resolve({ message: 'make a qr code', harness: 'codex' }, { offline: true });

  // 1. ReDoS #1: 8 KB trailing spaces in standalone "use ..." must stay <50ms without timeout
  const t1Start = performance.now();
  const rSpaces = await p2Handle.resolve(
    { message: 'use ' + ' '.repeat(8100) + ' qr code pdf chart diagram', harness: 'codex' },
    { offline: true, deadlineMs: 50 },
  );
  const t1Ms = performance.now() - t1Start;
  assert.equal(rSpaces.output.error, undefined, '8KB spaces must not time out');
  assert.ok(t1Ms < 50, `8KB spaces took ${t1Ms.toFixed(1)}ms (expected <50ms)`);

  // 2. ReDoS #2: 8 KB trailing dots in prohibited token must stay <50ms
  const t2Start = performance.now();
  const rDots = await p2Handle.resolve(
    { message: 'Do not use ' + '.'.repeat(8100) + 'a; make a qr code', harness: 'codex' },
    { offline: true, deadlineMs: 50 },
  );
  const t2Ms = performance.now() - t2Start;
  assert.equal(rDots.output.error, undefined, '8KB dots in prohibition must not time out');
  assert.ok(t2Ms < 50, `8KB prohibition dots took ${t2Ms.toFixed(1)}ms (expected <50ms)`);

  // 3. ReDoS #3: 8 KB dots inside ~/ path token must stay <50ms
  const t3Start = performance.now();
  const rPathDots = await p2Handle.resolve(
    { message: '~/a/' + '.'.repeat(8100) + 'x make a qr code', harness: 'codex' },
    { offline: true, deadlineMs: 50 },
  );
  const t3Ms = performance.now() - t3Start;
  assert.equal(rPathDots.output.error, undefined, '8KB path dots must not time out');
  assert.ok(t3Ms < 50, `8KB path dots took ${t3Ms.toFixed(1)}ms (expected <50ms)`);

  // 4. CPU amp #4 + p3 #1: 64 shared-name-prefix prohibitions on a 2000-skill catalog must stay <50ms without timeout
  const bigJson = join(dir, 'big-skills.json');
  const bigSkills = [];
  for (let i = 0; i < 2000; i++) {
    bigSkills.push({
      id: `skill-${i}`,
      name: `skill-${i}`,
      description: 'Common shared token alpha beta gamma workflow helper.',
      body: 'Shared common text alpha beta gamma delta.',
      tok: 60,
    });
  }
  writeFileSync(bigJson, JSON.stringify(bigSkills));
  await buildSkillIndex({ catalog: 'big-cat', fromJson: bigJson }, { runtime: host });
  const bigHandle = openCatalog(['big-cat'], { runtime: host });
  t.after(() => bigHandle.close());
  await bigHandle.resolve({ message: 'use skill-5', harness: 'codex' }, { offline: true });
  const sharedPrefixProhib = Array.from({ length: 64 }, (_, i) => `Do not use skill-x${i}`).join('; ') + '; use skill-5';
  const t4Start = performance.now();
  const rSharedPrefix = await bigHandle.resolve(
    { message: sharedPrefixProhib, harness: 'codex' },
    { offline: true, deadlineMs: 50 },
  );
  const t4Ms = performance.now() - t4Start;
  assert.equal(rSharedPrefix.output.error, undefined, '64 shared-prefix prohibitions must not time out');
  assert.equal(rSharedPrefix.output.suggestions[0]?.id, 'skill-5');
  assert.ok(t4Ms < 50, `64 shared-prefix prohibitions on 2k catalog took ${t4Ms.toFixed(1)}ms (expected <50ms)`);

  // 5. Preservation & file-mutation clauses must NOT ban the skill itself
  const rLeave = await resolveSkills(
    { message: 'Leave the existing qr-code untouched; generate a new QR code', harness: 'codex' },
    { runtime: host, catalogs: ['p2-cat'], offline: true },
  );
  assert.equal(rLeave.output.suggestions[0]?.id, 'qr-code', 'leave ... untouched must not ban qr-code skill');
  const rEdit = await resolveSkills(
    { message: 'Do not edit qr-code; generate a new QR code', harness: 'codex' },
    { runtime: host, catalogs: ['p2-cat'], offline: true },
  );
  assert.equal(rEdit.output.suggestions[0]?.id, 'qr-code', 'file-mutation negation (edit) must not ban qr-code skill');

  // 6a. Bare prohibition must NOT ban namespaced plugin sibling ("Instead of design-guide, use acme:design-guide")
  const rNsContrast = await resolveSkills(
    { message: 'Instead of design-guide, use acme:design-guide', harness: 'codex' },
    { runtime: host, catalogs: ['p2-cat'], offline: true },
  );
  assert.equal(rNsContrast.output.suggestions[0]?.id, 'acme:design-guide');
  assert.ok(!rNsContrast.output.suggestions.some(s => s.id === 'design-guide'));

  // 6b. gsk:-prefixed prohibition must ban bare stock slug even when positive half mentions hyphenated noun
  const rGskProhib = await resolveSkills(
    { message: "Don't use $gsk:qr-code to make a qr-code SVG.", harness: 'codex' },
    { runtime: host, catalogs: ['p2-cat'], offline: true },
  );
  assert.ok(!rGskProhib.output.suggestions.some(s => s.id === 'qr-code'), 'gsk:qr-code prohibition must ban bare qr-code');

  // 7. Prohibited skill must NOT be resurrected as a composed child of deck-parent
  const rCompProhib = await resolveSkills(
    { message: 'Build slide deck, do not use design-guide', harness: 'codex' },
    { runtime: host, catalogs: ['p2-cat'], offline: true },
  );
  assert.ok(!rCompProhib.output.suggestions.some(s => s.id === 'design-guide'), 'prohibited child must not be expanded via compose');
  assert.equal(rCompProhib.output.compose?.groups[0]?.status, 'incomplete_required');

  // 8. book-index compose expansion must expand bare disabled_skills to gsk: forms AND keep preloaded pins runnable
  const gskBookJson = join(dir, 'gsk-book.json');
  writeFileSync(gskBookJson, JSON.stringify([
    { id: 'gsk:design-guide', name: 'design-guide', namespace: 'gsk', description: 'Stock guide.', body: 'Guide', tok: 80 },
    { id: 'gsk:deck-parent', name: 'deck-parent', namespace: 'gsk', description: 'Deck parent.', body: 'Deck', tok: 80, composes: ['gsk:design-guide'] },
    { id: 'gsk:preloaded-helper', name: 'preloaded-helper', namespace: 'gsk', description: 'Preloaded helper.', body: 'Helper', tok: 80 },
    { id: 'gsk:preloaded-parent', name: 'preloaded-parent', namespace: 'gsk', description: 'Preloaded parent.', body: 'Parent', tok: 80, composes: ['gsk:preloaded-helper'] },
  ]));
  await buildSkillIndex({ catalog: 'gsk-book', fromJson: gskBookJson }, { runtime: host });
  const bookStoreDir = join(host.paths.stateRoot, 'books', 'state', 'default');
  mkdirSync(bookStoreDir, { recursive: true });
  writeFileSync(join(bookStoreDir, 'book-index.json'), JSON.stringify({
    store_id: 'default',
    books: [
      { shelf_slug: 'deck-book', title: 'Executive Slides Manual', visibility: 'public', sensitivity: 'public', concepts: ['slidecraft', 'storyboarding'], skill_slug: 'deck-parent' },
      { shelf_slug: 'preload-book', title: 'Preload Compendium', visibility: 'public', sensitivity: 'public', concepts: ['preloadmagic', 'pincompat'], skill_slug: 'preloaded-parent' },
    ],
  }));
  const emptyGsk = await resolveSkills({ message: 'unrelated qqqq', harness: 'codex' }, { runtime: host, catalogs: ['gsk-book'], offline: true });
  const gateDis = { enabled: true, reason: null, activeStoreId: null, defaultStoreId: 'default', booksStateRoots: [host.paths.stateRoot], disabledSkills: ['design-guide'], audience: 'owner', initiativeLevel: 2 };
  const bookDisGsk = applyBookIndexSurfacing(emptyGsk.output, emptyGsk.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: 'slidecraft storyboarding executive slides manual',
    harness: 'codex',
    catalogs: ['gsk-book'],
    bookSurfacing: gateDis,
  });
  assert.ok(!bookDisGsk.output.suggestions.some(s => s.id === 'gsk:design-guide'), 'bare disabled_skills must block gsk: composed child in book-index');

  const gatePreload = readBookSurfacingGate(host.paths.stateRoot, {}, 'codex', {}, null, {
    audience: 'owner',
    exclude: ['gsk:preloaded-helper'],
  });
  const bookPreloadOk = applyBookIndexSurfacing(emptyGsk.output, emptyGsk.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: 'preloadmagic pincompat preload compendium',
    harness: 'codex',
    catalogs: ['gsk-book'],
    exclude: ['gsk:preloaded-helper'],
    preloaded: ['gsk:preloaded-helper'],
    bookSurfacing: { ...gatePreload, enabled: true, defaultStoreId: 'default', booksStateRoots: [host.paths.stateRoot] },
  });
  assert.equal(bookPreloadOk.output.compose?.groups[0]?.status, 'runnable', 'preloaded SessionStart pin in opts.exclude must not be treated as hidden in book-index compose');
});

test('p3 regressions: colon/at contrasts, marketplace IDs, fallback, preloaded override, pin transitivity, worker/hook shadowing, and scoped book-index perf', async (t) => {
  const dir = mkTmp(t, 'p3-reg');
  const skillsDir = join(dir, 'skills');
  const gskLocalDir = join(skillsDir, 'gsk-local-dg');
  mkdirSync(gskLocalDir, { recursive: true });
  const gskLocalSkill = join(gskLocalDir, 'SKILL.md');
  writeFileSync(gskLocalSkill, '---\nname: design-guide\ndescription: Stock design guide.\n---\nRules.\n');
  const host = runtime(dir);

  const catJson = join(dir, 'p3-skills.json');
  writeFileSync(catJson, JSON.stringify([
    { id: 'qr-code', name: 'qr-code', description: 'Generate QR code SVG or PNG images.', triggers: ['make a qr code'], body: 'QR code', tok: 80 },
    { id: 'mermaid', name: 'mermaid', description: 'Render mermaid architecture diagrams.', triggers: ['mermaid diagram'], body: 'Mermaid', tok: 80 },
    { id: 'gsk:mermaid', name: 'mermaid', namespace: 'gsk', description: 'Stock mermaid diagrams.', triggers: ['mermaid diagram'], body: 'Stock mermaid', tok: 80 },
    { id: 'graphviz', name: 'graphviz', description: 'Render graphviz dot diagrams.', triggers: ['diagram with graphviz'], body: 'Graphviz', tok: 80 },
    { id: 'design-guide', name: 'design-guide', description: 'Stock typography design guide.', triggers: ['design guide typography'], body: 'Stock guide', tok: 80 },
    // Marketplace-disambiguated plugin ID (displayed as acme:design-guide)
    { id: 'acme@mkt:design-guide', name: 'design-guide', namespace: 'acme', description: 'Acme marketplace design guide.', triggers: ['design guide typography'], body: 'Acme rules', tok: 80 },
    // --from-json namespaced skill WITHOUT explicit namespace property
    { id: 'beta:design-guide', name: 'design-guide', description: 'Beta design guide without namespace field.', triggers: ['beta design guide'], body: 'Beta rules', tok: 80 },
    // Marketplace-disambiguated stock skill for worker readSkill & recordActivation shadowing tests
    { id: 'gsk@gsk-local:design-guide', name: 'design-guide', namespace: 'gsk', path: gskLocalSkill, description: 'Stock local plugin design guide.', body: 'Stock local', tok: 80 },
    { id: 'deck-parent', name: 'deck-parent', description: 'Build slide deck presentations.', triggers: ['build slide deck'], body: 'Deck', tok: 80, composes: ['design-guide'] },
  ]));
  await buildSkillIndex({ catalog: 'p3-cat', fromJson: catJson }, { runtime: host });

  // p3 #2 + Capy R3: marketplace-disambiguated plugin display ID acme:design-guide is prohibited cleanly
  const rMkt = await resolveSkills(
    { message: 'Do not use acme:design-guide to make a design-guide typography', harness: 'codex' },
    { runtime: host, catalogs: ['p3-cat'], offline: true },
  );
  assert.ok(!rMkt.output.suggestions.some(s => s.id === 'acme:design-guide' || s.id === 'acme@mkt:design-guide'));

  // p3 #3: previous_user_message fallback honors goal-split prohibitions
  const rPrev = await resolveSkills(
    { message: 'Please proceed with that request', previous_user_message: "Don't use $qr-code to make a qr-code SVG.", harness: 'codex' },
    { runtime: host, catalogs: ['p3-cat'], offline: true },
  );
  assert.ok(!rPrev.output.suggestions.some(s => s.id === 'qr-code'), 'previous_user_message fallback must not resurface prohibited qr-code');

  // p3 #4: explicit per-turn prohibition overrides preloaded SessionStart pin in compose
  const rPreloadOverride = await resolveSkills(
    { message: 'Build slide deck, do not use design-guide', harness: 'codex' },
    { runtime: host, catalogs: ['p3-cat'], offline: true, preloaded: ['design-guide'] },
  );
  assert.equal(rPreloadOverride.output.compose?.groups[0]?.status, 'incomplete_required');

  // p3 #6: namespaced contrast clauses ("rather than gsk:mermaid", ", not acme:design-guide") strip cleanly without :slug inversion
  const rColon1 = await resolveSkills(
    { message: 'Make a diagram with graphviz rather than gsk:mermaid', harness: 'codex' },
    { runtime: host, catalogs: ['p3-cat'], offline: true },
  );
  assert.equal(rColon1.output.suggestions[0]?.id, 'graphviz');
  assert.ok(!rColon1.output.suggestions.some(s => s.id === 'gsk:mermaid' || s.id === 'mermaid'));
  const rColon2 = await resolveSkills(
    { message: 'Build slide deck, not acme:design-guide', harness: 'codex' },
    { runtime: host, catalogs: ['p3-cat'], offline: true },
  );
  assert.ok(!rColon2.output.suggestions.some(s => s.id === 'acme:design-guide' || s.id === 'acme@mkt:design-guide'));
  assert.ok(!rColon2.output.suggestions.some(s => s.id === 'design-guide' && s.match_strength === 'named'), 'must not invert :design-guide into a named invocation');
  // Prose labels ("rather than mode: fast") remain intact
  assert.ok(stripNegatedClauses('Run in safe mode rather than mode: fast').includes('mode: fast'));

  // p3 #7: '@' explicit sigil prohibitions strip & ban cleanly
  const rAtMermaid = await resolveSkills(
    { message: 'Avoid @mermaid to make a mermaid diagram', harness: 'codex' },
    { runtime: host, catalogs: ['p3-cat'], offline: true },
  );
  assert.ok(!rAtMermaid.output.suggestions.some(s => s.id === 'mermaid' || s.id === 'gsk:mermaid'), 'Avoid @mermaid must ban mermaid/gsk:mermaid');
  for (const msg of [
    'Skip @design-guide to make a design-guide typography',
    'Do not @design-guide to make a design-guide typography',
  ]) {
    const rAt = await resolveSkills({ message: msg, harness: 'codex' }, { runtime: host, catalogs: ['p3-cat'], offline: true });
    assert.ok(!rAt.output.suggestions.some(s => s.id === 'design-guide' || s.id === 'gsk:design-guide'), `must ban stock design-guide on: ${msg}`);
  }
  const rAtAcme = await resolveSkills(
    { message: 'Skip @acme:design-guide to make a design-guide typography', harness: 'codex' },
    { runtime: host, catalogs: ['p3-cat'], offline: true },
  );
  assert.ok(!rAtAcme.output.suggestions.some(s => s.id === 'acme:design-guide' || s.id === 'acme@mkt:design-guide'), 'Skip @acme:design-guide must ban acme:design-guide');

  // p3 #8: 64 compound prose tokens do not starve PROHIB_TARGET_RE, and optional article "the" is handled
  const prosePad = Array.from({ length: 64 }, (_, i) => `non-standard-${i}`).join(' ');
  const rStarve = await resolveSkills(
    { message: `Do not use mermaid with ${prosePad} styling to make a mermaid diagram`, harness: 'codex' },
    { runtime: host, catalogs: ['p3-cat'], offline: true },
  );
  assert.ok(!rStarve.output.suggestions.some(s => s.id === 'mermaid' || s.id === 'gsk:mermaid'));
  const rArt = await resolveSkills(
    { message: 'Do not use the mermaid to make a mermaid diagram', harness: 'codex' },
    { runtime: host, catalogs: ['p3-cat'], offline: true },
  );
  assert.ok(!rArt.output.suggestions.some(s => s.id === 'mermaid' || s.id === 'gsk:mermaid'));

  // p3 #9: --from-json skill without explicit namespace derives namespace from id prefix
  const rJsonNs1 = await resolveSkills(
    { message: 'Make a beta design guide, do not use design-guide', harness: 'codex' },
    { runtime: host, catalogs: ['p3-cat'], offline: true },
  );
  assert.ok(rJsonNs1.output.suggestions.some(s => s.id === 'beta:design-guide'), 'bare design-guide ban must preserve beta:design-guide');
  const rJsonNs2 = await resolveSkills(
    { message: 'Do not use beta:design-guide; use design-guide for beta design guide', harness: 'codex' },
    { runtime: host, catalogs: ['p3-cat'], offline: true },
  );
  assert.ok(!rJsonNs2.output.suggestions.some(s => s.id === 'beta:design-guide'), 'positive bare design-guide must not cancel beta:design-guide prohibition');

  // p3 INFO #2: mid-sentence '/mermaid' path does not cancel prohibition, while leading '/mermaid' still invokes
  const rSlashPath = await resolveSkills(
    { message: 'Do not use mermaid to build a mermaid diagram under /mermaid', harness: 'codex' },
    { runtime: host, catalogs: ['p3-cat'], offline: true },
  );
  assert.ok(!rSlashPath.output.suggestions.some(s => s.id === 'mermaid' || s.id === 'gsk:mermaid'));
  const rLeadSlash = await resolveSkills(
    { message: '/mermaid build a diagram', harness: 'codex' },
    { runtime: host, catalogs: ['p3-cat'], offline: true },
  );
  assert.ok(rLeadSlash.output.suggestions.some(s => s.id === 'mermaid' || s.id === 'gsk:mermaid'));

  // p3 #5: renderPinnedBlock resolves gsk: portable transitive deps and stops at same-ns leaf siblings
  const pinPortable = renderPinnedBlock(
    [{ name: 'top-parent' }],
    {
      harness: 'codex',
      known: new Set(['top-parent', 'mid-helper', 'design-guide']),
      hostShadowed: new Set(['design-guide']),
      requiredComposes: new Map([['top-parent', ['gsk:mid-helper']], ['mid-helper', ['design-guide']]]),
    },
  );
  assert.deepEqual(pinPortable.ids, [], 'portable gsk:mid-helper on bare catalog must traverse mid-helper');
  const pinSameNsLeaf = renderPinnedBlock(
    [{ name: 'acme:top' }],
    {
      harness: 'codex',
      known: new Set(['acme:top', 'acme:mid', 'mid', 'design-guide']),
      hostShadowed: new Set(['design-guide']),
      requiredComposes: new Map([['acme:top', ['mid']], ['mid', ['design-guide']]]),
    },
  );
  assert.deepEqual(pinSameNsLeaf.ids, ['acme:top'], 'same-ns leaf acme:mid must not fall through to unrelated bare mid');

  // p3 #10: worker readSkill expands hiddenSkills bare/gsk: forms and both readSkill + recordActivation check canonicalPluginSkillId
  const hiddenBareHost = { ...host, hiddenSkills: ['design-guide'] };
  const wHidden = createInprocResolverWorker({ harness: 'codex', catalogs: ['p3-cat'], runtime: hiddenBareHost, deadlineMs: 2000 });
  t.after(() => wHidden.close());
  const rdGsk = await wHidden.readSkill({ id: 'gsk:design-guide', allowedRoot: skillsDir, audience: 'owner' });
  assert.equal(rdGsk.ok, false);
  assert.equal(rdGsk.code, 'GSKILLS_READ_HIDDEN');
  const shadowedLocalHost = { ...host, hostShadowedSkills: ['design-guide'] };
  const wShadow = createInprocResolverWorker({ harness: 'codex', catalogs: ['p3-cat'], runtime: shadowedLocalHost, deadlineMs: 2000 });
  t.after(() => wShadow.close());
  const rdMktStock = await wShadow.readSkill({ id: 'gsk@gsk-local:design-guide', allowedRoot: skillsDir, audience: 'owner' });
  assert.equal(rdMktStock.ok, false);
  assert.equal(rdMktStock.code, 'GSKILLS_READ_HIDDEN');
  const actMktStock = await wShadow.recordActivation({ filePath: gskLocalSkill, sessionId: 'p3-act-1' });
  assert.equal(actMktStock.activated, false);
});
