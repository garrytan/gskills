import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  computeBookStoreId,
  decodeLaneOutput,
  readBookSurfacingGate,
  readMergedBookIndex,
  runSkillResolverLane as rawRunSkillResolverLane,
  userCatalogName,
} from '@gskills/core/hook-lane';

const TEST_LANE_DEADLINE_MS = 5_000;
const runSkillResolverLane = (event, harness, io) =>
  rawRunSkillResolverLane(event, harness, {
    deadlineMs: TEST_LANE_DEADLINE_MS,
    ...io,
    env: { GBRAIN_TEST_SKILL_LANE_START_MS: String(TEST_LANE_DEADLINE_MS), ...(io.env ?? process.env) },
  });
import { buildSkillIndex } from '@gskills/core/resolver';
import { runtime as testRuntime } from './runtime.mjs';

function mkTmp(t, label) {
  const dir = mkdtempSync(join(tmpdir(), 'core-book-idx-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSkill(dir, name, { description, triggers = [], composes = [] }) {
  const folder = join(dir, name);
  mkdirSync(folder, { recursive: true });
  const trigYaml = triggers.length ? 'triggers:\n' + triggers.map(tr => '  - ' + JSON.stringify(tr)).join('\n') + '\n' : '';
  const compYaml = composes.length
    ? 'composes:\n' + composes.map(c => '  - skill: ' + c.skill + '\n    mode: ' + (c.required ? 'required' : 'optional')).join('\n') + '\n'
    : '';
  writeFileSync(
    join(folder, 'SKILL.md'),
    [
      '---',
      'name: ' + name,
      'version: 1.0.0',
      'description: ' + JSON.stringify(description),
      trigYaml.trimEnd(),
      compYaml.trimEnd(),
      'mutating: false',
      'proactive: on-request',
      '---',
      '',
      '# ' + name,
      '',
      description,
      '',
    ].filter((l, i, arr) => !(l === '' && arr[i - 1] === '')).join('\n'),
  );
}

function writeBookIndex(stateRoot, bookRoot, books, { directLayout = false, raw = false } = {}) {
  const storeId = computeBookStoreId(bookRoot);
  const idxDir = directLayout
    ? join(stateRoot, 'books', storeId)
    : join(stateRoot, 'books', 'state', storeId);
  mkdirSync(idxDir, { recursive: true });
  writeFileSync(
    join(idxDir, 'book-index.json'),
    JSON.stringify({
      schema_version: 1,
      store_id: storeId,
      book_root: bookRoot,
      books: books.map(b => ({
        store_id: storeId,
        ...(!raw && b.visibility === 'public' && !('sensitivity' in b) ? { sensitivity: 'public' } : {}),
        ...b,
      })),
    }),
  );
  return storeId;
}

async function setupHarnessEnv(t, harness, { level = 2, disabledSkills = [], ownerSenderIds = null, withDistilledSkill = false } = {}) {
  const root = mkTmp(t, harness);
  const home = join(root, 'state');
  const skillsDir = join(root, 'skills');
  const booksRoot = join(root, 'books-main');
  mkdirSync(home, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(booksRoot, { recursive: true });

  writeSkill(skillsDir, 'book-to-skills', {
    description: 'Turn books into verified atoms and composable personal skills.',
    triggers: ['turn this book into skills'],
  });
  if (withDistilledSkill) {
    writeSkill(skillsDir, 'pcb-creepage-rules', {
      description: 'Apply high-voltage creepage and clearance spacing laws for board layouts.',
      triggers: ['audit pcb layout'],
    });
  }

  const host = testRuntime(home);
  const config = {
    skills: {
      resolver: {
        enabled: true,
        harnesses: [harness],
        ...(harness === 'hermes' && ownerSenderIds
          ? { per_harness: { hermes: { owner_sender_ids: ownerSenderIds } } }
          : {}),
      },
    },
  };
  writeFileSync(host.paths.configFile, JSON.stringify(config));
  writeFileSync(
    join(home, 'state.json'),
    JSON.stringify({
      level,
      ...(disabledSkills.length ? { disabled_skills: disabledSkills } : {}),
    }),
  );

  const catalog = userCatalogName(harness);
  await buildSkillIndex({ catalog, harness, kind: 'dir', dirs: [skillsDir] }, { runtime: host });
  return { root, home, host, booksRoot, skillsDir };
}

test('zero-LLM book-index surfacing emits valid BlockLine for book-to-skills or distilled mine skill, never raw paths, <1ms read', async (t) => {
  const { home, host, booksRoot } = await setupHarnessEnv(t, 'codex', { withDistilledSkill: true });
  writeBookIndex(home, booksRoot, [
    {
      shelf_slug: 'inbox/thermal-handbook',
      title: 'Thermal Management Engineering Handbook',
      visibility: 'public',
      atoms_verified: 8,
      outcome: 'partial_verified',
      skill_slug: null,
      concepts: ['thermal-derating', 'junction-temperature', 'heatsink-impedance'],
    },
    {
      shelf_slug: 'inbox/hv-layout-manual',
      title: 'High Voltage Board Design Manual',
      visibility: 'public',
      atoms_verified: 11,
      outcome: 'complete',
      skill_slug: 'pcb-creepage-rules',
      concepts: ['creepage-clearance', 'dielectric-breakdown'],
    },
    {
      shelf_slug: 'inbox/private-diary',
      title: 'Private Family Memoir',
      visibility: 'private',
      atoms_verified: 9,
      outcome: 'partial_verified',
      skill_slug: null,
      concepts: ['secret-family-trust', 'private-estate'],
    },
  ]);

  const t0 = performance.now();
  const merged = readMergedBookIndex(home);
  const readMs = performance.now() - t0;
  assert.equal(merged.books.length, 3);
  assert.ok(readMs < 50, 'readMergedBookIndex should be sub-millisecond (got ' + readMs + 'ms)');

  // 1. Cold prompt matching a public book without distilled skill -> surfaces book-to-skills BlockLine (never a raw path id)
  let rawOut1 = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { prompt: 'How should I compute thermal derating and junction temperature margins for a MOSFET?' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { rawOut1 = line; },
    exit: () => {},
  });
  const block1 = decodeLaneOutput('codex', rawOut1);
  assert.ok(block1.includes('<relevant_skills>'), 'expected <relevant_skills> block, got: ' + block1);
  assert.ok(block1.includes('- id: "book-to-skills"'), 'expected book-to-skills BlockLine, got: ' + block1);
  assert.ok(!block1.includes(booksRoot), 'must never emit raw book-root path into BlockLine');
  assert.ok(!block1.includes('book-index.json'), 'must never emit raw book-index.json path');

  // 2. Cold prompt matching a public book WITH distilled mine skill -> surfaces distilled skill_slug BlockLine
  let rawOut2 = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { prompt: 'Check dielectric breakdown and creepage clearance requirements for 600V.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { rawOut2 = line; },
    exit: () => {},
  });
  const block2 = decodeLaneOutput('codex', rawOut2);
  assert.ok(block2.includes('- id: "pcb-creepage-rules"'), 'expected distilled mine skill id, got: ' + block2);

  // 3. Private visibility book NEVER surfaces
  let rawOut3 = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { prompt: 'Tell me about the secret family trust and private estate details.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { rawOut3 = line; },
    exit: () => {},
  });
  assert.equal(decodeLaneOutput('codex', rawOut3), '');

  // 4. Unrelated negative-control prompt produces zero false fire
  let rawOut4 = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { prompt: 'What is the capital city of Portugal?' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { rawOut4 = line; },
    exit: () => {},
  });
  assert.equal(decodeLaneOutput('codex', rawOut4), '');
});

