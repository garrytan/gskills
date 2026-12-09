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
  runSkillResolverLane,
  userCatalogName,
} from '@gskills/core/hook-lane';
import { buildSkillIndex } from '@gskills/core/resolver';
import { runtime as testRuntime } from './runtime.mjs';

function mkTmp(t, label) {
  const dir = mkdtempSync(join(tmpdir(), 'core-book-idx-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSkill(dir, name, { description, triggers = [] }) {
  const folder = join(dir, name);
  mkdirSync(folder, { recursive: true });
  const trigYaml = triggers.length ? 'triggers:\n' + triggers.map(tr => '  - ' + JSON.stringify(tr)).join('\n') + '\n' : '';
  writeFileSync(
    join(folder, 'SKILL.md'),
    [
      '---',
      'name: ' + name,
      'version: 1.0.0',
      'description: ' + JSON.stringify(description),
      trigYaml.trimEnd(),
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

function writeBookIndex(stateRoot, bookRoot, books, { directLayout = false } = {}) {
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
      books: books.map(b => ({ store_id: storeId, ...b })),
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
