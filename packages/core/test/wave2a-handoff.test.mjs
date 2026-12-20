import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BLOCK_TOKEN_CAP,
  OPENCLAW_SKILL_DIR_NOTE,
  SKILL_DIR_FOOTER_NOTE,
  SKILL_DIR_FOOTER_NOTE_NATIVE,
  buildSkillIndex,
  openCatalog,
  renderBlockGroups,
  resolveSkills,
} from '@gskills/core/resolver';
import { renderBlock } from '../dist/resolver/block.js';
import { renderPinnedBlock } from '../dist/resolver/pinned-block.js';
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

test('A01 + A04 + ADJ-1: short requests, ~/ path demotion, weak-guess suppression, 2-turn handoff, standalone use, and KiCad cues', async (t) => {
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

  // ADJ-1: standalone "please use <name>!" keeps explicit named strength, while mid-sentence prose does not
  const excPlease = await resolveSkills(
    { message: 'Please use excalidraw!', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.equal(excPlease.output.suggestions[0]?.id, 'excalidraw');
  assert.equal(excPlease.output.suggestions[0]?.match_strength, 'named');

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
    deadlineMs: 5_000,
    env: { ...process.env, GBRAIN_TEST_SKILL_LANE_START_MS: '5000' },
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
    deadlineMs: 5_000,
    env: { ...process.env, GBRAIN_TEST_SKILL_LANE_START_MS: '5000' },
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
    deadlineMs: 5_000,
    env: { ...process.env, GBRAIN_TEST_SKILL_LANE_START_MS: '5000' },
    write: async () => {},
    exit: () => {},
  });
  assert.equal(spawnedExplicitOff.length, 0, 'explicit supportsProjectCatalogBuild: false suppresses project build');
});