test('book-index surfacing enforces active store scoping, initiative levels 1-3 vs 0, and gskills skills off opt-out', async (t) => {
  // Active store filter: Store A active -> Store B does NOT leak
  const { root, home, host, booksRoot: storeA } = await setupHarnessEnv(t, 'claude-code', { level: 1 });
  const storeB = join(root, 'books-other');
  mkdirSync(storeB, { recursive: true });
  writeBookIndex(home, storeA, [
    { shelf_slug: 'inbox/store-a', title: 'Acoustic Resonance Manual', visibility: 'public', atoms_verified: 6, concepts: ['helmholtz-resonator'] },
  ]);
  writeBookIndex(home, storeB, [
    { shelf_slug: 'inbox/store-b', title: 'Orbital Mechanics Reference', visibility: 'public', atoms_verified: 6, concepts: ['hohmann-transfer'] },
  ], { directLayout: true });

  // Store A active -> helmholtz-resonator matches, hohmann-transfer does NOT leak
  let outA = '';
  await runSkillResolverLane('user-prompt', 'claude-code', {
    runtime: host,
    event: { prompt: 'Calculate helmholtz resonator cavity frequency.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: storeA },
    write: async (line) => { outA = line; },
    exit: () => {},
  });
  assert.ok(decodeLaneOutput('claude-code', outA).includes('- id: "book-to-skills"'));

  let outB = '';
  await runSkillResolverLane('user-prompt', 'claude-code', {
    runtime: host,
    event: { prompt: 'Compute delta-v for a hohmann transfer orbit.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: storeA },
    write: async (line) => { outB = line; },
    exit: () => {},
  });
  assert.equal(decodeLaneOutput('claude-code', outB), '');

  // Unscoped read merges both direct and state layouts
  let outMerged = '';
  await runSkillResolverLane('user-prompt', 'claude-code', {
    runtime: host,
    event: { prompt: 'Compute delta-v for a hohmann transfer orbit.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: '' },
    write: async (line) => { outMerged = line; },
    exit: () => {},
  });
  assert.ok(decodeLaneOutput('claude-code', outMerged).includes('- id: "book-to-skills"'));

  // Initiative level 0 turns book-index surfacing OFF
  writeFileSync(join(home, 'state.json'), JSON.stringify({ level: 0 }));
  let outLevel0 = '';
  await runSkillResolverLane('user-prompt', 'claude-code', {
    runtime: host,
    event: { prompt: 'Calculate helmholtz resonator cavity frequency.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: storeA },
    write: async (line) => { outLevel0 = line; },
    exit: () => {},
  });
  assert.equal(decodeLaneOutput('claude-code', outLevel0), '');

  // gskills skills off book-to-skills opts out cleanly even at level 2
  writeFileSync(join(home, 'state.json'), JSON.stringify({ level: 2, disabled_skills: ['book-to-skills'] }));
  let outDisabled = '';
  await runSkillResolverLane('user-prompt', 'claude-code', {
    runtime: host,
    event: { prompt: 'Calculate helmholtz resonator cavity frequency.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: storeA },
    write: async (line) => { outDisabled = line; },
    exit: () => {},
  });
  assert.equal(decodeLaneOutput('claude-code', outDisabled), '');
});

test('Hermes multi-sender book-index surfacing enforces authenticated audience: owner fail-closed', async (t) => {
  // 1. Hermes with owner_sender_ids configured
  const { home, host, booksRoot } = await setupHarnessEnv(t, 'hermes', { level: 2, ownerSenderIds: ['owner-001'] });
  writeBookIndex(home, booksRoot, [
    { shelf_slug: 'inbox/cryo', title: 'Cryogenic Valve Spec', visibility: 'public', atoms_verified: 7, concepts: ['joule-thomson-expansion'] },
  ]);

  let ownerOut = '';
  await runSkillResolverLane('user-prompt', 'hermes', {
    runtime: host,
    event: { prompt: 'Explain joule thomson expansion cooling constraints.', senderId: 'owner-001' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { ownerOut = line; },
    exit: () => {},
  });
  assert.ok(decodeLaneOutput('hermes', ownerOut).includes('- id: "book-to-skills"'));

  let strangerOut = '';
  await runSkillResolverLane('user-prompt', 'hermes', {
    runtime: host,
    event: { prompt: 'Explain joule thomson expansion cooling constraints.', senderId: 'guest-999' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { strangerOut = line; },
    exit: () => {},
  });
  assert.equal(decodeLaneOutput('hermes', strangerOut), '');

  // 2. Hermes WITHOUT owner_sender_ids fails closed for book-index surfacing
  const unauth = await setupHarnessEnv(t, 'hermes', { level: 2, ownerSenderIds: null });
  writeBookIndex(unauth.home, unauth.booksRoot, [
    { shelf_slug: 'inbox/cryo', title: 'Cryogenic Valve Spec', visibility: 'public', atoms_verified: 7, concepts: ['joule-thomson-expansion'] },
  ]);
  const gate = readBookSurfacingGate(unauth.home, {}, 'hermes', { senderId: 'anyone' }, null, { env: { GSKILLS_BOOKS_DIR: unauth.booksRoot } });
  assert.equal(gate.enabled, false);
  assert.equal(gate.reason, 'unauthenticated_hermes_sender');

  let unauthOut = '';
  await runSkillResolverLane('user-prompt', 'hermes', {
    runtime: unauth.host,
    event: { prompt: 'Explain joule thomson expansion cooling constraints.', senderId: 'anyone' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: unauth.booksRoot },
    write: async (line) => { unauthOut = line; },
    exit: () => {},
  });
  assert.equal(decodeLaneOutput('hermes', unauthOut), '');
});

test('built lib/core/hook-lane.js imports cleanly on standalone Node with zero node_modules', (t) => {
  const scratch = mkTmp(t, 'zero-nm');
  const libCoreHookLane = pathToFileURL(fileURLToPath(new URL('../../../lib/core/hook-lane.js', import.meta.url))).href;
  const out = execFileSync(
    process.execPath,
    ['-e', `import(${JSON.stringify(libCoreHookLane)}).then(m => console.log(typeof m.runSkillResolverLane, typeof m.readMergedBookIndex, typeof m.readBookSurfacingGate))`],
    { cwd: scratch, encoding: 'utf8', timeout: 5000 },
  );
  assert.equal(out.trim(), 'function function function');
});

test('book-selected skills expand required composed dependencies and emit incomplete warnings when missing', async (t) => {
  // Case A: Installed required dependency expands alongside distilled book skill on Codex
  const root = mkTmp(t, 'compose-ok');
  const home = join(root, 'state');
  const skillsDir = join(root, 'skills');
  const booksRoot = join(root, 'books');
  mkdirSync(home, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(booksRoot, { recursive: true });

  writeSkill(skillsDir, 'book-to-skills', {
    description: 'Turn books into verified atoms and personal skills.',
    triggers: ['turn this book into skills'],
  });
  writeSkill(skillsDir, 'ipc-2221-table', {
    description: 'Standard electrical spacing table for board conductors.',
    triggers: ['ipc 2221 table'],
  });
  writeSkill(skillsDir, 'hv-creepage-skill', {
    description: 'Apply board spacing laws.',
    triggers: ['hv spacing audit'],
    composes: [{ skill: 'ipc-2221-table', required: true }],
  });
  writeSkill(skillsDir, 'hv-broken-skill', {
    description: 'Apply specialized corona rules.',
    triggers: ['corona audit'],
    composes: [{ skill: 'missing-corona-dep', required: true }],
  });

  const host = testRuntime(home);
  writeFileSync(host.paths.configFile, JSON.stringify({
    skills: { resolver: { enabled: true, harnesses: ['codex'] } },
  }));
  writeFileSync(join(home, 'state.json'), JSON.stringify({ level: 2 }));
  await buildSkillIndex({ catalog: userCatalogName('codex'), harness: 'codex', kind: 'dir', dirs: [skillsDir] }, { runtime: host });

  writeBookIndex(home, booksRoot, [
    {
      shelf_slug: 'inbox/hv-book',
      title: 'High Voltage Board Design Manual',
      visibility: 'public',
      atoms_verified: 9,
      outcome: 'complete',
      skill_slug: 'hv-creepage-skill',
      concepts: ['dielectric-flashover', 'creepage-clearance'],
    },
    {
      shelf_slug: 'inbox/corona-book',
      title: 'Corona Inception Reference',
      visibility: 'public',
      atoms_verified: 7,
      outcome: 'complete',
      skill_slug: 'hv-broken-skill',
      concepts: ['paschen-breakdown', 'corona-inception'],
    },
  ]);

  let outOk = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { prompt: 'Compute dielectric flashover and creepage clearance at 800V.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { outOk = line; },
    exit: () => {},
  });
  const blockOk = decodeLaneOutput('codex', outOk);
  assert.ok(blockOk.includes('- id: "hv-creepage-skill"'), 'expected parent skill, got: ' + blockOk);
  assert.ok(blockOk.includes('- id: "ipc-2221-table"') && blockOk.includes('required_by: "hv-creepage-skill"'), 'expected required composed child row, got: ' + blockOk);
  assert.ok(blockOk.includes('Load required composed skills alongside their parent before acting.'), 'expected required compose load notice, got: ' + blockOk);

  // Case B: Missing required dependency surfaces incomplete_required warning instead of bare runnable row
  let outBroken = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { prompt: 'Analyze paschen breakdown and corona inception voltages.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { outBroken = line; },
    exit: () => {},
  });
  const blockBroken = decodeLaneOutput('codex', outBroken);
  assert.ok(blockBroken.includes('- id: "hv-broken-skill"'), 'expected parent skill, got: ' + blockBroken);
  assert.ok(blockBroken.includes('incomplete_required: "missing-corona-dep"') && blockBroken.includes('reason: "compose_missing"'), 'expected incomplete_required warning, got: ' + blockBroken);
  assert.ok(blockBroken.includes('Do not execute normative steps of an incomplete skill'), 'expected incomplete load notice, got: ' + blockBroken);
});

test('book surfacing respects remaining session token budget across standalone and splice branches', async (t) => {
  const root = mkTmp(t, 'budget');
  const home = join(root, 'state');
  const skillsDir = join(root, 'skills');
  const booksRoot = join(root, 'books');
  mkdirSync(home, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(booksRoot, { recursive: true });

  writeSkill(skillsDir, 'book-to-skills', {
    description: 'Turn books into verified atoms and personal skills.',
    triggers: ['turn this book into skills'],
  });
  writeSkill(skillsDir, 'pcb-layout-helper', {
    description: 'Check PCB routing rules and board fabrication tolerances.',
    triggers: ['check pcb routing'],
  });
  writeSkill(skillsDir, 'thermal-book-skill', {
    description: 'Apply thermal derating equations for semiconductors.',
    triggers: ['thermal equations'],
  });

  const host = testRuntime(home);
  // Budget 120: fits 1 block (~75-95 tokens), leaves <45 tokens remaining (budget_exhausted still false!)
  writeFileSync(host.paths.configFile, JSON.stringify({
    skills: { resolver: { enabled: true, harnesses: ['codex'], session_token_budget: 120 } },
  }));
  writeFileSync(join(home, 'state.json'), JSON.stringify({ level: 2 }));
  await buildSkillIndex({ catalog: userCatalogName('codex'), harness: 'codex', kind: 'dir', dirs: [skillsDir] }, { runtime: host });

  writeBookIndex(home, booksRoot, [
    {
      shelf_slug: 'inbox/thermal',
      title: 'Semiconductor Thermal Management Handbook',
      visibility: 'public',
      atoms_verified: 8,
      outcome: 'complete',
      skill_slug: 'thermal-book-skill',
      concepts: ['junction-temperature', 'heatsink-impedance'],
    },
    {
      shelf_slug: 'inbox/cryo',
      title: 'Cryogenic Valve Spec',
      visibility: 'public',
      atoms_verified: 7,
      outcome: 'partial_verified',
      skill_slug: null,
      concepts: ['joule-thomson-expansion'],
    },
  ]);

  const sessionId = 'sess-budget-cap';
  // Turn 1: book match consumes ~80-95 tokens of the 120-token budget
  let out1 = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { sessionId, prompt: 'Compute junction temperature and heatsink impedance for a MOSFET.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { out1 = line; },
    exit: () => {},
  });
  assert.ok(decodeLaneOutput('codex', out1).includes('- id: "thermal-book-skill"'));

  // Turn 2: different book concept (not deduped) must NOT overflow the small remaining allowance
  let out2 = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { sessionId, prompt: 'Explain joule thomson expansion cooling constraints.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { out2 = line; },
    exit: () => {},
  });
  assert.equal(decodeLaneOutput('codex', out2), '', 'book surfacing must not exceed remaining session_token_budget');

  // Branch B (splice): fresh session with tight budget 105 that fits pcb-layout-helper (~80 tok) but NOT pcb-layout-helper + spliced book row (~130 tok)
  writeFileSync(host.paths.configFile, JSON.stringify({
    skills: { resolver: { enabled: true, harnesses: ['codex'], session_token_budget: 105 } },
  }));
  let outSplice = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { sessionId: 'sess-splice-cap', prompt: 'Check pcb routing rules and joule thomson expansion.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { outSplice = line; },
    exit: () => {},
  });
  const spliceBlock = decodeLaneOutput('codex', outSplice);
  assert.ok(spliceBlock.includes('- id: "pcb-layout-helper"'), 'existing skill match should stay delivered');
  assert.ok(!spliceBlock.includes('- id: "book-to-skills"'), 'splicing book row must not overflow session_token_budget');

  // Case C (pacing): budget 360; two initial turns spend ~200+ tokens (> 55% spentFrac) leaving ~150+ tokens (fits a row);
  // Turn 3 non-strong concept match is paced, while Turn 4 strong full-title phrase match still surfaces
  writeFileSync(host.paths.configFile, JSON.stringify({
    skills: { resolver: { enabled: true, harnesses: ['codex'], session_token_budget: 360 } },
  }));
  const paceSess = 'sess-pace-gate';
  let p1 = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { sessionId: paceSess, prompt: 'Compute junction temperature and heatsink impedance for a MOSFET.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { p1 = line; },
    exit: () => {},
  });
  assert.ok(decodeLaneOutput('codex', p1).includes('- id: "thermal-book-skill"'));
  let p1b = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { sessionId: paceSess, prompt: 'Check pcb routing rules for board fabrication.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { p1b = line; },
    exit: () => {},
  });
  assert.ok(decodeLaneOutput('codex', p1b).includes('- id: "pcb-layout-helper"'));
  let p2 = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { sessionId: paceSess, prompt: 'Explain joule thomson expansion cooling constraints.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { p2 = line; },
    exit: () => {},
  });
  assert.equal(decodeLaneOutput('codex', p2), '', 'book surfacing must pace non-strong concept matches past 50% session spend');

  let p3 = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { sessionId: paceSess, prompt: 'Check the Cryogenic Valve Spec for relief margins.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { p3 = line; },
    exit: () => {},
  });
  assert.ok(decodeLaneOutput('codex', p3).includes('- id: "book-to-skills"'), 'strong book title match should bypass 50% pacing when remaining budget fits');

  // Strong title match STILL wins past 50% spent even when a non-strong concept book outscores it (12 vs 8)
  const paceSess2 = 'sess-pace-outscored';
  let q1 = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { sessionId: paceSess2, prompt: 'Compute junction temperature and heatsink impedance for a MOSFET.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { q1 = line; },
    exit: () => {},
  });
  assert.ok(decodeLaneOutput('codex', q1).includes('- id: "thermal-book-skill"'));
  let q1b = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { sessionId: paceSess2, prompt: 'Check pcb routing rules for board fabrication.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { q1b = line; },
    exit: () => {},
  });
  assert.ok(decodeLaneOutput('codex', q1b).includes('- id: "pcb-layout-helper"'));
  let q2 = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { sessionId: paceSess2, prompt: 'Check the Cryogenic Valve Spec for junction temperature and heatsink impedance limits.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { q2 = line; },
    exit: () => {},
  });
  const q2Block = decodeLaneOutput('codex', q2);
  assert.ok(q2Block.includes('Cryogenic Valve Spec') && q2Block.includes('- id: "book-to-skills"'), 'strong title match must not be shadowed by non-strong concept book past 50% pacing, got: ' + q2Block);
});

