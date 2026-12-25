import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Standalone executable acceptance test suite for A10
 * (Negation & Prohibition Filtering in @gskills/core).
 *
 * Uses ONLY @gskills/core public exports (resolver + hook-lane) present at
 * garrytan/gskills commit ef3b1d54cf64bf24f7650308aff8dfdc0b6325e1.
 *
 * Supported invocation modes (Node 24 `node --test` and Bun `bun test`):
 *   1. Dropped into `packages/core/test/` (auto-resolves `@gskills/core/*`).
 *   2. Executed from the repository root (cwd = gskills repo root).
 *   3. Executed from any directory with `GSKILLS_REPO=/path/to/gskills`.
 * Optional: set `GSKILLS_CORE_TARGET=lib` to force bundled `lib/core/*.js`.
 */

async function loadCorePublicApi() {
  const forceTarget = process.env.GSKILLS_CORE_TARGET;
  const explicitRepo = process.env.GSKILLS_REPO ? resolve(process.env.GSKILLS_REPO) : null;

  const loadFromRepo = async (repoRoot) => {
    const distResolver = join(repoRoot, 'packages', 'core', 'dist', 'resolver', 'index.js');
    const distHookLane = join(repoRoot, 'packages', 'core', 'dist', 'resolver', 'hook-lane.js');
    const libResolver = join(repoRoot, 'lib', 'core', 'resolver.js');
    const libHookLane = join(repoRoot, 'lib', 'core', 'hook-lane.js');

    if (forceTarget !== 'lib' && existsSync(distResolver) && existsSync(distHookLane)) {
      const [resolver, hookLane] = await Promise.all([
        import(pathToFileURL(distResolver).href),
        import(pathToFileURL(distHookLane).href),
      ]);
      return { resolver, hookLane, source: 'packages/core/dist' };
    }
    if (forceTarget !== 'dist' && existsSync(libResolver) && existsSync(libHookLane)) {
      const [resolver, hookLane] = await Promise.all([
        import(pathToFileURL(libResolver).href),
        import(pathToFileURL(libHookLane).href),
      ]);
      return { resolver, hookLane, source: 'lib/core' };
    }
    return null;
  };

  if (explicitRepo) {
    const loaded = await loadFromRepo(explicitRepo);
    if (loaded) return loaded;
    throw new Error(`Unable to load @gskills/core public exports under GSKILLS_REPO=${explicitRepo}`);
  }

  if (forceTarget !== 'lib') {
    try {
      const [resolver, hookLane] = await Promise.all([
        import('@gskills/core/resolver'),
        import('@gskills/core/hook-lane'),
      ]);
      return { resolver, hookLane, source: '@gskills/core' };
    } catch {
      // Fall through to repo-root discovery when run outside packages/core/test/ or before dist build.
    }
  }

  const candidates = [
    resolve(fileURLToPath(new URL('../../..', import.meta.url))),
    resolve(process.cwd()),
    resolve(process.cwd(), '../..'),
  ];
  for (const dir of new Set(candidates)) {
    const loaded = await loadFromRepo(dir);
    if (loaded) return loaded;
  }

  throw new Error(
    'Unable to locate @gskills/core public exports. Drop into packages/core/test/, run from the gskills repo root, or set GSKILLS_REPO=/path/to/gskills.',
  );
}

const { resolver, hookLane } = await loadCorePublicApi();
const {
  IndexReader,
  buildSkillIndex,
  openCatalog,
  resolveSkills,
  stripNegatedClauses,
} = resolver;
const {
  applyBookIndexSurfacing,
  computeBookStoreId,
  readBookSurfacingGate,
  userCatalogName,
} = hookLane;

const PERF_BUDGET_MS = 250;
// A busy machine can take over 250 ms for one of the scale checks, so they take
// the best of three, with a wider limit. Refusing skills must also stay about as
// fast as the same message without it: comparing every refused name with every
// skill takes about five times as long at 10,000 skills.
const SCALE_BUDGET_MS = 750;
const SCALE_MAX_RATIO = 3;

async function bestOfThree(run) {
  const times = [];
  let out;
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    out = await run();
    times.push(performance.now() - t0);
  }
  return { out, ms: Math.min(...times) };
}

function makeRuntime(stateRoot) {
  return {
    hostId: 'gskills',
    hostVersion: '1.2.0',
    rebuildCommandPrefix: ['gskills'],
    allowedRebuildPrefixes: ['gskills', 'gbrain'],
    paths: {
      stateRoot,
      configFile: join(stateRoot, 'settings.json'),
      claudeUserSettings: join(stateRoot, 'claude.json'),
      claudeManagedSettings: [],
      claudeUserSkillsDir: join(stateRoot, 'skills'),
      codexHooksFile: join(stateRoot, 'hooks.json'),
      codexConfigFile: join(stateRoot, 'config.toml'),
    },
  };
}

function makeTmpDir(label) {
  return mkdtempSync(join(tmpdir(), `gskills-a10-${label}-`));
}

function cleanDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

function writeSkill(baseDir, slug, opts = {}) {
  const dir = join(baseDir, slug);
  mkdirSync(dir, { recursive: true });
  const lines = [
    '---',
    `name: ${opts.name ?? slug}`,
    `description: ${JSON.stringify(opts.description ?? `Workflow helper for ${slug}.`)}`,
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
      }
    }
  }
  lines.push('mutating: false', '---', '', `# ${opts.name ?? slug}`, '', opts.body ?? `Detailed instructions for ${slug}.`, '');
  writeFileSync(join(dir, 'SKILL.md'), lines.join('\n'));
  return join(dir, 'SKILL.md');
}

function addFillerSkills(baseDir, count = 12) {
  for (let i = 0; i < count; i++) {
    writeSkill(baseDir, `filler-sector-${i}`, {
      description: `Operational playbook number ${i} for sector-${i} telemetry.`,
      triggers: [`run sector-${i} telemetry check`],
      body: `Instructions for sector-${i} telemetry verification.`,
    });
  }
}

/** Extract every skill ID emitted as a `- id: "..."` row inside `<relevant_skills>`. */
function extractBlockSkillIds(block) {
  if (!block) return [];
  const ids = [];
  for (const line of block.split('\n')) {
    const m = /^- id: ("(?:[^"\\]|\\.)*")/.exec(line);
    if (!m) continue;
    try {
      ids.push(JSON.parse(m[1]));
    } catch {
      ids.push(m[1].slice(1, -1));
    }
  }
  return ids;
}

function matchesAnyAlias(candidate, aliases) {
  if (!candidate) return false;
  const set = new Set(aliases);
  if (set.has(candidate)) return true;
  const col = candidate.indexOf(':');
  if (col > 0) {
    const slug = candidate.slice(col + 1);
    if (set.has(slug)) return true;
    const ns = candidate.slice(0, col);
    const at = ns.indexOf('@');
    if (at > 0 && set.has(`${ns.slice(0, at)}:${slug}`)) return true;
  }
  return false;
}

function assertProhibitedAbsent(output, aliases, label, { allowInIncompleteAnnotation = false } = {}) {
  const hitSuggestion = output.suggestions.find(
    (s) => matchesAnyAlias(s.id, aliases) || matchesAnyAlias(s.name, aliases),
  );
  assert.equal(
    hitSuggestion,
    undefined,
    `${label}: prohibited skill must not appear in suggestions (got ${JSON.stringify(output.suggestions.map((s) => ({ id: s.id, ms: s.match_strength })))})`,
  );

  const blockIds = extractBlockSkillIds(output.block);
  const hitBlockRow = blockIds.find((id) => matchesAnyAlias(id, aliases));
  assert.equal(
    hitBlockRow,
    undefined,
    `${label}: prohibited skill must not appear as a skill row in <relevant_skills> (block rows: ${JSON.stringify(blockIds)})`,
  );

  if (!allowInIncompleteAnnotation && output.block) {
    for (const alias of aliases) {
      assert.equal(
        output.block.includes(`id: "${alias}"`),
        false,
        `${label}: prohibited skill ${alias} must not appear in <relevant_skills> block`,
      );
    }
  }
}