test('A11: standalone compose report, loader-less path handoff, and renderBlockGroups Pass 1 / Pass 2 budget preservation', async (t) => {
  const { dir, skillsDir } = linkDefaultStandaloneCatalog(t, { includeHardware: false });
  const host = runtime(dir);
  await buildSkillIndex({ catalog: 'standalone', dirs: [skillsDir], harness: 'codex' }, { runtime: host });

  // End-to-end two-turn handoff against real catalog: clean Turn 1, real script path under dirname(path), unpolluted Turn 2
  const t1 = await resolveSkills(
    { message: 'Make a QR code SVG at ./proof.svg for https://example.com', session_id: 'a11-h', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.deepEqual(t1.output.suggestions.map(s => s.id), ['qr-code']);
  assert.ok(t1.output.block.includes('- id: "qr-code"'));
  assert.ok(t1.output.block.includes(SKILL_DIR_FOOTER_NOTE));
  const qrPath = t1.output.suggestions[0]?.path;
  assert.ok(typeof qrPath === 'string' && existsSync(qrPath) && existsSync(join(dirname(qrPath), 'scripts', 'qr.mjs')));
  assert.equal(await t1.commit(), true);

  const t2 = await resolveSkills(
    { message: 'use excalidraw', session_id: 'a11-h', harness: 'codex' },
    { runtime: host, catalogs: ['standalone'], offline: true },
  );
  assert.equal(t2.output.suggestions[0]?.id, 'excalidraw');
  assert.deepEqual(t2.output.deduped, []);

  // Standalone pick in a composable catalog emits compose.groups[0] as runnable
  const compDir = mkTmp(t, 'a11-comp');
  const compSkills = join(compDir, 'skills');
  writeSkill(compSkills, 'deck-builder', {
    description: 'Build an executive presentation deck.',
    triggers: ['build executive deck'],
    composes: [{ skill: 'design-guide', mode: 'required', role: 'layout rules' }],
  });
  writeSkill(compSkills, 'design-guide', { description: 'Typography standards.', triggers: ['apply design guide'] });
  writeSkill(compSkills, 'standalone-ok', { description: 'Standalone helper.', triggers: ['run standalone ok'] });
  const compHost = runtime(compDir);
  await buildSkillIndex({ catalog: 'comp-cat', dirs: [compSkills], harness: 'codex' }, { runtime: compHost });
  const standaloneInComp = await resolveSkills(
    { message: 'run standalone ok', harness: 'codex' },
    { runtime: compHost, catalogs: ['comp-cat'], offline: true },
  );
  assert.equal(standaloneInComp.output.suggestions[0]?.id, 'standalone-ok');
  assert.deepEqual(standaloneInComp.output.compose?.groups[0], {
    primary: 'standalone-ok',
    status: 'runnable',
    required_children: [],
    optional_children: [],
  });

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

  // Standalone Group 1 (no required children) compacts summaries instead of evicting trailing primaries when another group composes
  const s1 = mkGroup('standalone-1', 'Standalone primary skill with a detailed description covering multiple workflows and checklists.');
  const s2 = mkGroup('standalone-2', 'Second standalone skill with a detailed description covering multiple workflows and checklists.');
  const s3 = mkGroup('standalone-3', 'Third standalone skill with a detailed description covering multiple workflows and checklists.');
  const s4 = mkGroup('composed-4', 'Fourth skill with a required helper and a detailed description covering multiple workflows.', [
    { id: 'dep-4', name: 'dep-4', summary: 'Helper for fourth skill with detailed description.', path: '/skills/dep-4/SKILL.md', composedBy: ['composed-4'], composeMode: 'required' },
  ]);
  const s5 = mkGroup('standalone-5', 'Fifth standalone skill that must not be evicted when compact16 fits all five groups.');
  const standaloneGroups = renderBlockGroups([s1, s2, s3, s4, s5], { harness: 'codex', cap: 360 });
  assert.equal(standaloneGroups.keptGroups, 5, 'standalone Group 1 compacts summaries to keep all 5 groups');
  assert.deepEqual(standaloneGroups.evictedPrimaries, []);
  assert.ok(standaloneGroups.tokens <= 360);

  // Path-routed renderBlock compacts summaries before dropping the 5th skill when <this-skill-dir> pushes near 400 tokens
  const fivePathed = Array.from({ length: 5 }, (_, i) => ({
    id: `pathed-skill-${i + 1}`,
    name: `pathed-skill-${i + 1}`,
    summary: 'Long verbose skill summary that pushes five path-routed codex entries just over the 400-token block cap once the footer is appended.',
    path: `/home/example/.codex/skills/workspace-catalog/pathed-skill-${i + 1}/SKILL.md`,
  }));
  const pathedFit = renderBlock(fivePathed, { harness: 'codex', cap: BLOCK_TOKEN_CAP });
  assert.equal(pathedFit.kept, 5, 'path-routed renderBlock compacts summaries before dropping 5th skill');
  assert.ok(pathedFit.tokens <= BLOCK_TOKEN_CAP);
  assert.ok(pathedFit.block.includes(SKILL_DIR_FOOTER_NOTE));
});

test('ReDoS bounds: 8 KB spaces in standalone use and 8 KB dots in ~/ path stay <50ms', async (t) => {
  const dir = mkTmp(t, 'redos-bounds');
  const host = runtime(dir);
  const skillsJson = join(dir, 'skills.json');
  writeFileSync(skillsJson, JSON.stringify([
    { id: 'qr-code', name: 'qr-code', description: 'Generate QR code SVG or PNG images.', triggers: ['make a qr code', 'generate qr code'], body: 'QR code generator', tok: 80 },
  ]));
  await buildSkillIndex({ catalog: 'r-cat', fromJson: skillsJson }, { runtime: host });

  const handle = openCatalog(['r-cat'], { runtime: host });
  t.after(() => handle.close());
  await handle.resolve({ message: 'make a qr code', harness: 'codex' }, { offline: true });

  const t1Start = performance.now();
  const rSpaces = await handle.resolve(
    { message: 'use ' + ' '.repeat(8100) + ' qr code pdf chart diagram', harness: 'codex' },
    { offline: true, deadlineMs: 50 },
  );
  const t1Ms = performance.now() - t1Start;
  assert.equal(rSpaces.output.error, undefined, '8KB spaces must not time out');
  // gstack-timing-ok: ReDoS linear-time guard on 8KB adversarial whitespace input
  assert.ok(t1Ms < 250, `8KB spaces took ${t1Ms.toFixed(1)}ms (expected <250ms)`);

  const t2Start = performance.now();
  const rPathDots = await handle.resolve(
    { message: '~/a/' + '.'.repeat(8100) + 'x make a qr code', harness: 'codex' },
    { offline: true, deadlineMs: 50 },
  );
  const t2Ms = performance.now() - t2Start;
  assert.equal(rPathDots.output.error, undefined, '8KB path dots must not time out');
  // gstack-timing-ok: ReDoS linear-time guard on 8KB adversarial dotted-path input
  assert.ok(t2Ms < 250, `8KB path dots took ${t2Ms.toFixed(1)}ms (expected <250ms)`);
});

test('Pass-1 review hardening: mixed modern+legacy catalogs never mark composes_missing as runnable and report evicted_primaries', async (t) => {
  const dir = mkTmp(t, 'mix');
  const host = runtime(dir);

  const modDir = join(dir, 'mod-skills');
  const modParent = join(modDir, 'mod-parent');
  const modDep = join(modDir, 'mod-dep');
  mkdirSync(modParent, { recursive: true });
  mkdirSync(modDep, { recursive: true });
  writeFileSync(join(modParent, 'SKILL.md'), '---\nname: mod-parent\ndescription: Modern composable parent for widget synthesis\ncomposes:\n  - mod-dep\n---\nBody.\n');
  writeFileSync(join(modDep, 'SKILL.md'), '---\nname: mod-dep\ndescription: Dependency helper for widget synthesis\n---\nBody.\n');
  await buildSkillIndex({ catalog: 'mod-cat', dirs: [modDir] }, { runtime: host });

  const legDir = join(dir, 'leg-skills');
  const legParent = join(legDir, 'leg-parent');
  mkdirSync(legParent, { recursive: true });
  writeFileSync(join(legParent, 'SKILL.md'), '---\nname: leg-parent\ndescription: Legacy parent skill for quantum flux calibration\n---\nBody.\n');
  await buildSkillIndex({ catalog: 'leg-cat', dirs: [legDir] }, { runtime: host });
  // Simulate an older index built before composes was added on disk
  writeFileSync(join(legParent, 'SKILL.md'), '---\nname: leg-parent\ndescription: Legacy parent skill for quantum flux calibration\ncomposes:\n  - mod-dep\n---\nBody.\n');

  const mixed = await resolveSkills(
    { message: 'run quantum flux calibration with leg-parent', harness: 'codex' },
    { runtime: host, catalogs: ['mod-cat', 'leg-cat'], offline: true },
  );
  assert.ok(mixed.output.compose, 'compose report should be emitted for legacy diagnostics');
  assert.ok(mixed.output.compose.diagnostics.some(d => d.code === 'composes_missing' && d.parent === 'leg-parent'), 'must emit composes_missing diagnostic');
  assert.equal(mixed.output.compose.groups.some(g => g.primary === 'leg-parent'), false, 'must NOT mark legacy composes_missing skill as runnable');

  // Verify evicted_primaries is populated when standalone renderBlock truncates under BLOCK_TOKEN_CAP
  const crowdedDir = join(dir, 'crowd-skills', 'very-long-workspace-nested-directory-segment-for-cap-test-alpha-beta-gamma-delta-epsilon-zeta-eta-theta');
  for (let i = 1; i <= 5; i++) {
    const s = join(crowdedDir, `c-skill-extremely-verbose-identifier-name-segment-${i}-for-cap-truncation-verification-padding-abcdef`);
    mkdirSync(s, { recursive: true });
    writeFileSync(join(s, 'SKILL.md'), `---\nname: c-skill-extremely-verbose-identifier-name-segment-${i}-for-cap-truncation-verification-padding-abcdef\ndescription: Standalone telemetry tool ${i} for zebra-ledger reconciliation\n---\nBody.\n`);
  }
  const compLeaf = join(crowdedDir, 'c-comp');
  mkdirSync(compLeaf, { recursive: true });
  writeFileSync(join(compLeaf, 'SKILL.md'), '---\nname: c-comp\ndescription: Unrelated composed anchor skill\ncomposes:\n  - c-skill-extremely-verbose-identifier-name-segment-1-for-cap-truncation-verification-padding-abcdef\n---\nBody.\n');
  await buildSkillIndex({ catalog: 'crowd-cat', dirs: [crowdedDir] }, { runtime: host });
  const trunc = await resolveSkills(
    { message: 'zebra-ledger reconciliation', harness: 'codex' },
    { runtime: host, catalogs: ['crowd-cat'], offline: true },
  );
  assert.ok(trunc.output.suggestions.length < 5, '5 ultra-long pathed skills should truncate under BLOCK_TOKEN_CAP');
  assert.ok(trunc.output.compose && trunc.output.compose.evicted_primaries.length === 5 - trunc.output.suggestions.length, 'truncated standalone primaries in a composable catalog must be listed in evicted_primaries');
});

test('Pass-1 review hardening: pathless OpenClaw footer and truncated pinned blocks use native dir note', (t) => {
  const ocNoPath = renderBlock([{ id: 'alpha', name: 'alpha', summary: 'Run alpha tasks', namesOnly: false }], { harness: 'openclaw', cap: BLOCK_TOKEN_CAP });
  assert.ok(ocNoPath.block.includes('<this-skill-dir> = loaded skill dir.'), 'pathless OpenClaw block must use native footer');
  assert.ok(!ocNoPath.block.includes('dirname(path)'), 'pathless OpenClaw block must not mention dirname(path)');

  const ocPinNoPath = renderPinnedBlock([{ name: 'alpha', line: 'Run alpha' }], { harness: 'openclaw', known: new Set(['alpha']) });
  assert.ok(ocPinNoPath.block.includes('<this-skill-dir> = loaded skill dir.'), 'pathless OpenClaw pinned block must use native footer');

  // Truncated trailing pathed pin: surviving pin has no path -> native footer
  const pinTrunc = renderPinnedBlock(
    [
      { name: 'native-pin', line: 'A '.repeat(45) + 'first native pin' },
      { name: 'ext-pin', line: 'B '.repeat(45) + 'second pathed pin' },
    ],
    { harness: 'claude-code', known: new Set(['native-pin', 'ext-pin']), paths: new Map([['ext-pin', '/ext/ext-pin/SKILL.md']]), cap: 95 },
  );
  assert.deepEqual(pinTrunc.ids, ['native-pin']);
  assert.ok(pinTrunc.block.includes('<this-skill-dir> = loaded skill dir.'), 'truncated core pinned block must compute hasPath over surviving pins');
  assert.ok(!pinTrunc.block.includes('dirname(path)'));

  const hookSkillsDir = mkTmp(t, 'hook-trunc');
  writeSkill(hookSkillsDir, 'native-pin', { description: 'first native pin' });
  writeSkill(hookSkillsDir, 'ext-pin', { description: 'second pathed pin' });
  const hookTrunc = renderPinned(
    {
      level: 2,
      skills_dir: hookSkillsDir,
      pins: {
        'claude-code': [
          { id: 'native-pin', name: 'native-pin', line: 'A '.repeat(120) + 'first native pin' },
          { id: 'ext-pin', name: 'ext-pin', line: 'B '.repeat(1100) + 'second pathed pin', path: '/ext/ext-pin/SKILL.md' },
        ],
      },
    },
    'claude-code',
    { rule: 'Ask before mutating.' },
  );
  assert.ok(hookTrunc.includes('native-pin') && !hookTrunc.includes('ext-pin'), 'second pin should be truncated by PIN_BLOCK_TOKEN_CAP');
  assert.ok(hookTrunc.includes('<this-skill-dir> = loaded skill dir.'), 'hooks/render.mjs must compute hasPath over kept pins only');
});