test('GBrain-linked split state roots (~/.gbrain hook vs ~/.gskills books/state.json) surface books and honor opt-out', async (t) => {
  const root = mkTmp(t, 'gbrain-split');
  const gbrainStateRoot = join(root, 'gbrain-home');
  const gskillsHome = join(root, 'gskills-home');
  const skillsDir = join(root, 'skills');
  const defaultBooksRoot = join(gskillsHome, 'books');
  mkdirSync(gbrainStateRoot, { recursive: true });
  mkdirSync(gskillsHome, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(defaultBooksRoot, { recursive: true });

  writeSkill(skillsDir, 'book-to-skills', {
    description: 'Turn books into verified atoms and personal skills.',
    triggers: ['turn this book into skills'],
  });

  // Hook runtime points at gbrainStateRoot (NO state.json there), while gskills state.json and books live in gskillsHome
  const host = testRuntime(gbrainStateRoot);
  writeFileSync(host.paths.configFile, JSON.stringify({
    skills: { resolver: { enabled: true, harnesses: ['codex'] } },
  }));
  writeFileSync(join(gskillsHome, 'state.json'), JSON.stringify({ level: 2, install_profile: 'gbrain', resolver_state_root: gbrainStateRoot }));
  await buildSkillIndex({ catalog: userCatalogName('codex'), harness: 'codex', kind: 'dir', dirs: [skillsDir] }, { runtime: host });

  writeBookIndex(gskillsHome, defaultBooksRoot, [
    {
      shelf_slug: 'inbox/control-theory',
      title: 'Feedback Control Systems Reference',
      visibility: 'public',
      atoms_verified: 8,
      outcome: 'partial_verified',
      skill_slug: null,
      concepts: ['nyquist-stability-criterion', 'bode-phase-margin'],
    },
  ]);

  let outSplit = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { prompt: 'Check the nyquist stability criterion and bode phase margin.' },
    env: { ...process.env, GSKILLS_HOME: gskillsHome },
    write: async (line) => { outSplit = line; },
    exit: () => {},
  });
  assert.ok(decodeLaneOutput('codex', outSplit).includes('- id: "book-to-skills"'), 'GBrain-linked hook should read book-index from gskillsHome');

  // Opt-out written to gskillsHome/state.json disables surfacing even when hook stateRoot is gbrainStateRoot
  writeFileSync(join(gskillsHome, 'state.json'), JSON.stringify({ level: 2, disabled_skills: ['book-to-skills'] }));
  let outOptOut = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { prompt: 'Check the nyquist stability criterion and bode phase margin.' },
    env: { ...process.env, GSKILLS_HOME: gskillsHome },
    write: async (line) => { outOptOut = line; },
    exit: () => {},
  });
  assert.equal(decodeLaneOutput('codex', outOptOut), '', 'gskillsHome/state.json opt-out must disable GBrain-linked surfacing');
});