function assertSkillPresent(output, expectedId, label) {
  assert.ok(
    output.suggestions.some((s) => s.id === expectedId),
    `${label}: expected ${expectedId} in suggestions (got ${JSON.stringify(output.suggestions.map((s) => s.id))})`,
  );
  assert.ok(output.block.includes('<relevant_skills>'), `${label}: expected <relevant_skills> block`);
  const blockIds = extractBlockSkillIds(output.block);
  assert.ok(
    blockIds.includes(expectedId),
    `${label}: expected ${expectedId} row in <relevant_skills> (got ${JSON.stringify(blockIds)})`,
  );
}

function findComposeGroup(output, primaryId) {
  return output.compose?.groups.find(
    (g) => g.primary === primaryId || (primaryId.includes(':') && g.primary.endsWith(`:${primaryId.split(':').pop()}`)),
  );
}

async function buildDiagramCatalog(dir) {
  const host = makeRuntime(join(dir, 'state'));
  const skillsDir = join(dir, 'skills');
  writeSkill(skillsDir, 'mermaid', {
    description: 'Create flowcharts, sequence diagrams, and architecture diagrams using Mermaid syntax (text-based alternative to excalidraw).',
    triggers: ['draw a diagram', 'make a diagram', 'create flowchart diagram', 'draw architecture diagram', 'sequence diagram'],
    body: 'Render Mermaid flowchart, sequence, and architecture diagram syntax.',
  });
  writeSkill(skillsDir, 'excalidraw', {
    description: 'Create hand-drawn architecture diagrams, flowcharts, and visual sketches with Excalidraw.',
    triggers: ['draw a diagram', 'make a diagram', 'architecture diagram', 'flowchart diagram', 'visual sketch'],
    body: 'Produce hand-drawn Excalidraw canvas diagrams and flowcharts.',
  });
  writeSkill(skillsDir, 'qr-code', {
    description: 'Generate scannable SVG and PNG QR codes with configurable quiet zones.',
    triggers: ['generate qr code', 'create scannable qr code'],
    body: 'Encode URLs and payloads into high-contrast Level-H QR codes.',
  });
  addFillerSkills(skillsDir, 12);
  await buildSkillIndex({ catalog: 'diagrams', dirs: [skillsDir], harness: 'claude-code' }, { runtime: host, env: {} });
  return { host, catalog: 'diagrams' };
}

async function buildMarketplaceComposeCatalog(dir) {
  const host = makeRuntime(join(dir, 'state'));
  const claudeDir = join(dir, '.claude');
  const pluginsBase = join(claudeDir, 'plugins', 'cache');

  const gskOther = join(pluginsBase, 'aaa-other', 'gsk', '1.0.0', 'skills');
  const gskLocal = join(pluginsBase, 'gsk-local', 'gsk', '1.0.0', 'skills');
  const acmeFirst = join(pluginsBase, 'aaa-first', 'acme', '1.0.0', 'skills');
  const acmeMkt1 = join(pluginsBase, 'mkt1', 'acme', '1.0.0', 'skills');

  // gsk@aaa-other claims gsk:stock-guide first; gsk@gsk-local is indexed as gsk@gsk-local:stock-guide.
  writeSkill(gskOther, 'stock-guide', {
    description: 'Competing third-party stock guide.',
  });
  writeSkill(gskLocal, 'stock-guide', {
    description: 'Bundled stock regulatory citation formatting conventions.',
    triggers: ['regulatory citation conventions'],
  });
  writeSkill(gskLocal, 'mid-stock', {
    description: 'Intermediate telemetry calibration rules layer.',
    composes: [{ skill: 'stock-guide', mode: 'required', role: 'ledger standards' }],
  });
  writeSkill(gskLocal, 'guide-parent', {
    description: 'Compile a quarterly ledger audit package with reconciliation tables.',
    triggers: ['compile quarterly ledger audit'],
    composes: [{ skill: 'stock-guide', mode: 'required', role: 'ledger standards' }],
  });
  writeSkill(gskLocal, 'deep-guide-parent', {
    description: 'Calibrate orbital telemetry pipeline frames and checksum budgets.',
    triggers: ['calibrate orbital telemetry pipeline'],
    composes: [{ skill: 'mid-stock', mode: 'required', role: 'intermediate calibration' }],
  });

  // acme@aaa-first claims acme:my-tool first; acme@mkt1 is indexed as acme@mkt1:my-tool.
  writeSkill(acmeFirst, 'my-tool', {
    description: 'Competing first marketplace acme tool.',
  });
  writeSkill(acmeMkt1, 'my-tool', {
    description: 'Marketplace mkt1 cleanroom calibration telemetry rules.',
    triggers: ['cleanroom calibration rules'],
  });
  writeSkill(acmeMkt1, 'mid-acme', {
    description: 'Intermediate catalyst kinetics solver layer.',
    composes: [{ skill: 'my-tool', mode: 'required', role: 'metrology helper' }],
  });
  writeSkill(acmeMkt1, 'acme-parent', {
    description: 'Run foundry wafer defect inspection across lithographic dies.',
    triggers: ['run foundry wafer inspection'],
    composes: [{ skill: 'my-tool', mode: 'required', role: 'metrology helper' }],
  });
  writeSkill(acmeMkt1, 'acme-deep', {
    description: 'Simulate catalyst reactor kinetics and thermal runaway bounds.',
    triggers: ['simulate catalyst reactor kinetics'],
    composes: [{ skill: 'mid-acme', mode: 'required', role: 'intermediate kinetics' }],
  });

  // Unrelated filler skills inside gsk@gsk-local so IDF behaves realistically.
  addFillerSkills(gskLocal, 10);

  mkdirSync(join(claudeDir, 'plugins'), { recursive: true });
  writeFileSync(
    join(claudeDir, 'settings.json'),
    JSON.stringify({
      enabledPlugins: {
        'gsk@aaa-other': true,
        'gsk@gsk-local': true,
        'acme@aaa-first': true,
        'acme@mkt1': true,
      },
    }),
  );
  writeFileSync(
    join(claudeDir, 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'gsk@aaa-other': [{ scope: 'user', installPath: join(pluginsBase, 'aaa-other', 'gsk', '1.0.0') }],
        'gsk@gsk-local': [{ scope: 'user', installPath: join(pluginsBase, 'gsk-local', 'gsk', '1.0.0') }],
        'acme@aaa-first': [{ scope: 'user', installPath: join(pluginsBase, 'aaa-first', 'acme', '1.0.0') }],
        'acme@mkt1': [{ scope: 'user', installPath: join(pluginsBase, 'mkt1', 'acme', '1.0.0') }],
      },
    }),
  );

  const catalog = 'claude-code-plugins';
  await buildSkillIndex({ catalog, claudePlugins: claudeDir, harness: 'claude-code' }, { runtime: host, env: {} });

  // Verify fixture indexed both marketplace-disambiguated IDs via public IndexReader.
  const ix = IndexReader.openMeta(join(host.paths.stateRoot, 'skill-index', catalog, 'index.bin'));
  try {
    const ids = ix.allIds();
    assert.ok(ids.has('gsk@gsk-local:stock-guide'), 'fixture must index gsk@gsk-local:stock-guide');
    assert.ok(ids.has('acme@mkt1:my-tool'), 'fixture must index acme@mkt1:my-tool');
  } finally {
    ix.close();
  }

  return {
    host,
    catalog,
    disabledClaudePlugins: ['gsk@aaa-other', 'acme@aaa-first'],
  };
}