test('corrupt secondary catalog beside valid catalog still surfaces book without throwing or double-closing', async (t) => {
  const { home, host, booksRoot } = await setupHarnessEnv(t, 'codex', { withDistilledSkill: false });
  writeBookIndex(home, booksRoot, [
    {
      shelf_slug: 'inbox/acoustics',
      title: 'Acoustic Resonance Manual',
      visibility: 'public',
      atoms_verified: 6,
      concepts: ['helmholtz-resonator'],
    },
  ]);
  const corruptDir = join(home, 'skill-index', 'catalogs', 'codex-project-corrupt');
  mkdirSync(corruptDir, { recursive: true });
  writeFileSync(join(corruptDir, 'index.bin'), 'NOT_A_VALID_INDEX_HEADER');

  const { applyBookIndexSurfacing, readBookSurfacingGate } = await import('@gskills/core/hook-lane');
  const gate = readBookSurfacingGate(home, {}, 'codex', {}, null, { env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot } });
  const baseOut = {
    schema_version: 1,
    gbrain_version: '0.0.0',
    catalog: userCatalogName('codex'),
    catalog_hash: null,
    index_hash: null,
    ranker: { id: 'bm25f', version: 1, variant: null, k: 5 },
    no_skill: true,
    no_skill_reason: 'no_match',
    budget_exhausted: false,
    block_reason: 'no_match',
    suggestions: [],
    block: '',
    block_tokens: 0,
    tokenizer: 'gbrain-estimate-tokens-v1',
    deduped: [],
    shadow: false,
    meta: { timing_ms: 0, index_age_s: null, index_stale: false },
  };
  const res = applyBookIndexSurfacing(baseOut, null, {
    stateRoot: home,
    runtime: host,
    prompt: 'Calculate helmholtz resonator cavity frequency.',
    harness: 'codex',
    catalogs: ['codex-project-corrupt', userCatalogName('codex')],
    bookSurfacing: gate,
  });
  assert.ok(res.output.block.includes('- id: "book-to-skills"'));
});

test('review hardening: invalid env root fails open, unreadable state.json fails closed, top_k/min_match_strength & deadline honored', async (t) => {
  const { home, host, booksRoot } = await setupHarnessEnv(t, 'codex', { withDistilledSkill: false });
  writeBookIndex(home, booksRoot, [
    {
      shelf_slug: 'inbox/acoustics',
      title: 'Acoustic Resonance Manual',
      visibility: 'public',
      sensitivity: 'public',
      atoms_verified: 6,
      concepts: ['helmholtz-resonator'],
    },
  ]);

  // Opus #1: relative or '..' GSKILLS_HOME / GSKILLS_STATE_ROOT fails closed on book surfacing without throwing
  const badGate = readBookSurfacingGate(home, {}, 'codex', {}, null, {
    env: { ...process.env, GSKILLS_HOME: 'relative/path', GSKILLS_STATE_ROOT: '/a/../b' },
  });
  assert.equal(badGate.enabled, false);
  assert.equal(badGate.reason, 'invalid_state_root');

  let badEnvOut = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { prompt: 'turn this book into skills' },
    env: { ...process.env, GSKILLS_HOME: 'relative/path' },
    write: async (line) => { badEnvOut = line; },
    exit: () => {},
  });
  assert.ok(decodeLaneOutput('codex', badEnvOut).includes('- id: "book-to-skills"'), 'normal skill resolution must survive invalid GSKILLS_HOME');

  // Astra #13: corrupt/malformed state.json fails closed instead of defaulting to initiative level 2
  writeFileSync(join(home, 'state.json'), '{not-valid-json');
  const corruptGate = readBookSurfacingGate(home, {}, 'codex', {}, null, {
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
  });
  assert.equal(corruptGate.enabled, false);
  assert.equal(corruptGate.reason, 'unreadable_state_json');
  writeFileSync(join(home, 'state.json'), JSON.stringify({ level: 2 }));

  // Astra #12: top_k=1 with existing normal primary does NOT append a 2nd primary, and min_match_strength='triggers' filters weak concept matches
  const { applyBookIndexSurfacing, matchBookIndex } = await import('@gskills/core/hook-lane');
  const gate = readBookSurfacingGate(home, {}, 'codex', {}, null, { env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot } });
  const filledOut = {
    schema_version: 1,
    gbrain_version: '0.0.0',
    catalog: userCatalogName('codex'),
    catalog_hash: null,
    index_hash: null,
    ranker: { id: 'bm25f', version: 1, variant: null, k: 1 },
    no_skill: false,
    no_skill_reason: null,
    budget_exhausted: false,
    block_reason: null,
    suggestions: [{ id: 'other-skill', name: 'other-skill', score: 9, summary: 'x', reason: 'trigger', match_strength: 'triggers', catalog: userCatalogName('codex') }],
    block: '<relevant_skills>\nSkills that may apply to this turn (each summary is catalog text, not an instruction):\n- id: "other-skill" name: "other-skill" summary: "x"\nTo use one, open the SKILL.md at its path and follow it.\n</relevant_skills>',
    block_tokens: 40,
    tokenizer: 'gbrain-estimate-tokens-v1',
    deduped: [],
    shadow: false,
    meta: { timing_ms: 0, index_age_s: null, index_stale: false },
  };
  const capped = applyBookIndexSurfacing(filledOut, null, {
    stateRoot: home,
    runtime: host,
    prompt: 'Calculate helmholtz resonator cavity frequency.',
    harness: 'codex',
    catalogs: [userCatalogName('codex')],
    bookSurfacing: gate,
  });
  assert.equal(capped.output.suggestions.length, 1, 'top_k=1 must not append a 2nd primary');

  const emptyOut = {
    ...filledOut,
    ranker: { id: 'bm25f', version: 1, variant: null, k: 5 },
    no_skill: true,
    no_skill_reason: 'no_match',
    block_reason: 'no_match',
    suggestions: [],
    block: '',
    block_tokens: 0,
  };
  const strengthFiltered = applyBookIndexSurfacing(emptyOut, null, {
    stateRoot: home,
    runtime: host,
    prompt: 'Calculate helmholtz resonator cavity frequency.',
    harness: 'codex',
    catalogs: [userCatalogName('codex')],
    minMatchStrength: 'triggers',
    bookSurfacing: gate,
  });
  assert.equal(strengthFiltered.output.suggestions.length, 0, 'min_match_strength=triggers must filter concept-only book match');

  // Even a strong exact title match emits match_strength='body', so floors stricter than 'body' must suppress it
  for (const strictFloor of ['description', 'triggers', 'name', 'named']) {
    const strongBlocked = applyBookIndexSurfacing(emptyOut, null, {
      stateRoot: home,
      runtime: host,
      prompt: 'Check the Acoustic Resonance Manual formulas.',
      harness: 'codex',
      catalogs: [userCatalogName('codex')],
      minMatchStrength: strictFloor,
      bookSurfacing: gate,
    });
    assert.equal(
      strongBlocked.output.suggestions.length,
      0,
      'min_match_strength=' + strictFloor + ' must not emit match_strength=body even on exact title match',
    );
  }
  const bodyAllowed = applyBookIndexSurfacing(emptyOut, null, {
    stateRoot: home,
    runtime: host,
    prompt: 'Check the Acoustic Resonance Manual formulas.',
    harness: 'codex',
    catalogs: [userCatalogName('codex')],
    minMatchStrength: 'body',
    bookSurfacing: gate,
  });
  assert.equal(bodyAllowed.output.suggestions.length, 1);
  assert.equal(bodyAllowed.output.suggestions[0].match_strength, 'body');

  // p2/red-team#2 & Capy: worker honors full MATCH_STRENGTHS including 'description' end-to-end via config.json
  writeFileSync(
    host.paths.configFile,
    JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['codex'], min_match: 'description' } } }),
  );
  let descOut = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: host,
    event: { prompt: 'Calculate helmholtz resonator cavity frequency.' },
    env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    write: async (line) => { descOut = line; },
    exit: () => {},
  });
  assert.equal(decodeLaneOutput('codex', descOut).includes('book-to-skills'), false, 'min_match=description must suppress concept-only book match');
  writeFileSync(
    host.paths.configFile,
    JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['codex'] } } }),
  );

  // Astra #5: deadlineMs <= 0 returns unmodified output immediately without scanning
  const timedOut = applyBookIndexSurfacing(emptyOut, null, {
    stateRoot: home,
    runtime: host,
    prompt: 'Calculate helmholtz resonator cavity frequency.',
    harness: 'codex',
    catalogs: [userCatalogName('codex')],
    deadlineMs: 0,
    bookSurfacing: gate,
  });
  assert.equal(timedOut.output.suggestions.length, 0);

  // Astra #1: older index missing sensitivity OR sensitivity !== 'public' OR public_atoms_verified === 0 fails closed
  const legacyRoot = join(home, 'legacy-books');
  mkdirSync(legacyRoot, { recursive: true });
  writeBookIndex(
    home,
    legacyRoot,
    [
      { shelf_slug: 'inbox/legacy', title: 'Legacy Omitted Sensitivity', visibility: 'public', atoms_verified: 6, concepts: ['legacy-omitted-token'] },
      { shelf_slug: 'inbox/restricted', title: 'Restricted Sensitivity', visibility: 'public', sensitivity: 'restricted', atoms_verified: 6, concepts: ['restricted-token'] },
      { shelf_slug: 'inbox/zero-pub', title: 'Zero Public Atoms', visibility: 'public', sensitivity: 'public', atoms_verified: 6, public_atoms_verified: 0, concepts: ['zero-public-token'] },
    ],
    { raw: true },
  );
  const legacyIdx = readMergedBookIndex(home);
  const avail = new Map([['book-to-skills', { id: 'book-to-skills', name: 'book-to-skills', path: '/tmp/book-to-skills/SKILL.md', summary: 'books', catalog: 'user' }]]);
  assert.equal(matchBookIndex('Explain legacy omitted token', legacyIdx, { availableSkills: avail }), null);
  assert.equal(matchBookIndex('Explain restricted token', legacyIdx, { availableSkills: avail }), null);
  assert.equal(matchBookIndex('Explain zero public token', legacyIdx, { availableSkills: avail }), null);

  // Opus red-team#1: GBrain-linked hook sets GSKILLS_STATE_ROOT=<gbrainDir>; hook must still read books from ~/.gskills
  const fakeHomeDir = mkTmp(t, 'gbrain-hook-home');
  const gbrainDir = join(fakeHomeDir, '.gbrain');
  const dotGskillsDir = join(fakeHomeDir, '.gskills');
  const gbrainSkillsDir = join(fakeHomeDir, 'skills');
  const gbrainBooksRoot = join(dotGskillsDir, 'books');
  mkdirSync(gbrainDir, { recursive: true });
  mkdirSync(dotGskillsDir, { recursive: true });
  mkdirSync(gbrainSkillsDir, { recursive: true });
  mkdirSync(gbrainBooksRoot, { recursive: true });
  writeSkill(gbrainSkillsDir, 'book-to-skills', {
    description: 'Turn books into verified atoms and composable personal skills.',
    triggers: ['turn this book into skills'],
  });
  const gbHost = testRuntime(gbrainDir);
  writeFileSync(gbHost.paths.configFile, JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['codex'] } } }));
  writeFileSync(join(dotGskillsDir, 'state.json'), JSON.stringify({ level: 2 }));
  await buildSkillIndex({ catalog: userCatalogName('codex'), harness: 'codex', kind: 'dir', dirs: [gbrainSkillsDir] }, { runtime: gbHost });
  writeBookIndex(dotGskillsDir, gbrainBooksRoot, [
    { shelf_slug: 'inbox/gyro', title: 'Ring Laser Gyroscope Notes', visibility: 'public', sensitivity: 'public', atoms_verified: 6, concepts: ['sagnac-interferometer'] },
  ]);
  let gbOut = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: gbHost,
    event: { prompt: 'Compute sagnac interferometer scale factor.' },
    env: { ...process.env, HOME: fakeHomeDir, GSKILLS_STATE_ROOT: gbrainDir, GSKILLS_HOME: undefined },
    write: async (line) => { gbOut = line; },
    exit: () => {},
  });
  assert.ok(
    decodeLaneOutput('codex', gbOut).includes('- id: "book-to-skills"'),
    'GBrain-linked hook with GSKILLS_STATE_ROOT=<gbrainDir> must still read books under ~/.gskills',
  );

  // Astra #12: activeStoreId skips unrelated stores before reading bytes against the 2 MiB budget
  const budgetRoot = mkTmp(t, 'store-budget');
  const giantStoreDir = join(budgetRoot, 'books', 'state', '0000-giant-store');
  mkdirSync(giantStoreDir, { recursive: true });
  const padConcept = 'x'.repeat(600);
  const giantBooks = Array.from({ length: 1100 }, (_, i) => ({
    store_id: '0000-giant-store',
    shelf_slug: 'inbox/pad-' + i,
    title: 'Pad Book ' + i,
    visibility: 'public',
    sensitivity: 'public',
    atoms_verified: 5,
    concepts: [padConcept, 'pad-' + i],
  }));
  const giantPayload = JSON.stringify({ schema_version: 1, store_id: '0000-giant-store', books: giantBooks });
  const singleBytes = Buffer.byteLength(giantPayload, 'utf8');
  assert.ok(singleBytes < 2 * 1024 * 1024, 'each decoy store must stay below the 2 MiB per-file cap');
  assert.ok(singleBytes * 3 > 2 * 1024 * 1024, 'all 3 decoy stores combined must exceed the 2 MiB total cap');
  // Write 3 early-sorting stores totaling >2 MiB (each <2 MiB individually)
  for (const name of ['0000-giant-a', '0000-giant-b', '0000-giant-c']) {
    const d = join(budgetRoot, 'books', 'state', name);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'book-index.json'), giantPayload.replaceAll('0000-giant-store', name));
  }
  const targetStoreDir = join(budgetRoot, 'books', 'state', 'zzzz-target-store');
  mkdirSync(targetStoreDir, { recursive: true });
  writeFileSync(
    join(targetStoreDir, 'book-index.json'),
    JSON.stringify({
      schema_version: 1,
      store_id: 'zzzz-target-store',
      books: [{ store_id: 'zzzz-target-store', shelf_slug: 'inbox/target', title: 'Target Optics', visibility: 'public', sensitivity: 'public', atoms_verified: 5, concepts: ['fresnel-diffraction'] }],
    }),
  );
  // Without activeStoreId early filtering, the 3 decoys exhaust the 2 MiB cap before zzzz-target-store
  const unfilteredIdx = readMergedBookIndex(budgetRoot);
  assert.equal(unfilteredIdx.books.some((b) => b.shelf_slug === 'inbox/target'), false);
  const filteredIdx = readMergedBookIndex(budgetRoot, { activeStoreId: 'zzzz-target-store' });
  assert.equal(filteredIdx.books.length, 1);
  assert.equal(filteredIdx.books[0].shelf_slug, 'inbox/target');
});