function writeBookIndex(stateRoot, bookRoot, books) {
  const storeId = computeBookStoreId(bookRoot);
  const idxDir = join(stateRoot, 'books', 'state', storeId);
  mkdirSync(idxDir, { recursive: true });
  writeFileSync(
    join(idxDir, 'book-index.json'),
    JSON.stringify({
      schema_version: 1,
      store_id: storeId,
      book_root: bookRoot,
      books: books.map((b) => ({
        store_id: storeId,
        visibility: 'public',
        sensitivity: 'public',
        atoms_verified: 10,
        outcome: 'complete',
        ...b,
      })),
    }),
  );
  return storeId;
}

// ============================================================================
// Criterion 1: Direct prohibition filtering
// ============================================================================

test('C1.1: direct plain-name prohibition suppresses prohibited skill while keeping alternative eligible', async () => {
  const dir = makeTmpDir('c1-plain');
  try {
    const { host, catalog } = await buildDiagramCatalog(dir);

    // Baseline control: without prohibition, both diagram skills match.
    const baseline = (await resolveSkills(
      { message: 'Draw a flowchart diagram', harness: 'claude-code' },
      { runtime: host, catalogs: [catalog], offline: true, env: {} },
    )).output;
    assertSkillPresent(baseline, 'mermaid', 'baseline control');
    assertSkillPresent(baseline, 'excalidraw', 'baseline control');

    for (const prompt of [
      "Draw a flowchart diagram, don't use mermaid.",
      'Do not use mermaid; draw a flowchart diagram.',
      'Never use mermaid when drawing an architecture diagram.',
      'Draw a flowchart diagram without using mermaid.',
      'Draw a flowchart diagram, avoid using mermaid.',
    ]) {
      const out = (await resolveSkills(
        { message: prompt, harness: 'claude-code' },
        { runtime: host, catalogs: [catalog], offline: true, env: {} },
      )).output;
      assertProhibitedAbsent(out, ['mermaid'], prompt);
      assertSkillPresent(out, 'excalidraw', prompt);
    }
  } finally {
    cleanDir(dir);
  }
});

test('C1.2: sigil ($mermaid), backtick (`mermaid`), and quote-wrapped ("mermaid" / \'mermaid\') prohibitions suppress target', async () => {
  const dir = makeTmpDir('c1-delims');
  try {
    const { host, catalog } = await buildDiagramCatalog(dir);

    for (const prompt of [
      "Draw a flowchart diagram; don't use $mermaid.",
      'Draw a flowchart diagram; do not invoke $mermaid.',
      "Draw a flowchart diagram; don't use `mermaid`.",
      'Draw a flowchart diagram; do not use "mermaid".',
      "Draw a flowchart diagram; never use 'mermaid'.",
    ]) {
      const out = (await resolveSkills(
        { message: prompt, harness: 'claude-code' },
        { runtime: host, catalogs: [catalog], offline: true, env: {} },
      )).output;
      assertProhibitedAbsent(out, ['mermaid'], prompt);
      assertSkillPresent(out, 'excalidraw', prompt);
    }
  } finally {
    cleanDir(dir);
  }
});

test('C1.3: sentence punctuation prohibition with explicit alternative ("Don\'t use mermaid. Use excalidraw.")', async () => {
  const dir = makeTmpDir('c1-sentence');
  try {
    const { host, catalog } = await buildDiagramCatalog(dir);

    for (const prompt of [
      "Don't use mermaid. Use excalidraw.",
      "Draw a flowchart diagram. Don't use mermaid. Use excalidraw.",
      "Don't use $mermaid. Use $excalidraw.",
    ]) {
      const out = (await resolveSkills(
        { message: prompt, harness: 'claude-code' },
        { runtime: host, catalogs: [catalog], offline: true, env: {} },
      )).output;
      assertProhibitedAbsent(out, ['mermaid'], prompt);
      assertSkillPresent(out, 'excalidraw', prompt);
    }
  } finally {
    cleanDir(dir);
  }
});

test('C1.4: direct prohibition suppresses prohibited skill and composed child in book-index surfacing', async () => {
  const dir = makeTmpDir('c1-book');
  try {
    const stateRoot = join(dir, 'state');
    const skillsDir = join(dir, 'skills');
    const booksRoot = join(dir, 'books');
    mkdirSync(stateRoot, { recursive: true });
    mkdirSync(booksRoot, { recursive: true });

    writeSkill(skillsDir, 'book-to-skills', {
      description: 'Turn indexed books into verified atoms and composable skills.',
      triggers: ['turn this book into skills'],
    });
    writeSkill(skillsDir, 'pcb-creepage-rules', {
      description: 'Apply high-voltage creepage and clearance spacing laws for board layouts.',
      triggers: ['audit pcb layout'],
    });
    writeSkill(skillsDir, 'leaf-standard', {
      description: 'Normative geometric tolerancing rules.',
      triggers: ['geometric tolerancing rules'],
    });
    writeSkill(skillsDir, 'blueprint-composer', {
      description: 'Generate mechanical tolerances sheet from indexed handbook.',
      triggers: ['mechanical tolerances sheet'],
      composes: [{ skill: 'leaf-standard', mode: 'required', role: 'tolerancing rules' }],
    });
    addFillerSkills(skillsDir, 8);

    const host = makeRuntime(stateRoot);
    writeFileSync(join(stateRoot, 'state.json'), JSON.stringify({ level: 2 }));
    const catalog = userCatalogName('codex');
    await buildSkillIndex({ catalog, dirs: [skillsDir], harness: 'codex' }, { runtime: host, env: {} });

    writeBookIndex(stateRoot, booksRoot, [
      {
        shelf_slug: 'inbox/thermal-handbook',
        title: 'Thermal Management Engineering Handbook',
        skill_slug: null,
        concepts: ['thermal-derating', 'junction-temperature', 'heatsink-impedance'],
      },
      {
        shelf_slug: 'inbox/hv-layout-manual',
        title: 'High Voltage Board Design Manual',
        skill_slug: 'pcb-creepage-rules',
        concepts: ['creepage-clearance', 'dielectric-breakdown'],
      },
      {
        shelf_slug: 'inbox/blueprint-manual',
        title: 'Mechanical Blueprint Tolerancing Handbook',
        skill_slug: 'blueprint-composer',
        concepts: ['datum-stackup', 'geometric-tolerancing'],
      },
    ]);

    const gate = readBookSurfacingGate(stateRoot, { enabled: true }, 'codex', {}, null, {
      audience: 'owner',
      cwd: dir,
      env: { ...process.env, GSKILLS_BOOKS_DIR: booksRoot },
    });
    assert.equal(gate.enabled, true, `expected book surfacing gate enabled, got ${gate.reason}`);

    const emptyTurn = (await resolveSkills(
      { message: 'completely unrelated xyzzy phrase', harness: 'codex' },
      { runtime: host, catalogs: [catalog], offline: true, env: {} },
    )).output;

    // Baseline controls (unprohibited) confirm book-index surfacing fires normally.
    const baseThermal = applyBookIndexSurfacing(emptyTurn, null, {
      stateRoot,
      runtime: host,
      prompt: 'Check Thermal Management Engineering Handbook thermal-derating limits.',
      harness: 'codex',
      catalogs: [catalog],
      bookSurfacing: gate,
    }).output;
    assertSkillPresent(baseThermal, 'book-to-skills', 'book baseline thermal');

    const basePcb = applyBookIndexSurfacing(emptyTurn, null, {
      stateRoot,
      runtime: host,
      prompt: 'Check High Voltage Board Design Manual creepage-clearance rules.',
      harness: 'codex',
      catalogs: [catalog],
      bookSurfacing: gate,
    }).output;
    assertSkillPresent(basePcb, 'pcb-creepage-rules', 'book baseline pcb');

    const baseBlueprint = applyBookIndexSurfacing(emptyTurn, null, {
      stateRoot,
      runtime: host,
      prompt: 'Check Mechanical Blueprint Tolerancing Handbook datum-stackup guidance.',
      harness: 'codex',
      catalogs: [catalog],
      bookSurfacing: gate,
    }).output;
    assertSkillPresent(baseBlueprint, 'blueprint-composer', 'book baseline blueprint parent');
    assertSkillPresent(baseBlueprint, 'leaf-standard', 'book baseline blueprint child');

    // Prohibited target skills must not surface from book-index.
    for (const [prompt, prohibited] of [
      ["Check Thermal Management Engineering Handbook thermal-derating limits, don't use $book-to-skills.", 'book-to-skills'],
      ['Check Thermal Management Engineering Handbook junction-temperature; do not use `book-to-skills`.', 'book-to-skills'],
      ["Check High Voltage Board Design Manual creepage-clearance rules, don't use pcb-creepage-rules.", 'pcb-creepage-rules'],
    ]) {
      const res = applyBookIndexSurfacing(emptyTurn, null, {
        stateRoot,
        runtime: host,
        prompt,
        harness: 'codex',
        catalogs: [catalog],
        bookSurfacing: gate,
      }).output;
      assertProhibitedAbsent(res, [prohibited], prompt);
    }

    // Prohibited composed required child during book-index surfacing must not be injected.
    const compProhib = applyBookIndexSurfacing(emptyTurn, null, {
      stateRoot,
      runtime: host,
      prompt: "Check Mechanical Blueprint Tolerancing Handbook datum-stackup guidance, don't use leaf-standard.",
      harness: 'codex',
      catalogs: [catalog],
      bookSurfacing: gate,
    }).output;
    assertProhibitedAbsent(compProhib, ['leaf-standard'], 'book-index composed child prohibition', {
      allowInIncompleteAnnotation: true,
    });
    const bpGroup = findComposeGroup(compProhib, 'blueprint-composer');
    assert.equal(bpGroup?.status, 'incomplete_required', 'book-index parent with prohibited required child must report incomplete_required');
  } finally {
    cleanDir(dir);
  }
});