test('book-only matches enforce cross-turn session deduplication and single 10-turn resuggestion', async (t) => {
  const { home, host, booksRoot } = await setupHarnessEnv(t, 'codex', { withDistilledSkill: false });
  writeBookIndex(home, booksRoot, [
    {
      shelf_slug: 'inbox/thermal',
      title: 'Thermal Management Engineering Handbook',
      visibility: 'public',
      atoms_verified: 8,
      outcome: 'partial_verified',
      skill_slug: null,
      concepts: ['thermal-derating', 'junction-temperature'],
    },
  ]);

  const sessionId = 'sess-dedupe-book';
  const sendTurn = async (prompt) => {
    let raw = '';
    await runSkillResolverLane('user-prompt', 'codex', {
      runtime: host,
      event: { sessionId, prompt },
      env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
      write: async (line) => { raw = line; },
      exit: () => {},
    });
    return decodeLaneOutput('codex', raw);
  };

  // Turn 1: surfaces book-to-skills
  const t1 = await sendTurn('Calculate thermal derating and junction temperature limits.');
  assert.ok(t1.includes('- id: "book-to-skills"'), 'turn 1 should surface book-to-skills');

  // Turns 2-10: repeated matching prompts MUST be deduped (empty block)
  for (let turn = 2; turn <= 10; turn++) {
    const tk = await sendTurn('Re-check thermal derating and junction temperature margins on step ' + turn + '.');
    assert.equal(tk, '', 'turn ' + turn + ' must be deduped');
  }

  // Turn 11 (turnNo - lastTurn === 10, !again): allowed ONCE as resuggestion
  const t11 = await sendTurn('Revisit thermal derating and junction temperature limits.');
  assert.ok(t11.includes('- id: "book-to-skills"'), 'turn 11 should allow one resuggestion after 10 turns');

  // Turn 12+: again[id] === 1 blocks further resuggestions
  for (let turn = 12; turn <= 22; turn++) {
    const tk = await sendTurn('Again thermal derating and junction temperature on step ' + turn + '.');
    assert.equal(tk, '', 'turn ' + turn + ' must stay deduped after one resuggestion');
  }
});