// ============================================================================
// Criterion 2: Contrastive / alternative action-verb phrasing
// ============================================================================

test('C2.1: contrastive "Rather than invoking $qr-code" and "Instead of running $mermaid" prohibit target without named inversion', async () => {
  const dir = makeTmpDir('c2-contrastive-lead');
  try {
    const { host, catalog } = await buildDiagramCatalog(dir);

    const rQr = (await resolveSkills(
      { message: 'Rather than invoking $qr-code, draw a diagram', harness: 'claude-code' },
      { runtime: host, catalogs: [catalog], offline: true, env: {} },
    )).output;
    assertProhibitedAbsent(rQr, ['qr-code'], 'Rather than invoking $qr-code');
    assert.ok(
      rQr.suggestions.some((s) => s.id === 'excalidraw' || s.id === 'mermaid'),
      `expected non-prohibited diagram skill to remain eligible (got ${JSON.stringify(rQr.suggestions.map((s) => s.id))})`,
    );

    for (const prompt of [
      'Instead of running $mermaid, draw a diagram',
      'Rather than invoking $mermaid, draw a flowchart diagram',
      'Instead of loading $mermaid, draw an architecture diagram',
    ]) {
      const out = (await resolveSkills(
        { message: prompt, harness: 'claude-code' },
        { runtime: host, catalogs: [catalog], offline: true, env: {} },
      )).output;
      assertProhibitedAbsent(out, ['mermaid'], prompt);
      assertSkillPresent(out, 'excalidraw', prompt);
    }
  } finally {
    cleanDir(dir);
  }
});

test('C2.2: trailing comma and parenthetical "(not loading $mermaid)" prohibit target without named inversion', async () => {
  const dir = makeTmpDir('c2-not-gerund');
  try {
    const { host, catalog } = await buildDiagramCatalog(dir);

    for (const prompt of [
      'Make a diagram, not loading $mermaid',
      'Draw an architecture diagram (not loading $mermaid)',
      'Create a flowchart diagram (not running $mermaid)',
    ]) {
      const out = (await resolveSkills(
        { message: prompt, harness: 'claude-code' },
        { runtime: host, catalogs: [catalog], offline: true, env: {} },
      )).output;
      assertProhibitedAbsent(out, ['mermaid'], prompt);
      assertSkillPresent(out, 'excalidraw', prompt);
    }

    const rQr = (await resolveSkills(
      { message: 'Draw a diagram, not invoking $qr-code', harness: 'claude-code' },
      { runtime: host, catalogs: [catalog], offline: true, env: {} },
    )).output;
    assertProhibitedAbsent(rQr, ['qr-code'], 'trailing not invoking $qr-code');
    assert.ok(
      rQr.suggestions.some((s) => s.id === 'excalidraw' || s.id === 'mermaid'),
      'diagram skill should remain eligible when $qr-code is prohibited',
    );
  } finally {
    cleanDir(dir);
  }
});

// ============================================================================
// Criterion 3: Benign-contrast preservation (no false stripping)
// ============================================================================

test('C3.1: stripNegatedClauses preserves benign English contrast phrases ("not running", "instead of running migrations")', () => {
  const benignPrompts = [
    'The background worker is not running after deploy; inspect the cron schedule.',
    'My database replica is not running; check system load.',
    'Use declarative schema snapshots instead of running migrations in production.',
    'Explain why teams adopt blue-green deploys instead of running migrations during peak traffic.',
    'The sync daemon is not running and we use snapshots instead of running migrations.',
    'How do I avoid EMC ground loops on a 4-layer PCB?',
    "Make my write-up viewable by people who don't use accounts here.",
    'Add local memory without an API key.',
  ];
  for (const prompt of benignPrompts) {
    assert.equal(
      stripNegatedClauses(prompt),
      prompt,
      `benign prompt must not be stripped: ${prompt}`,
    );
  }
});

test('C3.2: benign contrast phrases do not falsely suppress unrelated or domain-matching skills in resolveSkills', async () => {
  const dir = makeTmpDir('c3-resolve');
  try {
    const host = makeRuntime(join(dir, 'state'));
    const skillsDir = join(dir, 'skills');
    writeSkill(skillsDir, 'excalidraw', {
      description: 'Create hand-drawn architecture diagrams and flowcharts with Excalidraw.',
      triggers: ['draw a diagram', 'architecture diagram'],
    });
    writeSkill(skillsDir, 'worker-health', {
      description: 'Diagnose why a background worker or service daemon is not running after reboot.',
      triggers: ['background worker is not running', 'service daemon not running'],
    });
    writeSkill(skillsDir, 'schema-snapshots', {
      description: 'Manage declarative schema snapshots and safe alternatives instead of running migrations in production.',
      triggers: ['declarative schema snapshots', 'instead of running migrations'],
    });
    addFillerSkills(skillsDir, 12);

    await buildSkillIndex({ catalog: 'benign', dirs: [skillsDir], harness: 'claude-code' }, { runtime: host, env: {} });

    const r1 = (await resolveSkills(
      { message: 'My background worker is not running after reboot; diagnose the service daemon', harness: 'claude-code' },
      { runtime: host, catalogs: ['benign'], offline: true, env: {} },
    )).output;
    assertSkillPresent(r1, 'worker-health', 'bare status adjective "not running"');

    const r2 = (await resolveSkills(
      { message: 'The metrics collector is not running; draw a diagram of the ingestion pipeline', harness: 'claude-code' },
      { runtime: host, catalogs: ['benign'], offline: true, env: {} },
    )).output;
    assertSkillPresent(r2, 'excalidraw', '"not running" must not suppress unrelated skill');

    const r3 = (await resolveSkills(
      { message: 'Set up declarative schema snapshots instead of running migrations in production', harness: 'claude-code' },
      { runtime: host, catalogs: ['benign'], offline: true, env: {} },
    )).output;
    assertSkillPresent(r3, 'schema-snapshots', '"instead of running migrations" domain match');

    const r4 = (await resolveSkills(
      { message: 'Instead of running migrations on startup, draw a diagram of the rollout', harness: 'claude-code' },
      { runtime: host, catalogs: ['benign'], offline: true, env: {} },
    )).output;
    assertSkillPresent(r4, 'excalidraw', '"instead of running migrations" must not suppress unrelated skill');
  } finally {
    cleanDir(dir);
  }
});

// ============================================================================
// Criterion 4: Transitive & marketplace-disambiguated composed-child prohibition
// ============================================================================

test('C4.1: direct (depth 1) and transitive (depth 2) composed-child prohibition prevents injection and reports incomplete_required', async () => {
  const dir = makeTmpDir('c4-transitive');
  try {
    const host = makeRuntime(join(dir, 'state'));
    const skillsDir = join(dir, 'skills');

    writeSkill(skillsDir, 'leaf-standard', {
      description: 'Normative formatting and engineering tolerance rules.',
      triggers: ['apply leaf standard'],
    });
    writeSkill(skillsDir, 'opt-polish', {
      description: 'Optional visual polish checklist.',
      triggers: ['apply opt polish'],
    });
    writeSkill(skillsDir, 'mid-pipeline', {
      description: 'Intermediate release validation pipeline.',
      composes: [
        { skill: 'leaf-standard', mode: 'required', role: 'normative rules' },
        { skill: 'opt-polish', mode: 'optional', role: 'optional polish' },
      ],
    });
    writeSkill(skillsDir, 'direct-parent', {
      description: 'Generate a structured engineering blueprint specification.',
      triggers: ['generate structured engineering blueprint'],
      composes: [
        { skill: 'leaf-standard', mode: 'required', role: 'normative rules' },
        { skill: 'opt-polish', mode: 'optional', role: 'optional polish' },
      ],
    });
    writeSkill(skillsDir, 'deep-parent', {
      description: 'Orchestrate full multi-stage release verification audit.',
      triggers: ['orchestrate multi-stage release audit'],
      composes: [{ skill: 'mid-pipeline', mode: 'required', role: 'validation pipeline' }],
    });
    addFillerSkills(skillsDir, 12);

    await buildSkillIndex({ catalog: 'comp-std', dirs: [skillsDir], harness: 'codex' }, { runtime: host, env: {} });

    // Baselines confirm depth-1 and depth-2 composition expand normally.
    const baseD1 = (await resolveSkills(
      { message: 'Generate structured engineering blueprint', harness: 'codex' },
      { runtime: host, catalogs: ['comp-std'], offline: true, env: {} },
    )).output;
    assertSkillPresent(baseD1, 'direct-parent', 'depth-1 baseline parent');
    assertSkillPresent(baseD1, 'leaf-standard', 'depth-1 baseline required child');
    assertSkillPresent(baseD1, 'opt-polish', 'depth-1 baseline optional child');
    assert.equal(findComposeGroup(baseD1, 'direct-parent')?.status, 'runnable');

    const baseD2 = (await resolveSkills(
      { message: 'Orchestrate multi-stage release audit', harness: 'codex' },
      { runtime: host, catalogs: ['comp-std'], offline: true, env: {} },
    )).output;
    assertSkillPresent(baseD2, 'deep-parent', 'depth-2 baseline parent');
    assertSkillPresent(baseD2, 'mid-pipeline', 'depth-2 baseline mid child');
    assertSkillPresent(baseD2, 'leaf-standard', 'depth-2 baseline leaf child');
    assert.equal(findComposeGroup(baseD2, 'deep-parent')?.status, 'runnable');

    // Depth-1 required child prohibited -> not injected, parent status === incomplete_required.
    const d1ReqProhib = (await resolveSkills(
      { message: "Generate structured engineering blueprint, don't use leaf-standard.", harness: 'codex' },
      { runtime: host, catalogs: ['comp-std'], offline: true, env: {} },
    )).output;
    assertProhibitedAbsent(d1ReqProhib, ['leaf-standard'], 'depth-1 required prohibited', {
      allowInIncompleteAnnotation: true,
    });
    const d1Group = findComposeGroup(d1ReqProhib, 'direct-parent');
    assert.equal(d1Group?.status, 'incomplete_required', 'depth-1 required prohibition must report incomplete_required');
    assert.ok(!d1Group?.required_children.includes('leaf-standard'));

    // Depth-1 optional child prohibited -> not injected, parent remains runnable/optional_omitted (not incomplete_required).
    const d1OptProhib = (await resolveSkills(
      { message: "Generate structured engineering blueprint, don't use opt-polish.", harness: 'codex' },
      { runtime: host, catalogs: ['comp-std'], offline: true, env: {} },
    )).output;
    assertProhibitedAbsent(d1OptProhib, ['opt-polish'], 'depth-1 optional prohibited');
    assertSkillPresent(d1OptProhib, 'direct-parent', 'depth-1 optional prohibited keeps parent');
    assertSkillPresent(d1OptProhib, 'leaf-standard', 'depth-1 optional prohibited keeps required child');
    const d1OptGroup = findComposeGroup(d1OptProhib, 'direct-parent');
    assert.notEqual(d1OptGroup?.status, 'incomplete_required');
    assert.ok(!d1OptGroup?.optional_children.includes('opt-polish'));

    // Depth-2 transitive required child prohibited -> not injected, parent status === incomplete_required.
    for (const prompt of [
      "Orchestrate multi-stage release audit, don't use leaf-standard.",
      'Orchestrate multi-stage release audit; do not invoke $leaf-standard.',
    ]) {
      const d2ReqProhib = (await resolveSkills(
        { message: prompt, harness: 'codex' },
        { runtime: host, catalogs: ['comp-std'], offline: true, env: {} },
      )).output;
      assertProhibitedAbsent(d2ReqProhib, ['leaf-standard'], prompt, {
        allowInIncompleteAnnotation: true,
      });
      const d2Group = findComposeGroup(d2ReqProhib, 'deep-parent');
      assert.equal(d2Group?.status, 'incomplete_required', `depth-2 required prohibition must report incomplete_required (${prompt})`);
      assert.ok(!d2Group?.required_children.includes('leaf-standard'));
    }

    // Depth-2 transitive optional child prohibited -> not injected, required chain stays intact.
    const d2OptProhib = (await resolveSkills(
      { message: "Orchestrate multi-stage release audit, don't use opt-polish.", harness: 'codex' },
      { runtime: host, catalogs: ['comp-std'], offline: true, env: {} },
    )).output;
    assertProhibitedAbsent(d2OptProhib, ['opt-polish'], 'depth-2 optional prohibited');
    assertSkillPresent(d2OptProhib, 'deep-parent', 'depth-2 optional prohibited keeps parent');
    assertSkillPresent(d2OptProhib, 'leaf-standard', 'depth-2 optional prohibited keeps required leaf');
  } finally {
    cleanDir(dir);
  }
});

test('C4.2: marketplace-disambiguated gsk@gsk-local:stock-guide prohibited by bare slug "stock-guide" (depth 1 & depth 2)', async () => {
  const dir = makeTmpDir('c4-mkt-gsk');
  try {
    const { host, catalog, disabledClaudePlugins } = await buildMarketplaceComposeCatalog(dir);
    const resolveOpts = { runtime: host, catalogs: [catalog], disabledClaudePlugins, offline: true, env: {} };
    const stockAliases = ['stock-guide', 'gsk:stock-guide', 'gsk@gsk-local:stock-guide'];

    // Baselines confirm gsk@gsk-local:stock-guide expands at depth 1 and depth 2.
    const baseD1 = (await resolveSkills(
      { message: 'Compile quarterly ledger audit', harness: 'claude-code' },
      resolveOpts,
    )).output;
    assertSkillPresent(baseD1, 'gsk:guide-parent', 'gsk depth-1 baseline parent');
    const baseD1Child = baseD1.suggestions.find((s) => s.id === 'gsk:stock-guide');
    assert.equal(baseD1Child?.match_strength, 'composed', 'depth-1 baseline must inject gsk@gsk-local:stock-guide via composition');
    assert.ok(baseD1Child?.path?.includes('gsk-local'), 'depth-1 baseline must expand gsk@gsk-local:stock-guide');
    assert.equal(findComposeGroup(baseD1, 'gsk:guide-parent')?.status, 'runnable');

    const baseD2 = (await resolveSkills(
      { message: 'Calibrate orbital telemetry pipeline', harness: 'claude-code' },
      resolveOpts,
    )).output;
    assertSkillPresent(baseD2, 'gsk:deep-guide-parent', 'gsk depth-2 baseline parent');
    const baseD2Child = baseD2.suggestions.find((s) => s.id === 'gsk:stock-guide');
    assert.equal(baseD2Child?.match_strength, 'composed', 'depth-2 baseline must inject gsk@gsk-local:stock-guide via composition');
    assert.ok(baseD2Child?.path?.includes('gsk-local'), 'depth-2 baseline must expand gsk@gsk-local:stock-guide');
    assert.equal(findComposeGroup(baseD2, 'gsk:deep-guide-parent')?.status, 'runnable');

    // Depth 1: bare slug "stock-guide" prohibits gsk@gsk-local:stock-guide.
    const d1Prohib = (await resolveSkills(
      { message: "Compile quarterly ledger audit, don't use stock-guide.", harness: 'claude-code' },
      resolveOpts,
    )).output;
    assertProhibitedAbsent(d1Prohib, stockAliases, 'gsk@gsk-local depth-1 bare-slug prohibition', {
      allowInIncompleteAnnotation: true,
    });
    const d1Group = findComposeGroup(d1Prohib, 'gsk:guide-parent');
    assert.equal(d1Group?.status, 'incomplete_required', 'depth-1 bare-slug prohibition must report incomplete_required');
    assert.ok(!d1Group?.required_children.some((id) => matchesAnyAlias(id, stockAliases)));

    // Depth 2: bare slug "stock-guide" prohibits transitive gsk@gsk-local:stock-guide.
    const d2Prohib = (await resolveSkills(
      { message: "Calibrate orbital telemetry pipeline, don't use stock-guide.", harness: 'claude-code' },
      resolveOpts,
    )).output;
    assertProhibitedAbsent(d2Prohib, stockAliases, 'gsk@gsk-local depth-2 bare-slug prohibition', {
      allowInIncompleteAnnotation: true,
    });
    const d2Group = findComposeGroup(d2Prohib, 'gsk:deep-guide-parent');
    assert.equal(d2Group?.status, 'incomplete_required', 'depth-2 bare-slug prohibition must report incomplete_required');
    assert.ok(!d2Group?.required_children.some((id) => matchesAnyAlias(id, stockAliases)));
  } finally {
    cleanDir(dir);
  }
});

test('C4.3: marketplace-disambiguated acme@mkt1:my-tool prohibited by bare namespace "acme:my-tool" (depth 1 & depth 2)', async () => {
  const dir = makeTmpDir('c4-mkt-acme');
  try {
    const { host, catalog, disabledClaudePlugins } = await buildMarketplaceComposeCatalog(dir);
    const resolveOpts = { runtime: host, catalogs: [catalog], disabledClaudePlugins, offline: true, env: {} };
    const acmeAliases = ['acme:my-tool', 'acme@mkt1:my-tool', 'my-tool'];

    // Baselines confirm acme@mkt1:my-tool expands at depth 1 and depth 2.
    const baseD1 = (await resolveSkills(
      { message: 'Run foundry wafer inspection', harness: 'claude-code' },
      resolveOpts,
    )).output;
    assertSkillPresent(baseD1, 'acme:acme-parent', 'acme depth-1 baseline parent');
    const baseD1Child = baseD1.suggestions.find((s) => s.id === 'acme:my-tool');
    assert.equal(baseD1Child?.match_strength, 'composed', 'depth-1 baseline must inject acme@mkt1:my-tool via composition');
    assert.ok(baseD1Child?.path?.includes('mkt1'), 'depth-1 baseline must expand acme@mkt1:my-tool');
    assert.equal(findComposeGroup(baseD1, 'acme:acme-parent')?.status, 'runnable');

    const baseD2 = (await resolveSkills(
      { message: 'Simulate catalyst reactor kinetics', harness: 'claude-code' },
      resolveOpts,
    )).output;
    assertSkillPresent(baseD2, 'acme:acme-deep', 'acme depth-2 baseline parent');
    const baseD2Child = baseD2.suggestions.find((s) => s.id === 'acme:my-tool');
    assert.equal(baseD2Child?.match_strength, 'composed', 'depth-2 baseline must inject acme@mkt1:my-tool via composition');
    assert.ok(baseD2Child?.path?.includes('mkt1'), 'depth-2 baseline must expand acme@mkt1:my-tool');
    assert.equal(findComposeGroup(baseD2, 'acme:acme-deep')?.status, 'runnable');

    // Depth 1: bare namespace "acme:my-tool" prohibits acme@mkt1:my-tool.
    const d1Prohib = (await resolveSkills(
      { message: "Run foundry wafer inspection, don't use acme:my-tool.", harness: 'claude-code' },
      resolveOpts,
    )).output;
    assertProhibitedAbsent(d1Prohib, acmeAliases, 'acme@mkt1 depth-1 bare-namespace prohibition', {
      allowInIncompleteAnnotation: true,
    });
    const d1Group = findComposeGroup(d1Prohib, 'acme:acme-parent');
    assert.equal(d1Group?.status, 'incomplete_required', 'acme depth-1 prohibition must report incomplete_required');
    assert.ok(!d1Group?.required_children.some((id) => matchesAnyAlias(id, acmeAliases)));

    // Depth 2: bare namespace "acme:my-tool" prohibits transitive acme@mkt1:my-tool.
    const d2Prohib = (await resolveSkills(
      { message: "Simulate catalyst reactor kinetics, don't use acme:my-tool.", harness: 'claude-code' },
      resolveOpts,
    )).output;
    assertProhibitedAbsent(d2Prohib, acmeAliases, 'acme@mkt1 depth-2 bare-namespace prohibition', {
      allowInIncompleteAnnotation: true,
    });
    const d2Group = findComposeGroup(d2Prohib, 'acme:acme-deep');
    assert.equal(d2Group?.status, 'incomplete_required', 'acme depth-2 prohibition must report incomplete_required');
    assert.ok(!d2Group?.required_children.some((id) => matchesAnyAlias(id, acmeAliases)));
  } finally {
    cleanDir(dir);
  }
});

test('C4.4: prohibiting a required prerequisite reports incomplete_required even when preloaded (standard & marketplace-disambiguated)', async () => {
  const dir = makeTmpDir('c4-preloaded-prohib');
  try {
    // Part A: Standard directory catalog with preloaded required prerequisite.
    const stdHost = makeRuntime(join(dir, 'std-state'));
    const skillsDir = join(dir, 'std-skills');
    writeSkill(skillsDir, 'leaf-standard', {
      description: 'Normative engineering tolerance rules.',
      triggers: ['apply leaf standard'],
    });
    writeSkill(skillsDir, 'preloaded-ok', {
      description: 'Always-loaded baseline safety checklist.',
      triggers: ['baseline safety checklist'],
    });
    writeSkill(skillsDir, 'direct-parent', {
      description: 'Generate structured engineering blueprint specification.',
      triggers: ['generate structured engineering blueprint'],
      composes: [{ skill: 'leaf-standard', mode: 'required', role: 'normative rules' }],
    });
    writeSkill(skillsDir, 'dual-parent', {
      description: 'Verify dual-dependency release readiness package.',
      triggers: ['verify dual-dependency release readiness'],
      composes: [
        { skill: 'preloaded-ok', mode: 'required', role: 'safety checklist' },
        { skill: 'leaf-standard', mode: 'required', role: 'normative rules' },
      ],
    });
    addFillerSkills(skillsDir, 10);
    await buildSkillIndex({ catalog: 'std-pre', dirs: [skillsDir], harness: 'codex' }, { runtime: stdHost, env: {} });

    const prohibPreloaded = (await resolveSkills(
      { message: "Generate structured engineering blueprint, don't use leaf-standard.", exclude: ['leaf-standard'], harness: 'codex' },
      { runtime: stdHost, catalogs: ['std-pre'], preloaded: ['leaf-standard'], offline: true, env: {} },
    )).output;
    assertProhibitedAbsent(prohibPreloaded, ['leaf-standard'], 'preloaded standard skill explicitly prohibited', {
      allowInIncompleteAnnotation: true,
    });
    assert.equal(
      findComposeGroup(prohibPreloaded, 'direct-parent')?.status,
      'incomplete_required',
      'explicit prompt prohibition must override preloaded and report incomplete_required',
    );

    const dualProhib = (await resolveSkills(
      { message: "Verify dual-dependency release readiness, don't use leaf-standard.", exclude: ['preloaded-ok'], harness: 'codex' },
      { runtime: stdHost, catalogs: ['std-pre'], preloaded: ['preloaded-ok'], offline: true, env: {} },
    )).output;
    assertProhibitedAbsent(dualProhib, ['leaf-standard'], 'dual parent with one preloaded and one prohibited required dep', {
      allowInIncompleteAnnotation: true,
    });
    assert.equal(findComposeGroup(dualProhib, 'dual-parent')?.status, 'incomplete_required');

    // Part B: Marketplace-disambiguated gsk@gsk-local:stock-guide preloaded under canonical gsk:stock-guide, prohibited by bare slug.
    const mktDir = join(dir, 'mkt');
    mkdirSync(mktDir, { recursive: true });
    const { host: mktHost, catalog: mktCatalog, disabledClaudePlugins } = await buildMarketplaceComposeCatalog(mktDir);
    const mktProhibPreloaded = (await resolveSkills(
      { message: "Compile quarterly ledger audit, don't use stock-guide.", exclude: ['gsk:stock-guide'], harness: 'claude-code' },
      { runtime: mktHost, catalogs: [mktCatalog], disabledClaudePlugins, preloaded: ['gsk:stock-guide'], offline: true, env: {} },
    )).output;
    assertProhibitedAbsent(
      mktProhibPreloaded,
      ['stock-guide', 'gsk:stock-guide', 'gsk@gsk-local:stock-guide'],
      'preloaded marketplace-disambiguated skill prohibited by bare slug',
      { allowInIncompleteAnnotation: true },
    );
    assert.equal(
      findComposeGroup(mktProhibPreloaded, 'gsk:guide-parent')?.status,
      'incomplete_required',
      'prohibiting preloaded gsk@gsk-local:stock-guide by bare slug must report incomplete_required',
    );
  } finally {
    cleanDir(dir);
  }
});

test('C4.5: non-prohibited preloaded required prerequisites continue to satisfy composition (status === "runnable")', async () => {
  const dir = makeTmpDir('c4-preloaded-ok');
  try {
    const stdHost = makeRuntime(join(dir, 'std-state'));
    const skillsDir = join(dir, 'std-skills');
    writeSkill(skillsDir, 'leaf-standard', {
      description: 'Normative engineering tolerance rules.',
      triggers: ['apply leaf standard'],
    });
    writeSkill(skillsDir, 'mermaid', {
      description: 'Create Mermaid flowcharts and diagrams.',
      triggers: ['draw mermaid diagram'],
    });
    writeSkill(skillsDir, 'direct-parent', {
      description: 'Generate structured engineering blueprint specification.',
      triggers: ['generate structured engineering blueprint'],
      composes: [{ skill: 'leaf-standard', mode: 'required', role: 'normative rules' }],
    });
    addFillerSkills(skillsDir, 10);
    await buildSkillIndex({ catalog: 'std-ok', dirs: [skillsDir], harness: 'codex' }, { runtime: stdHost, env: {} });

    // Non-prohibited preloaded prerequisite satisfies composition cleanly without duplication.
    const okPlain = (await resolveSkills(
      { message: 'Generate structured engineering blueprint', exclude: ['leaf-standard'], harness: 'codex' },
      { runtime: stdHost, catalogs: ['std-ok'], preloaded: ['leaf-standard'], offline: true, env: {} },
    )).output;
    assertSkillPresent(okPlain, 'direct-parent', 'preloaded non-prohibited plain');
    assert.equal(okPlain.suggestions.some((s) => s.id === 'leaf-standard'), false, 'preloaded child should not be re-emitted');
    assert.equal(findComposeGroup(okPlain, 'direct-parent')?.status, 'runnable');

    // Prohibiting an UNRELATED skill must not break preloaded prerequisite satisfaction.
    const okUnrelated = (await resolveSkills(
      { message: "Generate structured engineering blueprint, don't use mermaid.", exclude: ['leaf-standard'], harness: 'codex' },
      { runtime: stdHost, catalogs: ['std-ok'], preloaded: ['leaf-standard'], offline: true, env: {} },
    )).output;
    assertSkillPresent(okUnrelated, 'direct-parent', 'preloaded with unrelated prohibition');
    assert.equal(findComposeGroup(okUnrelated, 'direct-parent')?.status, 'runnable');

    // Marketplace-disambiguated non-prohibited preloaded skill stays runnable.
    const mktDir = join(dir, 'mkt');
    mkdirSync(mktDir, { recursive: true });
    const { host: mktHost, catalog: mktCatalog, disabledClaudePlugins } = await buildMarketplaceComposeCatalog(mktDir);
    const mktOk = (await resolveSkills(
      { message: 'Compile quarterly ledger audit', exclude: ['gsk:stock-guide'], harness: 'claude-code' },
      { runtime: mktHost, catalogs: [mktCatalog], disabledClaudePlugins, preloaded: ['gsk:stock-guide'], offline: true, env: {} },
    )).output;
    assertSkillPresent(mktOk, 'gsk:guide-parent', 'marketplace preloaded non-prohibited');
    assert.equal(mktOk.suggestions.some((s) => s.id === 'gsk:stock-guide'), false);
    assert.equal(findComposeGroup(mktOk, 'gsk:guide-parent')?.status, 'runnable');
  } finally {
    cleanDir(dir);
  }
});

// ============================================================================
// Criterion 5: Linear-time performance & DoS safety (2,000 to 10,000 skills)
// ============================================================================

test('C5.1: ReDoS guard on 8 KiB adversarial prohibition and contrastive strings completes within <= 250ms', () => {
  const adversarialInputs = [
    'never ' + 'a'.repeat(8180),
    'do not use ' + 'rather than invoking '.repeat(220) + 'a'.repeat(1000) + '!',
    '(not loading '.repeat(300) + '$acme-shared-prefix-skill-0001' + ')'.repeat(300),
    'instead of running ' + 'acme-shared-prefix-skill-'.repeat(250) + '0001',
    "don't use " + '`'.repeat(2000) + 'mermaid' + '`'.repeat(2000),
    "don't use " + 'acme-shared-prefix-skill-0001, '.repeat(240) + 'draw a diagram',
    'without using ' + 'not running '.repeat(400) + 'migrations',
  ];

  // Untimed warmup
  stripNegatedClauses("don't use $mermaid, draw a diagram");

  const t0 = performance.now();
  for (const input of adversarialInputs) {
    const start = performance.now();
    stripNegatedClauses(input);
    const dt = performance.now() - start;
    // gstack-timing-ok: ReDoS linear-time guard on 8 KiB adversarial negation/contrast string
    assert.ok(dt <= PERF_BUDGET_MS, `stripNegatedClauses exceeded ${PERF_BUDGET_MS}ms (${dt.toFixed(1)}ms) on adversarial input`);
  }
  const totalMs = performance.now() - t0;
  // gstack-timing-ok: cumulative ReDoS linear-time guard across adversarial negation/contrast suite
  assert.ok(totalMs <= PERF_BUDGET_MS, `total adversarial stripNegatedClauses exceeded ${PERF_BUDGET_MS}ms (${totalMs.toFixed(1)}ms)`);
});

async function runLargeSharedPrefixScaleCheck(skillCount, label) {
  const dir = makeTmpDir(`c5-scale-${skillCount}`);
  try {
    const stateRoot = join(dir, 'state');
    const booksRoot = join(dir, 'books');
    mkdirSync(stateRoot, { recursive: true });
    mkdirSync(booksRoot, { recursive: true });

    const skills = [];
    for (let i = 0; i < skillCount - 3; i++) {
      const id = `acme-shared-prefix-skill-${String(i).padStart(5, '0')}`;
      skills.push({
        id,
        name: id,
        description: `Shared prefix workflow ${i} for sector-${i}.`,
        triggers: [`run shared prefix workflow ${i}`],
        body: `Instructions for ${id}.`,
      });
    }
    skills.push({
      id: 'acme-shared-prefix-target',
      name: 'acme-shared-prefix-target',
      description: 'Draw shared prefix architecture diagrams and flowcharts.',
      triggers: ['draw shared prefix diagram'],
      body: 'Target diagram skill.',
    });
    skills.push({
      id: 'acme-shared-prefix-alt',
      name: 'acme-shared-prefix-alt',
      description: 'Draw shared prefix architecture diagrams and flowcharts.',
      triggers: ['draw shared prefix diagram'],
      body: 'Alternative diagram skill.',
    });
    skills.push({
      id: 'book-to-skills',
      name: 'book-to-skills',
      description: 'Turn indexed books into verified atoms and skills.',
      triggers: ['turn book into skills'],
      body: 'Book skill.',
    });

    const host = makeRuntime(stateRoot);
    writeFileSync(join(stateRoot, 'state.json'), JSON.stringify({ level: 2 }));
    const catalog = `scale-${skillCount}`;
    await buildSkillIndex(
      { catalog, fromJson: JSON.stringify(skills), fromJsonStdin: true, harness: 'claude-code' },
      { runtime: host, env: {} },
    );

    const storeId = writeBookIndex(stateRoot, booksRoot, [
      {
        shelf_slug: 'inbox/rf-manual',
        title: 'RF Impedance Design Manual',
        skill_slug: 'acme-shared-prefix-target',
        concepts: ['dielectric-impedance', 'microstrip-routing'],
      },
    ]);
    const gate = {
      enabled: true,
      reason: null,
      activeStoreId: storeId,
      defaultStoreId: storeId,
      booksStateRoots: [stateRoot],
      disabledSkills: [],
      audience: 'owner',
      initiativeLevel: 2,
    };

    const handle = openCatalog([catalog], { runtime: host, offline: true, env: {} });
    try {
      // Untimed warmup (JIT + catalog open).
      const warmup = (await handle.resolve({ message: 'draw shared prefix diagram', harness: 'claude-code' })).output;
      assertSkillPresent(warmup, 'acme-shared-prefix-target', `${label} warmup control`);

      const emptyTurn = (await handle.resolve({ message: 'unrelated xyzzy token', harness: 'claude-code' })).output;

      // Timed prohibition extraction + ranking on large shared-prefix catalog.
      const { ms: plainMs } = await bestOfThree(() => handle.resolve({ message: 'Draw shared prefix diagram.', harness: 'claude-code' }));
      const { out: { output: res }, ms: resolveMs } = await bestOfThree(() => handle.resolve({
        message: "Draw shared prefix diagram, don't use acme-shared-prefix-target.",
        harness: 'claude-code',
      }));
      // gstack-timing-ok: linear-time prohibition guard on large shared-prefix catalog
      assert.ok(
        resolveMs <= SCALE_BUDGET_MS,
        `${label}: resolveSkills with prohibition took ${resolveMs.toFixed(1)}ms (budget <= ${SCALE_BUDGET_MS}ms)`,
      );

      // Timed adversarial long shared-prefix prohibition prompt.
      const advPrompt =
        'Draw shared prefix diagram; ' +
        "don't use acme-shared-prefix-target, " +
        Array.from({ length: 40 }, (_, i) => `acme-shared-prefix-skill-${String(i).padStart(5, '0')}`).join(', ') +
        '.';
      const { out: { output: advRes }, ms: advMs } = await bestOfThree(() => handle.resolve({ message: advPrompt, harness: 'claude-code' }));
      // gstack-timing-ok: linear-time multi-prohibition guard on large shared-prefix catalog
      assert.ok(
        advMs <= SCALE_BUDGET_MS,
        `${label}: adversarial multi-prohibition resolve took ${advMs.toFixed(1)}ms (budget <= ${SCALE_BUDGET_MS}ms)`,
      );

      // gstack-timing-ok: compares two timings from the same machine and run
      assert.ok(
        Math.max(resolveMs, advMs) <= SCALE_MAX_RATIO * plainMs,
        `${label}: prohibitions took ${resolveMs.toFixed(1)}ms and ${advMs.toFixed(1)}ms, the same message without one ${plainMs.toFixed(1)}ms (limit ${SCALE_MAX_RATIO}x)`,
      );

      // Untimed book-index warmup + timed book-index surfacing with prohibition.
      applyBookIndexSurfacing(emptyTurn, null, {
        stateRoot,
        runtime: host,
        prompt: 'Check RF Impedance Design Manual dielectric-impedance.',
        harness: 'claude-code',
        catalogs: [catalog],
        bookSurfacing: gate,
      });

      const { out: { output: bookRes }, ms: bookMs } = await bestOfThree(() => applyBookIndexSurfacing(emptyTurn, null, {
        stateRoot,
        runtime: host,
        prompt: "Check RF Impedance Design Manual dielectric-impedance, don't use acme-shared-prefix-target.",
        harness: 'claude-code',
        catalogs: [catalog],
        bookSurfacing: gate,
      }));
      // gstack-timing-ok: linear-time book-index prohibition guard on large shared-prefix catalog
      assert.ok(
        bookMs <= SCALE_BUDGET_MS,
        `${label}: applyBookIndexSurfacing with prohibition took ${bookMs.toFixed(1)}ms (budget <= ${SCALE_BUDGET_MS}ms)`,
      );

      // Assert functional prohibition filtering at scale.
      assertProhibitedAbsent(res, ['acme-shared-prefix-target'], `${label} resolve prohibition`);
      assertSkillPresent(res, 'acme-shared-prefix-alt', `${label} resolve alternative`);
      assertProhibitedAbsent(advRes, ['acme-shared-prefix-target'], `${label} adversarial multi-prohibition`);
      assertProhibitedAbsent(bookRes, ['acme-shared-prefix-target'], `${label} book-index prohibition`);
    } finally {
      handle.close();
    }
  } finally {
    cleanDir(dir);
  }
}

test('C5.2: 2,000 shared-prefix skills prohibition extraction and book-index surfacing complete within <= 750ms, best of three, and filter target', async () => {
  await runLargeSharedPrefixScaleCheck(2000, '2k-shared-prefix');
});

test('C5.3: 10,000 shared-prefix skills (MAX_SKILLS) prohibition extraction, adversarial prompts, and book-index surfacing complete within <= 750ms, best of three, and filter target', async () => {
  await runLargeSharedPrefixScaleCheck(10000, '10k-shared-prefix');
});
