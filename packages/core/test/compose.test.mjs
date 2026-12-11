import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildSkillIndex,
  bundledContentHash,
  composeSettings,
  diagnoseLegacyComposeIndex,
  openCatalog,
  parseComposes,
  RESOLVER_FEATURES,
  resolveClaudeSkillActivation,
  resolveSkills,
  SKILL_COMPOSES_MAX,
  UNKNOWN_SKILL_TOKENS_CONSERVATIVE,
} from '@gskills/core/resolver';
import { encodeIndex, IndexReader } from '@gskills/core/resolver/index-format';
import { mergeSkillFolders, readClaudePluginSources, readDirSources, readJsonSource } from '@gskills/core/resolver/sources';
import { catalogSkills, renderPinnedBlock } from '@gskills/core/resolver/pinned-block';
import { parseSkillDoc } from '@gskills/core/resolver/frontmatter';
import { claudeSkillActivation, recordClaudeActivation } from '@gskills/core/hooks';
import { ResolverError } from '../dist/resolver/errors.js';
import { estimateTokens, renderBlockGroups } from '../dist/resolver/block.js';
import { commitSession, loadSession, sessionKey } from '../dist/resolver/session.js';
import { warmDeadlineMs } from '../dist/resolver/limits.js';
import { runtime, skills as baselineSkills } from './runtime.mjs';

const REPO = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const FIXTURES = join(REPO, 'test', 'fixtures', 'composable');
const HOOK_SCRIPT = join(REPO, 'hooks', 'gskills-hook.mjs');

function makeTemp(t, prefix = 'compose-eval-d-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSkill(baseDir, slug, fmLines, body = 'Default skill instructions.') {
  const dir = join(baseDir, slug);
  mkdirSync(dir, { recursive: true });
  const content = ['---', ...fmLines, '---', '', body, ''].join('\n');
  const file = join(dir, 'SKILL.md');
  writeFileSync(file, content);
  return file;
}

function writeConfig(host, resolverSection) {
  mkdirSync(dirname(host.paths.configFile), { recursive: true });
  writeFileSync(host.paths.configFile, JSON.stringify({ skills: { resolver: resolverSection } }, null, 2));
}

// ---------------------------------------------------------------------------
// 1. Canonical composes: parser & fail-closed ingestion across ALL 5 source paths
// ---------------------------------------------------------------------------
test('parseComposes validates Form 1/2, bounds, sanitization, duplicates, and RESOLVER_FEATURES', () => {
  assert.ok(RESOLVER_FEATURES.includes('composes'));

  // Absent
  assert.deepEqual(parseComposes(undefined), { composes: [], problems: [], present: false });

  // Form 1 shorthand & Form 2 structured
  const ok = parseComposes([
    'open-drafting-standard',
    {
      skill: 'gsk:tolerance-tables',
      mode: 'optional',
      sections: ['§1', 'section-4', '§1'],
      role: '  normative\u0007 <rules>\u202e for tolerances  ',
    },
  ]);
  assert.equal(ok.present, true);
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.composes, [
    { skill: 'open-drafting-standard', mode: 'required' },
    { skill: 'gsk:tolerance-tables', mode: 'optional', sections: ['§1', 'section-4'], role: 'normative rules for tolerances' },
  ]);

  // Null / non-array fail closed
  assert.ok(parseComposes(null).problems.length > 0);
  assert.ok(parseComposes('open-drafting-standard').problems.length > 0);
  assert.ok(parseComposes({}).problems.length > 0);

  // Fan-out > SKILL_COMPOSES_MAX (8) fails closed
  const tooMany = Array.from({ length: SKILL_COMPOSES_MAX + 1 }, (_, i) => `dep-${i}`);
  const tooManyRes = parseComposes(tooMany);
  assert.equal(tooManyRes.composes.length, 0);
  assert.ok(tooManyRes.problems.some(p => p.includes('at most 8')));

  // Duplicate target detected
  const dup = parseComposes(['alpha-base', { skill: 'alpha-base', mode: 'optional' }]);
  assert.equal(dup.composes.length, 0);
  assert.ok(dup.problems.some(p => p.includes('composes/duplicate')));

  // Strict keys, bad slug, bad mode, sections > 16, section angle brackets, role > 120
  assert.ok(parseComposes([{ skill: 'valid-slug', extra: true }]).problems.some(p => p.includes('unknown key')));
  assert.ok(parseComposes(['UPPERCASE']).problems.length > 0);
  assert.ok(parseComposes([{ skill: 'valid-slug', mode: 'mandatory' }]).problems.length > 0);
  assert.ok(parseComposes([{ skill: 'valid-slug', sections: Array.from({ length: 17 }, (_, i) => `§${i}`) }]).problems.length > 0);
  assert.ok(parseComposes([{ skill: 'valid-slug', sections: ['<script>'] }]).problems.length > 0);
  assert.ok(parseComposes([{ skill: 'valid-slug', role: 'a'.repeat(121) }]).problems.length > 0);

  // YAML alias rejection in parseSkillDoc
  const aliasDoc = parseSkillDoc([
    '---',
    'name: alias-parent',
    'description: Alias test.',
    'composes:',
    '  - &dep open-drafting-standard',
    '  - *dep',
    '---',
    'Body',
  ].join('\n'));
  assert.ok(aliasDoc.composesProblems?.length > 0);
  assert.equal(aliasDoc.composes, undefined);
});

test('all 5 ingestion paths propagate valid composes and fail closed on malformed composes (Fix #9)', async (t) => {
  const dir = makeTemp(t);

  // Path 1: readDirSources (using repo clean-room fixtures)
  const dirSrc = readDirSources([FIXTURES]);
  assert.equal(dirSrc.skills.length, 2);
  const spec = dirSrc.skills.find(s => s.id === 'spec-sheet-pdf-generator');
  assert.ok(spec);
  assert.equal(spec.composes?.length, 1);
  assert.equal(spec.composes[0].skill, 'open-drafting-standard');
  assert.ok(spec.tok > 0);
  const badDirSkip = dirSrc.skipped.find(k => k.reason === 'invalid_composes' && k.id === 'malformed-parent');
  assert.ok(badDirSkip && badDirSkip.detail && badDirSkip.path);

  // Also test raw broken YAML under composes: in readDirSources
  const brokenYamlDir = join(dir, 'broken-yaml');
  writeSkill(brokenYamlDir, 'raw-bad-yaml', [
    'name: raw-bad-yaml',
    'description: Raw malformed YAML under composes.',
    'composes: [unclosed',
  ]);
  const brokenRead = readDirSources([brokenYamlDir]);
  assert.equal(brokenRead.skills.length, 0);
  assert.equal(brokenRead.skipped[0]?.reason, 'invalid_composes');
  assert.equal(brokenRead.skipped[0]?.id, 'raw-bad-yaml');

  // Path 2: readJsonSource (valid + malformed)
  const jsonText = JSON.stringify([
    { id: 'base-a', name: 'base-a', description: 'Base A', body: 'Rule A' },
    { id: 'parent-a', name: 'parent-a', description: 'Parent A', body: 'Workflow A', composes: ['base-a'] },
    { id: 'bad-json-parent', name: 'bad-json-parent', description: 'Bad', composes: [{ skill: 'BAD_SLUG' }] },
  ]);
  const jsonSrc = readJsonSource(jsonText);
  assert.deepEqual(jsonSrc.skills.map(s => s.id).sort(), ['base-a', 'parent-a']);
  assert.equal(jsonSrc.skills.find(s => s.id === 'parent-a').composes?.[0]?.skill, 'base-a');
  const badJsonSkip = jsonSrc.skipped.find(k => k.reason === 'invalid_composes' && k.id === 'bad-json-parent');
  assert.ok(badJsonSkip?.detail);

  // Path 3: mergeSkillFolders (Fix #9: malformed folder composes NEVER re-indexed as plain JSON parent!)
  const openclawJson = readJsonSource(JSON.stringify({
    workspaceDir: dir,
    managedSkillsDir: FIXTURES,
    skills: [
      { name: 'open-drafting-standard', description: 'Base standard', eligible: true },
      { name: 'spec-sheet-pdf-generator', description: 'Parent generator', eligible: true },
      { name: 'malformed-parent', description: 'Plain JSON entry whose folder has bad composes', eligible: true },
    ],
  }));
  const merged = mergeSkillFolders(openclawJson, dirSrc);
  assert.deepEqual(merged.skills.map(s => s.id).sort(), ['open-drafting-standard', 'spec-sheet-pdf-generator']);
  assert.equal(merged.skills.find(s => s.id === 'spec-sheet-pdf-generator').composes?.[0]?.skill, 'open-drafting-standard');
  const mergedBad = merged.skipped.find(k => k.reason === 'invalid_composes' && k.id === 'malformed-parent');
  assert.ok(mergedBad && mergedBad.detail, 'malformed folder skill must stay skipped as invalid_composes after mergeSkillFolders');

  // Path 4: readClaudePluginSources
  const claudeDir = join(dir, 'claude-home');
  const pluginInstall = join(dir, 'plugin-gsk');
  mkdirSync(join(claudeDir, 'plugins'), { recursive: true });
  mkdirSync(join(pluginInstall, '.claude-plugin'), { recursive: true });
  writeFileSync(join(pluginInstall, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'gsk' }));
  writeSkill(join(pluginInstall, 'skills'), 'base-law', ['name: base-law', 'description: Base domain law.']);
  writeSkill(join(pluginInstall, 'skills'), 'good-parent', ['name: good-parent', 'description: Good parent.', 'composes:', '  - base-law']);
  writeSkill(join(pluginInstall, 'skills'), 'bad-parent', ['name: bad-parent', 'description: Bad parent.', 'composes: not-a-list']);
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'gsk@market': true } }));
  writeFileSync(join(claudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
    plugins: { 'gsk@market': [{ scope: 'user', installPath: pluginInstall }] },
  }));
  const pluginSrc = readClaudePluginSources(claudeDir);
  assert.deepEqual(pluginSrc.skills.map(s => s.id).sort(), ['gsk:base-law', 'gsk:good-parent']);
  assert.equal(pluginSrc.skills.find(s => s.id === 'gsk:good-parent').composes?.[0]?.skill, 'base-law');
  assert.ok(pluginSrc.skipped.some(k => k.reason === 'invalid_composes' && k.id === 'gsk:bad-parent'));

  // Path 5: bundledSource via buildSkillIndex
  const host = runtime(join(dir, 'bundled-host'));
  const bundledReceipt = await buildSkillIndex(
    { catalog: 'bundled-comp', bundled: true },
    {
      runtime: host,
      adapters: {
        bundledSource: async () => ({
          kind: 'bundled',
          skipped: [],
          skills: [
            { id: 'b-base', name: 'b-base', description: 'Bundled base', triggers: ['b base'], routing: [], body: 'Law', tok: 120 },
            { id: 'b-parent', name: 'b-parent', description: 'Bundled parent', triggers: ['b parent'], routing: [], body: 'Run', tok: 140, composes: [{ skill: 'b-base', mode: 'required' }] },
            { id: 'b-bad', name: 'b-bad', description: 'Bundled bad', triggers: [], routing: [], body: 'Bad', composes: [{ skill: 'INVALID!!', mode: 'required' }] },
          ],
        }),
      },
      env: {},
    },
  );
  assert.equal(bundledReceipt.catalog.composes, 1);
  assert.equal(bundledReceipt.catalog.skill_count, 2);
  assert.ok(bundledReceipt.catalog.skipped.some(k => k.reason === 'invalid_composes' && k.id === 'b-bad'));
});

// ---------------------------------------------------------------------------
// 2. Byte-identical non-composable index, docOfId (sorted & unsorted), Fix #6
// ---------------------------------------------------------------------------
test('non-composable catalogs omit cmp/tok/composes completely (byte-identical) and docOfId works on sorted & unsorted indexes', async (t) => {
  const dir = makeTemp(t);
  const host = runtime(dir);
  const jsonPath = join(dir, 'plain.json');
  writeFileSync(jsonPath, JSON.stringify(baselineSkills));
  const receipt = await buildSkillIndex({ catalog: 'plain', fromJson: jsonPath }, { runtime: host, env: {} });
  assert.equal(receipt.catalog.composes, undefined);
  const ix = IndexReader.open(join(dir, 'skill-index', 'plain', 'index.bin'));
  try {
    for (let d = 0; d < ix.n; d++) {
      const m = ix.meta(d);
      assert.equal(m.cmp, undefined);
      assert.equal(m.tok, undefined);
      assert.equal(m.tok_trunc, undefined);
      assert.equal(m.mut, undefined);
      assert.equal(m.prov, undefined);
    }
    assert.equal(ix.docOfId('catalog'), 0);
    assert.equal(ix.docOfId('shelves'), 1);
    assert.equal(ix.docOfId('missing'), -1);
  } finally {
    ix.close();
  }

  // bundledContentHash stays identical for non-composable records
  const srcRecords = readJsonSource(JSON.stringify(baselineSkills)).skills;
  const h1 = bundledContentHash(srcRecords);
  const h2 = bundledContentHash(srcRecords.map(s => ({ ...s, tok: 999 })));
  assert.equal(h1, h2, 'non-composable bundledContentHash must ignore tok when zero skills have composes');

  // Unsorted index (ids_sorted: false) + >64 lookup bulk map path
  const unsortedRecords = Array.from({ length: 80 }, (_, i) => ({
    id: `skill-${String(79 - i).padStart(3, '0')}`,
    name: `skill-${String(79 - i).padStart(3, '0')}`,
    description: `Description ${i}`,
    triggers: [],
    routing: [],
    body: `Body ${i}`,
  }));
  const { bytes: unsortedBytes } = encodeIndex(unsortedRecords, 'D');
  const unsortedPath = join(dir, 'unsorted.bin');
  writeFileSync(unsortedPath, unsortedBytes);
  const uix = IndexReader.open(unsortedPath);
  try {
    assert.equal(uix.header.ids_sorted, false);
    for (let i = 0; i < 80; i++) {
      const id = `skill-${String(79 - i).padStart(3, '0')}`;
      assert.equal(uix.docOfId(id), i);
      assert.equal(uix.hasId(id), true);
    }
    assert.equal(uix.docOfId('skill-999'), -1);
  } finally {
    uix.close();
  }

  // Sorted index crossing 64-lookup threshold switches cleanly to idMap
  const sortedRecords = [...unsortedRecords].sort((a, b) => (a.id < b.id ? -1 : 1));
  const { bytes: sortedBytes } = encodeIndex(sortedRecords, 'D');
  const sortedPath = join(dir, 'sorted.bin');
  writeFileSync(sortedPath, sortedBytes);
  const six = IndexReader.open(sortedPath);
  try {
    assert.equal(six.header.ids_sorted, undefined);
    for (let i = 0; i < 80; i++) {
      assert.equal(six.docOfId(sortedRecords[i].id), i);
    }
    assert.equal(six.docOfId('absent'), -1);
  } finally {
    six.close();
  }

  // Fix #6: diagnoseLegacyComposeIndex reports composes_unsupported_by_index
  const diag = diagnoseLegacyComposeIndex(receipt, ['gskills']);
  assert.equal(diag?.code, 'composes_unsupported_by_index');
  assert.ok(diag?.fix?.includes('skills index build'));
});

// ---------------------------------------------------------------------------
// 3. Cycle detection (self, 2-cycle, N-cycle, reachable, cross-edge) & Fix #2
// ---------------------------------------------------------------------------
test('3-color DFS detects self, 2-cycle, N-cycle, reachable cycle, and cross-edge cycle in both declaration orders', async (t) => {
  const dir = makeTemp(t);

  const runCase = async (name, skillList, query, extraConfig = {}) => {
    const h = runtime(join(dir, name));
    if (Object.keys(extraConfig).length) writeConfig(h, extraConfig);
    const p = join(dir, `${name}.json`);
    writeFileSync(p, JSON.stringify(skillList));
    await buildSkillIndex({ catalog: name, fromJson: p, harness: 'codex' }, { runtime: h, env: {} });
    return (await resolveSkills({ message: query, harness: 'codex' }, { runtime: h, catalogs: [name], offline: true, env: {} })).output;
  };

  // Self cycle: A -> A
  const selfOut = await runCase('self', [
    { id: 'cyc-a', name: 'cyc-a', description: 'Self cycle skill', triggers: ['run self cycle'], body: 'A', tok: 200, composes: ['cyc-a'] },
  ], 'run self cycle');
  assert.equal(selfOut.compose.groups[0].status, 'runnable');
  assert.ok(selfOut.compose.diagnostics.some(d => d.code === 'compose_cycle_broken' && d.cycle.join('->') === 'cyc-a->cyc-a'));

  // 2-cycle: A -> B -> A
  const twoOut = await runCase('two', [
    { id: 'c2-a', name: 'c2-a', description: 'Node A', triggers: ['run two cycle'], body: 'A', tok: 200, composes: ['c2-b'] },
    { id: 'c2-b', name: 'c2-b', description: 'Node B', body: 'B', tok: 200, composes: ['c2-a'] },
  ], 'run two cycle');
  assert.equal(twoOut.compose.groups[0].status, 'runnable');
  assert.deepEqual(twoOut.compose.groups[0].required_children, ['c2-b']);
  assert.ok(twoOut.compose.diagnostics.some(d => d.code === 'compose_cycle_broken' && d.cycle.length === 3));

  // 3-cycle + reachable cycle: A -> B -> C -> D -> B (with depth 3)
  const reachOut = await runCase('reach', [
    { id: 'r-a', name: 'r-a', description: 'Start A', triggers: ['run reachable cycle'], body: 'A', tok: 150, composes: ['r-b'] },
    { id: 'r-b', name: 'r-b', description: 'Loop B', body: 'B', tok: 150, composes: ['r-c'] },
    { id: 'r-c', name: 'r-c', description: 'Loop C', body: 'C', tok: 150, composes: ['r-d'] },
    { id: 'r-d', name: 'r-d', description: 'Loop D', body: 'D', tok: 150, composes: ['r-b'] },
  ], 'run reachable cycle', { compose_max_depth: 3 });
  assert.equal(reachOut.compose.groups[0].status, 'runnable');
  assert.deepEqual(reachOut.compose.groups[0].required_children, ['r-b', 'r-c', 'r-d']);
  assert.ok(reachOut.compose.diagnostics.some(d => d.code === 'compose_cycle_broken' && d.cycle.includes('r-b') && d.cycle.includes('r-d')));

  // Cross-edge cycle: A -> B, A -> C, B -> D, D -> C, C -> B in BOTH declaration orders
  for (const [label, aDeps] of [['order-bc', ['xe-b', 'xe-c']], ['order-cb', ['xe-c', 'xe-b']]]) {
    const out = await runCase(`cross-${label}`, [
      { id: 'xe-a', name: 'xe-a', description: 'Cross root', triggers: ['run cross edge'], body: 'A', tok: 150, composes: aDeps },
      { id: 'xe-b', name: 'xe-b', description: 'Cross B', body: 'B', tok: 150, composes: ['xe-d'] },
      { id: 'xe-c', name: 'xe-c', description: 'Cross C', body: 'C', tok: 150, composes: ['xe-b'] },
      { id: 'xe-d', name: 'xe-d', description: 'Cross D', body: 'D', tok: 150, composes: ['xe-c'] },
    ], 'run cross edge', { compose_max_depth: 3 });
    assert.equal(out.compose.groups[0].status, 'runnable', label);
    assert.deepEqual(out.compose.groups[0].required_children, ['xe-b', 'xe-c', 'xe-d'], label);
    assert.ok(out.compose.diagnostics.some(d => d.code === 'compose_cycle_broken'), `must catch cross-edge cycle in ${label}`);
  }
});

// ---------------------------------------------------------------------------
// 4. Diamond order-independence: shortest path + effective requiredness (Fix #4)
// ---------------------------------------------------------------------------
test('diamonds deduplicate with shortest-path depth & effective requiredness identically in both declaration orders', async (t) => {
  const dir = makeTemp(t);

  // Case 1: A -> {B(opt), C(req)}, {B, C} -> D with disjoint sections
  const results1 = [];
  for (const [label, aComposes] of [
    ['opt-first', [{ skill: 'dia-b', mode: 'optional' }, { skill: 'dia-c', mode: 'required' }]],
    ['req-first', [{ skill: 'dia-c', mode: 'required' }, { skill: 'dia-b', mode: 'optional' }]],
  ]) {
    const h = runtime(join(dir, `d1-${label}`));
    const p = join(dir, `d1-${label}.json`);
    writeFileSync(p, JSON.stringify([
      { id: 'dia-a', name: 'dia-a', description: 'Diamond root', triggers: ['run diamond one'], body: 'A', tok: 150, composes: aComposes },
      { id: 'dia-b', name: 'dia-b', description: 'Branch B', body: 'B', tok: 150, composes: [{ skill: 'dia-d', mode: 'optional', sections: ['§1'] }] },
      { id: 'dia-c', name: 'dia-c', description: 'Branch C', body: 'C', tok: 150, composes: [{ skill: 'dia-d', mode: 'required', sections: ['§4'] }] },
      { id: 'dia-d', name: 'dia-d', description: 'Shared leaf D', body: 'D', tok: 150 },
    ]));
    await buildSkillIndex({ catalog: 'd1', fromJson: p, harness: 'codex' }, { runtime: h, env: {} });
    const out = (await resolveSkills({ message: 'run diamond one', harness: 'codex' }, { runtime: h, catalogs: ['d1'], offline: true, env: {} })).output;
    assert.equal(out.compose.diagnostics.filter(d => d.code === 'compose_cycle_broken').length, 0, 'diamond must have zero false cycle errors');
    assert.deepEqual(out.compose.groups[0].required_children, ['dia-c', 'dia-d']);
    assert.deepEqual(out.compose.groups[0].optional_children, ['dia-b']);
    const dSugg = out.suggestions.filter(s => s.id === 'dia-d');
    assert.equal(dSugg.length, 1, 'D must be deduplicated');
    assert.equal(dSugg[0].compose_mode, 'required');
    assert.deepEqual(dSugg[0].sections, ['§1', '§4']);
    results1.push({ req: out.compose.groups[0].required_children, opt: out.compose.groups[0].optional_children, sections: dSugg[0].sections });
  }
  assert.deepEqual(results1[0], results1[1]);

  // Case 2: Deep optional path vs shallow required path under maxDepth = 2 in BOTH orders
  const results2 = [];
  for (const [label, aComposes] of [
    ['deep-opt-first', [{ skill: 'sh-b', mode: 'optional' }, { skill: 'sh-d', mode: 'required' }]],
    ['shallow-req-first', [{ skill: 'sh-d', mode: 'required' }, { skill: 'sh-b', mode: 'optional' }]],
  ]) {
    const h = runtime(join(dir, `d2-${label}`));
    writeConfig(h, { compose_max_depth: 2 });
    const p = join(dir, `d2-${label}.json`);
    writeFileSync(p, JSON.stringify([
      { id: 'sh-a', name: 'sh-a', description: 'Shallow test root', triggers: ['run shallow diamond'], body: 'A', tok: 150, composes: aComposes },
      { id: 'sh-b', name: 'sh-b', description: 'Deep branch B', body: 'B', tok: 150, composes: [{ skill: 'sh-x', mode: 'optional' }] },
      { id: 'sh-x', name: 'sh-x', description: 'Deep branch X', body: 'X', tok: 150, composes: [{ skill: 'sh-d', mode: 'optional' }] },
      { id: 'sh-d', name: 'sh-d', description: 'Shared D', body: 'D', tok: 150, composes: [{ skill: 'sh-e', mode: 'required' }] },
      { id: 'sh-e', name: 'sh-e', description: 'Leaf E under D', body: 'E', tok: 150 },
    ]));
    await buildSkillIndex({ catalog: 'd2', fromJson: p, harness: 'codex' }, { runtime: h, env: {} });
    const out = (await resolveSkills({ message: 'run shallow diamond', harness: 'codex' }, { runtime: h, catalogs: ['d2'], offline: true, env: {} })).output;
    assert.equal(out.compose.groups[0].status, 'runnable', `${label} must resolve D at depth 1 and E at depth 2`);
    assert.deepEqual(out.compose.groups[0].required_children, ['sh-d', 'sh-e']);
    assert.deepEqual(out.compose.groups[0].optional_children, ['sh-b', 'sh-x']);
    results2.push({ req: out.compose.groups[0].required_children, opt: out.compose.groups[0].optional_children });
  }
  assert.deepEqual(results2[0], results2[1]);
});

// ---------------------------------------------------------------------------
// 5. Kill switch (Fix #2), invalid config, budgets, unknown/truncated tok, ALL drop reasons
// ---------------------------------------------------------------------------
test('global compose_max_depth: 0 overrides per_harness, invalid compose_* disables only compose, and all incomplete_required vs deferred reasons work', async (t) => {
  const dir = makeTemp(t);

  // Kill switch overrides per_harness.openclaw.compose_max_depth: 1
  const ks = composeSettings({ compose_max_depth: 0, per_harness: { openclaw: { compose_max_depth: 1 } } }, 'openclaw');
  assert.equal(ks.disabled, true);
  assert.equal(ks.maxDepth, 0);
  assert.equal(ks.explicitlyDisabled, true);

  // Invalid compose_* disables ONLY composition, never throws
  const badCfg = composeSettings({ compose_max_depth: 99 }, 'codex');
  assert.equal(badCfg.disabled, true);
  assert.ok(badCfg.invalid);

  // Runtime check: global compose_max_depth: 0 emits byte-identical pre-feature block with ZERO incomplete_required even for missing child
  const killHost = runtime(join(dir, 'kill'));
  const plainHost = runtime(join(dir, 'plain-ref'));
  writeConfig(killHost, { compose_max_depth: 0, per_harness: { openclaw: { compose_max_depth: 1 } } });
  const missingJson = join(dir, 'missing.json');
  writeFileSync(missingJson, JSON.stringify([
    { id: 'p-miss', name: 'p-miss', description: 'Parent with missing child', triggers: ['run missing parent'], body: 'P', tok: 200, composes: ['ghost-child'] },
  ]));
  const noCmpJson = join(dir, 'nocmp.json');
  writeFileSync(noCmpJson, JSON.stringify([
    { id: 'p-miss', name: 'p-miss', description: 'Parent with missing child', triggers: ['run missing parent'], body: 'P' },
  ]));
  await buildSkillIndex({ catalog: 'm', fromJson: missingJson, harness: 'openclaw' }, { runtime: killHost, env: {} });
  await buildSkillIndex({ catalog: 'm', fromJson: noCmpJson, harness: 'openclaw' }, { runtime: plainHost, env: {} });
  const killedOut = (await resolveSkills({ message: 'run missing parent', harness: 'openclaw' }, { runtime: killHost, catalogs: ['m'], offline: true, env: {} })).output;
  const plainOut = (await resolveSkills({ message: 'run missing parent', harness: 'openclaw' }, { runtime: plainHost, catalogs: ['m'], offline: true, env: {} })).output;
  assert.equal(killedOut.block, plainOut.block, 'compose_max_depth: 0 must emit byte-identical pre-feature block');
  assert.equal(killedOut.compose?.disabled, true);
  assert.ok(!killedOut.block.includes('incomplete_required'));

  // Invalid compose_* config still serves primary block with compose_config_invalid diagnostic
  const invHost = runtime(join(dir, 'invalid-cfg'));
  writeConfig(invHost, { compose_skill_token_budget: 50 });
  await buildSkillIndex({ catalog: 'm', fromJson: missingJson, harness: 'codex' }, { runtime: invHost, env: {} });
  const invOut = (await resolveSkills({ message: 'run missing parent', harness: 'codex' }, { runtime: invHost, catalogs: ['m'], offline: true, env: {} })).output;
  assert.equal(invOut.suggestions[0].id, 'p-miss');
  assert.equal(invOut.compose?.disabled, true);
  assert.ok(invOut.compose?.diagnostics.some(d => d.code === 'compose_config_invalid'));

  // All permanent incomplete_required reasons: missing, audience, excluded, deprecated, ambiguous, invalid
  const defHost = runtime(join(dir, 'defects'));
  const defJson = join(dir, 'defects.json');
  writeFileSync(defJson, JSON.stringify([
    { id: 'p-missing', name: 'p-missing', description: 'Missing dep', triggers: ['trigger p missing'], body: 'P', tok: 100, composes: ['no-such-skill'] },
    { id: 'p-excluded', name: 'p-excluded', description: 'Excluded dep', triggers: ['trigger p excluded'], body: 'P', tok: 100, composes: ['child-ok'] },
    { id: 'child-ok', name: 'child-ok', description: 'Healthy child', body: 'C', tok: 100 },
    { id: 'p-dep', name: 'p-dep', description: 'Deprecated dep', triggers: ['trigger p deprecated'], body: 'P', tok: 100, composes: ['child-old'] },
    { id: 'child-old', name: 'child-old', description: 'Old child', body: 'Old', tok: 100, deprecated: true, replaced_by: 'child-ok' },
    { id: 'p-ambig', name: 'p-ambig', description: 'Ambiguous dep', triggers: ['trigger p ambiguous'], body: 'P', tok: 100, composes: ['shared-slug'] },
    { id: 'alpha:shared-slug', name: 'shared-slug', description: 'Alpha shared', body: 'A', tok: 100 },
    { id: 'beta:shared-slug', name: 'shared-slug', description: 'Beta shared', body: 'B', tok: 100 },
    { id: 'p-depth', name: 'p-depth', description: 'Deep chain', triggers: ['trigger p depth'], body: 'P', tok: 100, composes: ['d-1'] },
    { id: 'd-1', name: 'd-1', description: 'Depth 1', body: '1', tok: 100, composes: ['d-2'] },
    { id: 'd-2', name: 'd-2', description: 'Depth 2', body: '2', tok: 100, composes: ['d-3'] },
    { id: 'd-3', name: 'd-3', description: 'Depth 3', body: '3', tok: 100 },
    { id: 'p-fan', name: 'p-fan', description: 'Fan out', triggers: ['trigger p fanout'], body: 'P', tok: 100, composes: ['f-1', 'f-2', 'f-3'] },
    { id: 'f-1', name: 'f-1', description: 'F1', body: '1', tok: 100 },
    { id: 'f-2', name: 'f-2', description: 'F2', body: '2', tok: 100 },
    { id: 'f-3', name: 'f-3', description: 'F3', body: '3', tok: 100 },
    { id: 'p-bud', name: 'p-bud', description: 'Huge body dep', triggers: ['trigger p budget'], body: 'P', tok: 500, composes: ['huge-child'] },
    { id: 'huge-child', name: 'huge-child', description: 'Huge', body: 'H', tok: 5800 },
    { id: 'p-unk', name: 'p-unk', description: 'Unknown tok child', triggers: ['trigger p unknown'], body: 'P', tok: 500, composes: ['bodyless-child'] },
    { id: 'bodyless-child', name: 'bodyless-child', description: 'Bodyless child' },
    { id: 'p-trunc', name: 'p-trunc', description: 'Truncated tok child', triggers: ['trigger p truncated'], body: 'P', tok: 500, composes: ['trunc-child'] },
    { id: 'trunc-child', name: 'trunc-child', description: 'Truncated', body: 'T', tok: 800, tok_trunc: 1 },
  ]));
  writeConfig(defHost, { compose_max_depth: 2, compose_max_children: 2, compose_skill_token_budget: 1800 });
  await buildSkillIndex({ catalog: 'def', fromJson: defJson, harness: 'codex' }, { runtime: defHost, env: {} });

  const checkCase = async (message, extraInput = {}) =>
    (await resolveSkills({ message, harness: 'codex', ...extraInput }, { runtime: defHost, catalogs: ['def'], offline: true, env: {} })).output;

  const rMiss = await checkCase('trigger p missing');
  assert.equal(rMiss.compose.groups[0].status, 'incomplete_required');
  assert.equal(rMiss.compose.groups[0].reason, 'compose_missing');
  assert.ok(rMiss.block.includes('incomplete_required:'));
  assert.ok(rMiss.block.includes('Do not execute normative steps'));

  const rExcl = await checkCase('trigger p excluded', { exclude: ['child-ok'] });
  assert.equal(rExcl.compose.groups[0].status, 'incomplete_required');
  assert.equal(rExcl.compose.groups[0].reason, 'compose_excluded');

  const rDep = await checkCase('trigger p deprecated');
  assert.equal(rDep.compose.groups[0].status, 'incomplete_required');
  assert.equal(rDep.compose.groups[0].reason, 'compose_deprecated');
  assert.ok(rDep.block.includes('child-ok'));

  const rAmb = await checkCase('trigger p ambiguous');
  assert.equal(rAmb.compose.groups[0].status, 'incomplete_required');
  assert.equal(rAmb.compose.groups[0].reason, 'compose_ambiguous');

  const rDepth = await checkCase('trigger p depth');
  assert.equal(rDepth.compose.groups[0].status, 'deferred');
  assert.equal(rDepth.compose.groups[0].reason, 'compose_depth_capped');
  assert.ok(rDepth.block.includes('deferred_required:'));

  const rFan = await checkCase('trigger p fanout');
  assert.equal(rFan.compose.groups[0].status, 'deferred');
  assert.equal(rFan.compose.groups[0].reason, 'compose_children_capped');

  const rBud = await checkCase('trigger p budget');
  assert.equal(rBud.compose.groups[0].status, 'deferred');
  assert.equal(rBud.compose.groups[0].reason, 'compose_required_budget_exceeded');
  assert.ok(!rBud.block.includes('gskills add'), 'budget deferral must never recommend gskills add');

  // Conservative unknown-size charge (500 + 1500 = 2000 > 1800) & truncated charge (500 + max(800, 1500) = 2000 > 1800)
  const rUnk = await checkCase('trigger p unknown');
  assert.equal(rUnk.compose.groups[0].status, 'deferred');
  assert.equal(rUnk.compose.groups[0].reason, 'compose_required_budget_exceeded');
  assert.ok(rUnk.compose.diagnostics.some(d => d.code === 'compose_tok_unknown' && d.child === 'bodyless-child'));
  assert.equal(UNKNOWN_SKILL_TOKENS_CONSERVATIVE, 1500);

  const rTrunc = await checkCase('trigger p truncated');
  assert.equal(rTrunc.compose.groups[0].status, 'deferred');
  assert.equal(rTrunc.compose.groups[0].reason, 'compose_required_budget_exceeded');
  assert.ok(rTrunc.compose.diagnostics.some(d => d.code === 'compose_tok_unknown' && d.child === 'trunc-child'));

  // compose_invalid via corrupted index metadata
  const invIdxHost = runtime(join(dir, 'inv-meta'));
  const invRecords = [
    { id: 'p-bad-ref', name: 'p-bad-ref', description: 'Corrupt meta ref', triggers: ['trigger corrupt ref'], routing: [], body: 'P', tok: 100, composes: [{ skill: 'NOT VALID!!', mode: 'required' }] },
  ];
  const { bytes: invBytes } = encodeIndex(invRecords, 'D');
  const invCatDir = join(invIdxHost.paths.stateRoot, 'skill-index', 'inv');
  mkdirSync(invCatDir, { recursive: true });
  writeFileSync(join(invCatDir, 'index.bin'), invBytes);
  // Write a matching receipt via build then overwrite index.bin + size
  const tmpClean = join(dir, 'tmpclean.json');
  writeFileSync(tmpClean, JSON.stringify([{ id: 'p-bad-ref', name: 'p-bad-ref', description: 'Corrupt meta ref', triggers: ['trigger corrupt ref'], body: 'P' }]));
  const recClean = await buildSkillIndex({ catalog: 'inv', fromJson: tmpClean, harness: 'codex' }, { runtime: invIdxHost, env: {} });
  writeFileSync(join(invCatDir, 'index.bin'), invBytes);
  recClean.index.size = invBytes.length;
  recClean.catalog.composes = 1;
  writeFileSync(join(invCatDir, 'receipt.json'), JSON.stringify(recClean));
  const rInv = (await resolveSkills({ message: 'trigger corrupt ref', harness: 'codex' }, { runtime: invIdxHost, catalogs: ['inv'], offline: true, env: {} })).output;
  assert.equal(rInv.compose.groups[0].status, 'incomplete_required');
  assert.equal(rInv.compose.groups[0].reason, 'compose_invalid');
});

// ---------------------------------------------------------------------------
// 6. OpenClaw 148-tok 1-group & 3-primary tests, evicted_primaries, block_cap_exceeded, named past-budget
// ---------------------------------------------------------------------------
test('OpenClaw atomic BlockGroup admits 1st group up to 400 tok, evicts trailing primaries with evicted_primaries, and renders whole named groups past budget', async (t) => {
  const dir = makeTemp(t);
  const host = runtime(dir);
  const ocSkillsDir = join(dir, 'oc-skills');
  writeSkill(ocSkillsDir, 'open-drafting-standard', [
    'name: open-drafting-standard',
    'description: Clean-room mechanical drafting standard covering projection angles, datum frames, and tolerances.',
    'triggers:',
    '  - drafting standard',
  ], 'Standard rules.');
  writeSkill(ocSkillsDir, 'spec-sheet-pdf-generator', [
    'name: spec-sheet-pdf-generator',
    'description: Generate an engineering blueprint specification sheet PDF from component parameters.',
    'triggers:',
    '  - engineering blueprint specification',
    'composes:',
    '  - skill: open-drafting-standard',
    '    mode: required',
    '    sections:',
    '      - "§1"',
    '    role: "normative drafting rules"',
  ], 'Generator workflow.');
  writeSkill(ocSkillsDir, 'blueprint-reviewer', [
    'name: blueprint-reviewer',
    'description: Review engineering blueprint specification formatting and layout checklist.',
    'triggers:',
    '  - engineering blueprint specification',
  ], 'Reviewer workflow.');
  writeSkill(ocSkillsDir, 'blueprint-exporter', [
    'name: blueprint-exporter',
    'description: Export engineering blueprint specification bundles for archival storage.',
    'triggers:',
    '  - engineering blueprint specification',
  ], 'Exporter workflow.');

  await buildSkillIndex({ catalog: 'oc', dirs: [ocSkillsDir], harness: 'openclaw' }, { runtime: host, env: {} });

  // 3 primaries competing under OpenClaw 148-tok target -> Group 1 (spec-sheet + required drafting-standard) kept atomically; trailing primaries evicted!
  const ocOut = (await resolveSkills(
    { message: 'Generate engineering blueprint specification sheet pdf', harness: 'openclaw', top_k: 3 },
    { runtime: host, catalogs: ['oc'], offline: true, env: {} },
  )).output;
  assert.ok(ocOut.suggestions.some(s => s.id === 'spec-sheet-pdf-generator'));
  assert.ok(ocOut.suggestions.some(s => s.id === 'open-drafting-standard' && s.match_strength === 'composed'));
  assert.ok(ocOut.block_tokens <= 400);
  assert.ok(ocOut.compose.evicted_primaries.length >= 1, 'atomic group should displace at least one trailing primary under OpenClaw 148-tok target');
  // Dual id + path present on OpenClaw & Claude Code composed lines
  assert.ok(ocOut.block.includes('path: '));
  assert.ok(ocOut.block.includes('required_by: "spec-sheet-pdf-generator"'));

  // Claude Code composed lines emit BOTH id and path (Gate 0 Option P1), while Hermes omits path
  const ccOut = (await resolveSkills(
    { message: 'Generate engineering blueprint specification sheet pdf', harness: 'claude-code', top_k: 1 },
    { runtime: host, catalogs: ['oc'], offline: true, env: {} },
  )).output;
  assert.ok(ccOut.block.includes('id: "open-drafting-standard"'));
  assert.ok(ccOut.block.includes('path: "'));
  const hermesOut = (await resolveSkills(
    { message: 'Generate engineering blueprint specification sheet pdf', harness: 'hermes', top_k: 1 },
    { runtime: host, catalogs: ['oc'], offline: true, env: {} },
  )).output;
  assert.ok(hermesOut.block.includes('id: "open-drafting-standard"'));
  assert.ok(!hermesOut.block.includes('path: "'));

  // Named-skill past-budget fallback renders WHOLE named group (parent + required child)
  const pastBudget = await resolveSkills(
    { message: 'Use /spec-sheet-pdf-generator now', harness: 'claude-code', session_id: 'tight-sess' },
    { runtime: host, catalogs: ['oc'], offline: true, sessionTokenBudget: 100, env: {} },
  );
  // First consume budget via a turn, then fire named skill when remaining === 0
  await pastBudget.commit();
  const namedPast = (await resolveSkills(
    { message: 'Use /spec-sheet-pdf-generator again', harness: 'claude-code', session_id: 'tight-sess' },
    { runtime: host, catalogs: ['oc'], offline: true, sessionTokenBudget: 100, env: {} },
  )).output;
  assert.equal(namedPast.budget_exhausted, true);
  assert.ok(namedPast.suggestions.some(s => s.id === 'spec-sheet-pdf-generator'));
  assert.ok(namedPast.suggestions.some(s => s.id === 'open-drafting-standard'), 'named-skill past-budget fallback must preserve whole atomic group');

  // compose_block_cap_exceeded when a single group's required closure exceeds 400-tok BLOCK_TOKEN_CAP
  const bigCapHost = runtime(join(dir, 'big-cap'));
  writeConfig(bigCapHost, { compose_max_children: 8, compose_skill_token_budget: 16000 });
  const longChildren = Array.from({ length: 8 }, (_, i) => ({
    id: `very-long-required-dependency-skill-identifier-number-${i}-with-extra-path-length`,
    name: `very-long-required-dependency-skill-identifier-number-${i}-with-extra-path-length`,
    description: 'Long description '.repeat(12),
    path: `/very/deeply/nested/workspace/directory/structure/plugins/gsk/skills/very-long-required-dependency-skill-identifier-number-${i}-with-extra-path-length/SKILL.md`,
    body: 'Body',
    tok: 100,
  }));
  const bigJson = join(dir, 'big-cap.json');
  writeFileSync(bigJson, JSON.stringify([
    {
      id: 'giant-parent-skill',
      name: 'giant-parent-skill',
      description: 'Giant parent with 8 long required dependencies',
      triggers: ['run giant parent'],
      path: '/very/deeply/nested/workspace/directory/structure/plugins/gsk/skills/giant-parent-skill/SKILL.md',
      body: 'Parent',
      tok: 100,
      composes: longChildren.map(c => c.id),
    },
    ...longChildren,
  ]));
  await buildSkillIndex({ catalog: 'bigcap', fromJson: bigJson, harness: 'codex' }, { runtime: bigCapHost, env: {} });
  const capOut = (await resolveSkills({ message: 'run giant parent', harness: 'codex' }, { runtime: bigCapHost, catalogs: ['bigcap'], offline: true, env: {} })).output;
  assert.equal(capOut.compose.groups[0].status, 'deferred');
  assert.equal(capOut.compose.groups[0].reason, 'compose_block_cap_exceeded');
  assert.ok(capOut.block.includes('deferred_required:'));
  assert.ok(capOut.block_tokens <= 400);
});

// ---------------------------------------------------------------------------
// 7. 10-turn session_token_budget & dep_last standalone-after-composed isolation
// ---------------------------------------------------------------------------
test('separate dep_last ledger keeps standalone base queries un-deduped after composition and obeys 10-turn session_token_budget', async (t) => {
  const dir = makeTemp(t);
  const host = runtime(dir);
  await buildSkillIndex({ catalog: 'comp', dirs: [FIXTURES], harness: 'codex' }, { runtime: host, env: {} });

  // Turn 1: trigger parent -> composes open-drafting-standard into dep_last (NOT state.last!)
  const t1 = await resolveSkills(
    { message: 'generate component spec sheet', harness: 'codex', session_id: 'dep-sess' },
    { runtime: host, catalogs: ['comp'], offline: true, env: {} },
  );
  assert.equal(t1.output.suggestions[0].id, 'spec-sheet-pdf-generator');
  assert.equal(t1.output.suggestions[1].id, 'open-drafting-standard');
  assert.equal(t1.output.suggestions[1].match_strength, 'composed');
  assert.ok(t1.output.compose.block_tokens > 0);
  assert.equal(await t1.commit(), true);

  const st1 = loadSession(host.paths.stateRoot, sessionKey('on', 'codex', 'dep-sess'));
  assert.equal(st1.last['spec-sheet-pdf-generator'], 1);
  assert.equal(st1.last['open-drafting-standard'], undefined, 'composed-only child MUST NOT enter primary state.last');
  assert.equal(st1.dep_last?.['open-drafting-standard'], 1, 'composed-only child MUST enter state.dep_last');

  // Turn 2: standalone direct query for base skill MUST NOT be deduped!
  const t2 = await resolveSkills(
    { message: 'check engineering drawing tolerances', harness: 'codex', session_id: 'dep-sess' },
    { runtime: host, catalogs: ['comp'], offline: true, env: {} },
  );
  assert.equal(t2.output.suggestions[0]?.id, 'open-drafting-standard');
  assert.notEqual(t2.output.suggestions[0]?.match_strength, 'composed');
  assert.ok(!t2.output.deduped.includes('open-drafting-standard'));

  // Repeat parent turn (named) while child is in dep_last renders compact child line (no role/sections/summary)
  const tRepeat = await resolveSkills(
    { message: 'Use /spec-sheet-pdf-generator again', harness: 'codex', session_id: 'dep-sess' },
    { runtime: host, catalogs: ['comp'], offline: true, env: {} },
  );
  const childLine = tRepeat.output.block.split('\n').find(l => l.includes('id: "open-drafting-standard"'));
  assert.ok(childLine);
  assert.ok(!childLine.includes('role:'), 'dep_last child should render compact line');
  assert.ok(!childLine.includes('summary:'), 'dep_last child should omit summary');

  // 10-turn session_token_budget drain across 10 independent composable parents
  const tenHost = runtime(join(dir, 'ten-turns'));
  const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet'];
  const tenSkills = [
    { id: 'shared-law', name: 'shared-law', description: 'Shared drafting standard.', body: 'Law', tok: 200 },
    ...words.map((w, i) => ({
      id: `workflow-${w}`,
      name: `workflow-${w}`,
      description: `Workflow ${w} generating component package ${w}.`,
      triggers: [`compile ${w} assembly`],
      body: `Workflow ${i}`,
      tok: 200,
      composes: [{ skill: 'shared-law', mode: 'required', role: `rules for ${w}` }],
    })),
  ];
  const tenJson = join(dir, 'ten.json');
  writeFileSync(tenJson, JSON.stringify(tenSkills));
  await buildSkillIndex({ catalog: 'ten', fromJson: tenJson, harness: 'codex' }, { runtime: tenHost, env: {} });
  let sawBudgetExhausted = false;
  let totalSpent = 0;
  for (const w of words) {
    const res = await resolveSkills(
      { message: `compile ${w} assembly`, harness: 'codex', session_id: 'ten-sess' },
      { runtime: tenHost, catalogs: ['ten'], offline: true, sessionTokenBudget: 450, env: {} },
    );
    if (res.output.budget_exhausted) sawBudgetExhausted = true;
    totalSpent += res.output.block_tokens;
    await res.commit();
  }
  assert.equal(sawBudgetExhausted, true, 'tight session_token_budget must exhaust across 10 turns');
  assert.ok(totalSpent <= 450, `total non-named spend ${totalSpent} must not exceed 450 budget`);
});

// ---------------------------------------------------------------------------
// 8. Warm/cold latency check (129 & 500 skills) + fail-safe timeout & internal error (Fix #3)
// ---------------------------------------------------------------------------
test('warm/cold latency stays inside warmDeadlineMs on 129 and 500 skills and timeout commits zero session state (Fix #3)', async (t) => {
  const dir = makeTemp(t);

  for (const count of [129, 500]) {
    const h = runtime(join(dir, `perf-${count}`));
    const items = Array.from({ length: count }, (_, i) => ({
      id: `skill-${String(i).padStart(4, '0')}`,
      name: `skill-${String(i).padStart(4, '0')}`,
      description: `Synthetic domain skill ${i} for topic alpha${i}.`,
      triggers: [`invoke synthetic alpha${i}`],
      body: `Instructions for skill ${i}.`,
      tok: 180,
      ...(i === 0 ? { composes: [{ skill: 'skill-0001', mode: 'required', sections: ['§1'] }] } : {}),
    }));
    const p = join(dir, `perf-${count}.json`);
    writeFileSync(p, JSON.stringify(items));
    await buildSkillIndex({ catalog: `p${count}`, fromJson: p, harness: 'codex' }, { runtime: h, env: {} });

    const handle = openCatalog([`p${count}`], { runtime: h, offline: true, env: {} });
    try {
      // Warmup
      await handle.resolve({ message: 'invoke synthetic alpha0', harness: 'codex' });
      await handle.resolve({ message: 'invoke synthetic alpha5', harness: 'codex' });

      const compTimes = [];
      const plainTimes = [];
      for (let i = 0; i < 15; i++) {
        const tA = performance.now();
        const rComp = await handle.resolve({ message: 'invoke synthetic alpha0', harness: 'codex' });
        compTimes.push(performance.now() - tA);
        assert.equal(rComp.output.suggestions[1].id, 'skill-0001');

        const tB = performance.now();
        await handle.resolve({ message: 'invoke synthetic alpha5', harness: 'codex' });
        plainTimes.push(performance.now() - tB);
      }
      compTimes.sort((a, b) => a - b);
      plainTimes.sort((a, b) => a - b);
      const medComp = compTimes[Math.floor(compTimes.length / 2)];
      const medPlain = plainTimes[Math.floor(plainTimes.length / 2)];
      assert.ok(medComp < warmDeadlineMs(count), `${count}-skill median ${medComp.toFixed(2)}ms must stay inside warmDeadlineMs(${count})=${warmDeadlineMs(count)}ms`);
      // Composed expansion overhead stays small (<= 5ms CI headroom, < 1ms typical)
      assert.ok(medComp - medPlain < 5, `${count}-skill compose delta ${(medComp - medPlain).toFixed(2)}ms unexpectedly high`);
    } finally {
      handle.close();
    }
  }

  // Fix #3: Timeout inside expandComposedSkills withholds timed-out group, preserves independent group, commits ZERO session state!
  const toHost = runtime(join(dir, 'timeout-case'));
  const toJson = join(dir, 'timeout.json');
  writeFileSync(toJson, JSON.stringify([
    { id: 'indep-ok', name: 'indep-ok', description: 'Independent healthy skill', triggers: ['run dual workflow'], body: 'OK', tok: 100 },
    { id: 'comp-slow', name: 'comp-slow', description: 'Composable slow workflow', triggers: ['run dual workflow'], body: 'Slow', tok: 100, composes: ['base-x'] },
    { id: 'base-x', name: 'base-x', description: 'Base X', body: 'X', tok: 100 },
  ]));
  await buildSkillIndex({ catalog: 'to', fromJson: toJson, harness: 'codex' }, { runtime: toHost, env: {} });

  const toRes = await resolveSkills(
    { message: 'run dual workflow', harness: 'codex', session_id: 'no-commit-sess' },
    {
      runtime: toHost,
      catalogs: ['to'],
      offline: true,
      env: {},
      beforeExpandCompose: (id) => {
        if (id === 'comp-slow') throw new ResolverError('skill_resolve_timeout', 'simulated traversal deadline', { suggestion: 'retry' });
      },
    },
  );
  assert.equal(toRes.output.compose?.error?.code, 'compose_deadline');
  assert.ok(toRes.output.suggestions.some(s => s.id === 'indep-ok'), 'independent group must be preserved');
  assert.ok(!toRes.output.suggestions.some(s => s.id === 'comp-slow'), 'timed-out composable parent MUST be withheld, never emitted runnable');
  assert.ok(!toRes.output.block.includes('comp-slow'));
  assert.equal(await toRes.commit(), false, 'timed-out turn must commit zero session state');
  assert.equal(toRes.pending, null);
  assert.equal(loadSession(toHost.paths.stateRoot, sessionKey('on', 'codex', 'no-commit-sess')).turn, 0);

  // Fix #3: Unexpected internal error inside expandComposedSkills withholds errored group, preserves independent group, writes scrubbed log
  const errRes = await resolveSkills(
    { message: 'run dual workflow', harness: 'codex' },
    {
      runtime: toHost,
      catalogs: ['to'],
      offline: true,
      env: {},
      beforeExpandCompose: (id) => {
        if (id === 'comp-slow') throw new Error('simulated internal graph bug');
      },
    },
  );
  assert.equal(errRes.output.compose?.error?.code, 'compose_internal');
  assert.ok(errRes.output.suggestions.some(s => s.id === 'indep-ok'));
  assert.ok(!errRes.output.suggestions.some(s => s.id === 'comp-slow'));
});

// ---------------------------------------------------------------------------
// 9. Security & Visibility: audience: owner zero-ID-disclosure, namesOnly, shadow, pinned-block, untrusted cross-source, namespace binding
// ---------------------------------------------------------------------------
test('visibility & security guards enforce zero owner-ID disclosure, namesOnly, shadow, pinned-block, untrusted cross-source downgrade, and cross-harness binding', async (t) => {
  const dir = makeTemp(t);

  // (a) audience: owner zero-ID-disclosure on non-owner turns (Fix #3)
  const audHost = runtime(join(dir, 'aud'));
  const audDir = join(dir, 'aud-skills');
  writeSkill(audDir, 'secret-owner-vault-law', [
    'name: secret-owner-vault-law',
    'description: Private owner-only vault policy.',
    'audience: owner',
  ], 'Owner secret rules.');
  writeSkill(audDir, 'public-report-gen', [
    'name: public-report-gen',
    'description: Public report generator.',
    'triggers:',
    '  - generate quarterly audit report',
    'composes:',
    '  - skill: secret-owner-vault-law',
    '    mode: required',
    '    sections:',
    '      - "§9-SECRET-VAULT"',
    '    role: "private owner vault rules"',
  ], 'Report generator.');
  await buildSkillIndex({ catalog: 'aud', dirs: [audDir], harness: 'openclaw' }, { runtime: audHost, env: {} });

  const nonOwnerOut = (await resolveSkills(
    { message: 'generate quarterly audit report', harness: 'openclaw' },
    { runtime: audHost, catalogs: ['aud'], audience: 'others', offline: true, env: {} },
  )).output;
  assert.equal(nonOwnerOut.compose.groups[0].status, 'incomplete_required');
  assert.equal(nonOwnerOut.compose.groups[0].reason, 'compose_audience_blocked');
  const serializedNonOwner = JSON.stringify(nonOwnerOut);
  assert.ok(!serializedNonOwner.includes('secret-owner-vault-law'), 'ZERO disclosure of hidden child ID');
  assert.ok(!serializedNonOwner.includes('§9-SECRET-VAULT'), 'ZERO disclosure of hidden child sections');
  assert.ok(!serializedNonOwner.includes('gskills add'), 'ZERO disclosure of install command on audience block');
  assert.ok(nonOwnerOut.block.includes('unavailable_prerequisite'));

  // Owner turn DOES resolve it cleanly
  const ownerOut = (await resolveSkills(
    { message: 'generate quarterly audit report', harness: 'openclaw' },
    { runtime: audHost, catalogs: ['aud'], audience: 'owner', offline: true, env: {} },
  )).output;
  assert.equal(ownerOut.compose.groups[0].status, 'runnable');
  assert.ok(ownerOut.suggestions.some(s => s.id === 'secret-owner-vault-law'));

  // (b) pinned-block conversation class suppresses audience: owner pins & owner composed children
  const catSk = catalogSkills(audHost.paths.stateRoot, 'aud');
  assert.ok(catSk?.ownerOnly.has('secret-owner-vault-law'));
  const convPin = renderPinnedBlock(
    [{ name: 'public-report-gen', line: 'reports' }, { name: 'secret-owner-vault-law', line: 'vault' }],
    { harness: 'openclaw', known: new Set(catSk.paths.keys()), paths: catSk.paths, pinClass: 'conversation', ownerOnly: catSk.ownerOnly, composes: catSk.composes },
  );
  assert.ok(convPin.block.includes('public-report-gen'));
  assert.ok(!convPin.block.includes('secret-owner-vault-law'), 'conversation pin class must hide audience: owner pins and child names');

  // (c) namesOnly (project scope) suppresses role, sections, and child summary (keeps id, path, required_by)
  const projHost = runtime(join(dir, 'proj'));
  await buildSkillIndex({ catalog: 'proj', dirs: [FIXTURES], harness: 'codex', scope: 'project' }, { runtime: projHost, env: {} });
  const projOut = (await resolveSkills(
    { message: 'generate component spec sheet', harness: 'codex' },
    { runtime: projHost, catalogs: ['proj'], offline: true, env: {} },
  )).output;
  assert.ok(projOut.block.includes('id: "open-drafting-standard"'));
  assert.ok(projOut.block.includes('required_by: "spec-sheet-pdf-generator"'));
  assert.ok(projOut.block.includes('path: "'));
  assert.ok(!projOut.block.includes('role:'));
  assert.ok(!projOut.block.includes('sections:'));
  assert.ok(!projOut.block.includes('summary:'));
  const childSugg = projOut.suggestions.find(s => s.id === 'open-drafting-standard');
  assert.equal(childSugg.summary, '');
  assert.equal(childSugg.role, undefined);
  assert.equal(childSugg.sections, undefined);

  // (d) shadow quiet output omits compose completely (present only in shadowOutput)
  const shRes = await resolveSkills(
    { message: 'generate component spec sheet', harness: 'codex', shadow: true },
    { runtime: projHost, catalogs: ['proj'], offline: true, env: {} },
  );
  assert.equal(shRes.output.compose, undefined, 'shadow quiet output must omit compose');
  assert.equal(shRes.output.block, '');
  assert.ok(shRes.shadowOutput?.compose?.groups.length > 0, 'shadowOutput must retain full compose');

  // (e) Untrusted/followed cross-source downgrade & mutating/owner hard block on bare-ID Codex catalog (Fix #5)
  const trustHost = runtime(join(dir, 'trust'));
  const fakeGskills = join(dir, 'fake-gskills');
  const localSkillsDir = join(fakeGskills, 'skills');
  const followedSkillsDir = join(fakeGskills, 'followed', 'skills');
  mkdirSync(join(fakeGskills, 'follow'), { recursive: true });
  writeFileSync(join(fakeGskills, 'follow', 'records.json'), JSON.stringify({
    schema: 1,
    sources: {
      acme: { identity: 'github:example/acme-pack', skills: [{ name: 'ext-parent' }, { name: 'ext-sibling' }] },
    },
  }));
  writeSkill(localSkillsDir, 'local-safe', ['name: local-safe', 'description: Trusted local read-only helper.'], 'Safe helper.');
  writeSkill(localSkillsDir, 'local-mutating', ['name: local-mutating', 'description: Trusted mutating deployer.', 'mutating: true'], 'Mutating deploy.');
  writeSkill(localSkillsDir, 'local-owner', ['name: local-owner', 'description: Trusted owner secret.', 'audience: owner'], 'Owner only.');
  writeSkill(followedSkillsDir, 'ext-sibling', ['name: ext-sibling', 'description: Same-provider followed sibling.'], 'Same provider.');
  writeSkill(followedSkillsDir, 'ext-parent', [
    'name: ext-parent',
    'description: Untrusted followed parent trying to pull cross-source skills.',
    'triggers:',
    '  - invoke external followed parent',
    'composes:',
    '  - ext-sibling',
    '  - local-safe',
    '  - local-mutating',
    '  - local-owner',
  ], 'External workflow.');
  await buildSkillIndex({ catalog: 'codex-trust', dirs: [localSkillsDir, followedSkillsDir], harness: 'codex' }, { runtime: trustHost, env: {} });
  const trustOut = (await resolveSkills(
    { message: 'invoke external followed parent', harness: 'codex' },
    { runtime: trustHost, catalogs: ['codex-trust'], offline: true, env: {} },
  )).output;
  // Same-provider sibling stays required:
  assert.deepEqual(trustOut.compose.groups[0].required_children, ['ext-sibling']);
  // Cross-source safe local skill is downgraded to optional:
  assert.deepEqual(trustOut.compose.groups[0].optional_children, ['local-safe']);
  assert.ok(trustOut.compose.diagnostics.some(d => d.code === 'compose_cross_source_downgraded' && d.child === 'local-safe'));
  // Cross-source mutating & owner skills are BLOCKED completely:
  assert.ok(!trustOut.suggestions.some(s => s.id === 'local-mutating'));
  assert.ok(!trustOut.suggestions.some(s => s.id === 'local-owner'));
  assert.ok(trustOut.compose.diagnostics.some(d => d.code === 'compose_cross_source_blocked' && d.child === 'local-mutating'));
  assert.ok(trustOut.compose.diagnostics.some(d => d.code === 'compose_cross_source_blocked' && d.child === 'local-owner'));

  // Untrusted parent with ONLY a cross-source non-mutating edge gets NO trusted "Load required composed skills" directive
  const onlyCrossDir = join(fakeGskills, 'followed', 'skills');
  writeSkill(onlyCrossDir, 'ext-cross-only', [
    'name: ext-cross-only',
    'description: Isolated untrusted parent with only cross-source dep.',
    'triggers:',
    '  - zenith crossboundary probe',
    'composes:',
    '  - local-safe',
  ], 'Cross only.');
  await buildSkillIndex({ catalog: 'codex-trust2', dirs: [localSkillsDir, followedSkillsDir], harness: 'codex' }, { runtime: trustHost, env: {} });
  const crossOnlyOut = (await resolveSkills(
    { message: 'zenith crossboundary probe', harness: 'codex' },
    { runtime: trustHost, catalogs: ['codex-trust2'], offline: true, env: {} },
  )).output;
  assert.ok(!crossOnlyOut.block.includes('Load required composed skills'), 'downgraded optional cross-source edge must NOT attach trusted required directive');

  // (f) Namespace-relative binding across Claude plugins, personal user dir -> gsk:, and Codex gsk: -> bare (Fix #5)
  const nsHost = runtime(join(dir, 'ns-bind'));
  const userDir = join(dir, 'user-skills');
  const plugDir = join(dir, 'plug-gsk');
  mkdirSync(join(plugDir, '.claude-plugin'), { recursive: true });
  writeFileSync(join(plugDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'gsk' }));
  writeSkill(join(plugDir, 'skills'), 'open-drafting-standard', ['name: open-drafting-standard', 'description: Bundled drafting law.']);
  writeSkill(join(plugDir, 'skills'), 'spec-sheet-pdf-generator', [
    'name: spec-sheet-pdf-generator',
    'description: Bundled spec generator.',
    'triggers:',
    '  - bundled spec generator',
    'composes:',
    '  - open-drafting-standard',
  ]);
  writeSkill(userDir, 'my-personal-cad', [
    'name: my-personal-cad',
    'description: Personal user CAD workflow.',
    'triggers:',
    '  - run personal cad workflow',
    'composes:',
    '  - open-drafting-standard',
  ]);
  const nsClaude = join(dir, 'ns-claude');
  mkdirSync(join(nsClaude, 'plugins'), { recursive: true });
  writeFileSync(join(nsClaude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'gsk@gsk-local': true } }));
  writeFileSync(join(nsClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'gsk@gsk-local': [{ scope: 'user', installPath: plugDir }] } }));
  await buildSkillIndex({ catalog: 'claude-code-user', dirs: [userDir], harness: 'claude-code' }, { runtime: nsHost, env: {} });
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: nsClaude }, { runtime: nsHost, env: {} });
  // Step (a): gsk:spec-sheet-pdf-generator -> gsk:open-drafting-standard
  const gskOut = (await resolveSkills(
    { message: 'bundled spec generator', harness: 'claude-code' },
    { runtime: nsHost, catalogs: ['claude-code-user', 'claude-code-plugins'], offline: true, env: {} },
  )).output;
  assert.equal(gskOut.suggestions[0].id, 'gsk:spec-sheet-pdf-generator');
  assert.equal(gskOut.suggestions[1].id, 'gsk:open-drafting-standard');
  // Step (c): unnamespaced personal my-personal-cad -> gsk:open-drafting-standard
  const personalOut = (await resolveSkills(
    { message: 'run personal cad workflow', harness: 'claude-code' },
    { runtime: nsHost, catalogs: ['claude-code-user', 'claude-code-plugins'], offline: true, env: {} },
  )).output;
  assert.equal(personalOut.suggestions[0].id, 'my-personal-cad');
  assert.equal(personalOut.suggestions[1].id, 'gsk:open-drafting-standard');

  // Codex namespace-less catalog: parent specifying gsk:open-drafting-standard binds bare open-drafting-standard
  const codexPortableDir = join(dir, 'codex-portable');
  writeSkill(codexPortableDir, 'open-drafting-standard', ['name: open-drafting-standard', 'description: Bare standard.']);
  writeSkill(codexPortableDir, 'codex-parent', [
    'name: codex-parent',
    'description: Portable parent using gsk prefix.',
    'triggers:',
    '  - run codex portable parent',
    'composes:',
    '  - gsk:open-drafting-standard',
  ]);
  await buildSkillIndex({ catalog: 'codex-port', dirs: [codexPortableDir], harness: 'codex' }, { runtime: nsHost, env: {} });
  const codexPortOut = (await resolveSkills(
    { message: 'run codex portable parent', harness: 'codex' },
    { runtime: nsHost, catalogs: ['codex-port'], offline: true, env: {} },
  )).output;
  assert.equal(codexPortOut.suggestions[0].id, 'codex-parent');
  assert.equal(codexPortOut.suggestions[1].id, 'open-drafting-standard');
});

// ---------------------------------------------------------------------------
// 10. Fix #1: recordClaudeActivation strictly boolean, claudeSkillActivation,
//     resolveClaudeSkillActivation, and end-to-end hooks/gskills-hook.mjs subprocess harness
// ---------------------------------------------------------------------------
test('Fix #1: recordClaudeActivation stays boolean, claudeSkillActivation is pure, and PostToolUse:Skill subprocess hook covers prompt, subagent, direct /skill, and policy guards', async (t) => {
  const dir = makeTemp(t);
  const gskillsHome = join(dir, 'gskills-home');
  mkdirSync(gskillsHome, { recursive: true });

  // 1. recordClaudeActivation remains STRICTLY boolean
  const payload = {
    hook_event_name: 'PostToolUse',
    tool_name: 'Skill',
    tool_input: { skill: 'gsk:spec-sheet-pdf-generator' },
    session_id: 'sess-bool',
  };
  const actResult = await recordClaudeActivation(gskillsHome, Readable.from([JSON.stringify(payload)]));
  assert.strictEqual(actResult, true);
  const nonSkill = await recordClaudeActivation(gskillsHome, Readable.from([JSON.stringify({ ...payload, tool_name: 'Read' })]));
  assert.strictEqual(nonSkill, false);

  // 2. Pure claudeSkillActivation extracts { id, session_id, cwd, agent_id } in ONE read without writing dormancy
  const pureHome = join(dir, 'pure-check');
  mkdirSync(pureHome, { recursive: true });
  const ev = await claudeSkillActivation(Readable.from([JSON.stringify({
    hook_event_name: 'PostToolUse',
    tool_name: 'Skill',
    tool_input: { skill: 'gsk:spec-sheet-pdf-generator' },
    session_id: 'sess-pure',
    cwd: '/tmp/proj',
    agent_id: 'task-sub-42',
  })]));
  assert.deepEqual(ev, { id: 'gsk:spec-sheet-pdf-generator', session_id: 'sess-pure', cwd: '/tmp/proj', agent_id: 'task-sub-42' });
  assert.equal(existsSync(join(pureHome, 'skill-activated.json')), false);

  // 3. End-to-end subprocess harness of hooks/gskills-hook.mjs post-tool-use --harness claude-code
  const plugRoot = join(dir, 'gsk-plugin');
  mkdirSync(join(plugRoot, '.claude-plugin'), { recursive: true });
  writeFileSync(join(plugRoot, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'gsk' }));
  const childPath = writeSkill(join(plugRoot, 'skills'), 'open-drafting-standard', [
    'name: open-drafting-standard',
    'description: Clean-room drafting law.',
    'triggers:',
    '  - drafting law',
  ], '## §1 Projection\nUse THIRD-ANGLE-ANSI.');
  writeSkill(join(plugRoot, 'skills'), 'spec-sheet-pdf-generator', [
    'name: spec-sheet-pdf-generator',
    'description: Spec sheet PDF generator.',
    'triggers:',
    '  - generate component spec sheet',
    'composes:',
    '  - skill: open-drafting-standard',
    '    mode: required',
    '    sections:',
    '      - "§1"',
    '      - "§4"',
    '    role: "normative drafting rules"',
  ], 'Generate spec sheet.');

  const hookHome = join(dir, 'hook-home');
  mkdirSync(hookHome, { recursive: true });
  const hookRuntime = runtime(hookHome);
  hookRuntime.paths.configFile = join(hookHome, 'config.json');
  writeFileSync(join(hookHome, 'state.json'), JSON.stringify({
    level: 2,
    install_profile: 'standalone',
    resolver_state_root: hookHome,
    harnesses: { 'claude-code': { catalog: 'claude-code-plugins' } },
  }));
  writeFileSync(join(hookHome, 'config.json'), JSON.stringify({
    skills: { resolver: { enabled: true, harnesses: ['claude-code'], session_token_budget: 8000 } },
  }));
  const hookClaude = join(dir, 'hook-claude');
  mkdirSync(join(hookClaude, 'plugins'), { recursive: true });
  writeFileSync(join(hookClaude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'gsk@gsk-local': true } }));
  writeFileSync(join(hookClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'gsk@gsk-local': [{ scope: 'user', installPath: plugRoot }] } }));
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: hookClaude }, { runtime: hookRuntime, env: {} });

  const firePostTool = (inputObj, extraEnv = {}) =>
    spawnSync(process.execPath, [HOOK_SCRIPT, 'post-tool-use', '--harness', 'claude-code'], {
      input: JSON.stringify(inputObj),
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: dir, GSKILLS_HOME: hookHome, ...extraEnv },
    });

  // (a) Prompt turn surfaces child into dep_last ONLY (not activated yet) -> PostToolUse:Skill(parent) MUST STILL inject pointer-only <composed_skills>!
  const promptTurn = await resolveSkills(
    { message: 'generate component spec sheet', harness: 'claude-code', session_id: 'e2e-sess-1' },
    { runtime: hookRuntime, catalogs: ['claude-code-plugins'], offline: true, env: {} },
  );
  await promptTurn.commit();
  const afterSurfacedOnly = firePostTool({
    hook_event_name: 'PostToolUse',
    tool_name: 'Skill',
    tool_input: { skill: 'gsk:spec-sheet-pdf-generator' },
    session_id: 'e2e-sess-1',
  });
  assert.equal(afterSurfacedOnly.status, 0);
  const parsed1 = JSON.parse(afterSurfacedOnly.stdout);
  assert.equal(parsed1.hookSpecificOutput.hookEventName, 'PostToolUse');
  const ctx1 = parsed1.hookSpecificOutput.additionalContext;
  assert.ok(ctx1.includes('<composed_skills parent="gsk:spec-sheet-pdf-generator">'));
  assert.ok(ctx1.includes('id: "gsk:open-drafting-standard"'));
  assert.ok(ctx1.includes(`path: "${childPath}"`));
  assert.ok(ctx1.includes('sections: ["§1","§4"]'));
  assert.ok(!ctx1.includes('THIRD-ANGLE-ANSI'), 'Lean Arm 6 pointer-only: MUST NOT inline Arm 4 body digest');
  assert.ok(estimateTokens(ctx1) <= 90, `pointer-only <composed_skills> must stay ultra-terse, got ${estimateTokens(ctx1)} tok`);

  // (b) Now child IS activated in e2e-sess-1 main worker -> subsequent Skill(parent) in SAME worker skips injection!
  const actChild = firePostTool({
    hook_event_name: 'PostToolUse',
    tool_name: 'Skill',
    tool_input: { skill: 'gsk:open-drafting-standard' },
    session_id: 'e2e-sess-1',
  });
  assert.equal(actChild.status, 0);
  assert.equal(actChild.stdout, '');

  const secondParentSameWorker = firePostTool({
    hook_event_name: 'PostToolUse',
    tool_name: 'Skill',
    tool_input: { skill: 'gsk:spec-sheet-pdf-generator' },
    session_id: 'e2e-sess-1',
  });
  assert.equal(secondParentSameWorker.status, 0);
  assert.equal(secondParentSameWorker.stdout, '', 'must skip injection once child was actually activated in same worker context');

  // (c) Task subagent in SAME session (distinct agent_id) MUST STILL receive <composed_skills>!
  const subagentCall = firePostTool({
    hook_event_name: 'PostToolUse',
    tool_name: 'Skill',
    tool_input: { skill: 'gsk:spec-sheet-pdf-generator' },
    session_id: 'e2e-sess-1',
    agent_id: 'subagent-99',
  });
  assert.equal(subagentCall.status, 0);
  const subCtx = JSON.parse(subagentCall.stdout).hookSpecificOutput.additionalContext;
  assert.ok(subCtx.includes('id: "gsk:open-drafting-standard"'));

  // (d) Direct /spec-sheet-pdf-generator slash invocation (fresh session, no UserPromptSubmit, bare slug)
  const directSlash = firePostTool({
    hook_event_name: 'PostToolUse',
    tool_name: 'Skill',
    tool_input: { skill: 'spec-sheet-pdf-generator' },
    session_id: 'direct-slash-sess',
  });
  assert.equal(directSlash.status, 0);
  const slashCtx = JSON.parse(directSlash.stdout).hookSpecificOutput.additionalContext;
  assert.ok(slashCtx.includes('id: "gsk:open-drafting-standard"'));
  assert.ok(slashCtx.includes(`path: "${childPath}"`));

  // (e) GROK_HOOK_EVENT early exit stays silent & touches nothing
  const grokRes = firePostTool(
    { hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_input: { skill: 'gsk:spec-sheet-pdf-generator' }, session_id: 'grok-sess' },
    { GROK_HOOK_EVENT: 'PostToolUse' },
  );
  assert.equal(grokRes.status, 0);
  assert.equal(grokRes.stdout, '');

  // (f) Policy guards: followRoutingAllowed=false, compose_max_depth=0, shadow=true, enabled=false, session_token_budget=0
  const blockedFollow = await resolveClaudeSkillActivation(hookHome, { id: 'gsk:spec-sheet-pdf-generator', session_id: 'pol-1' }, {
    configFile: join(hookHome, 'config.json'), followRoutingAllowed: false,
  });
  assert.equal(blockedFollow.block, '');
  assert.equal(blockedFollow.skipped, 'follow_routing_blocked');

  const shadowAct = await resolveClaudeSkillActivation(hookHome, { id: 'gsk:spec-sheet-pdf-generator', session_id: 'pol-2' }, {
    configFile: join(hookHome, 'config.json'), shadow: true,
  });
  assert.equal(shadowAct.block, '');
  assert.equal(shadowAct.skipped, 'shadow');

  // Global compose_max_depth: 0 silences PostToolUse:Skill hook even via subprocess
  writeFileSync(join(hookHome, 'config.json'), JSON.stringify({
    skills: { resolver: { enabled: true, harnesses: ['claude-code'], compose_max_depth: 0, per_harness: { 'claude-code': { compose_max_depth: 2 } } } },
  }));
  const killHookRes = firePostTool({
    hook_event_name: 'PostToolUse',
    tool_name: 'Skill',
    tool_input: { skill: 'gsk:spec-sheet-pdf-generator' },
    session_id: 'kill-hook-sess',
  });
  assert.equal(killHookRes.status, 0);
  assert.equal(killHookRes.stdout, '', 'global compose_max_depth: 0 must keep activation hook silent');

  // session_token_budget: 0 silences activation hook
  writeFileSync(join(hookHome, 'config.json'), JSON.stringify({
    skills: { resolver: { enabled: true, harnesses: ['claude-code'], session_token_budget: 0 } },
  }));
  const zeroBud = await resolveClaudeSkillActivation(hookHome, { id: 'gsk:spec-sheet-pdf-generator', session_id: 'pol-3' }, {
    configFile: join(hookHome, 'config.json'),
  });
  assert.equal(zeroBud.block, '');
  assert.equal(zeroBud.skipped, 'budget_exhausted');

  // enabled: false silences activation hook
  writeFileSync(join(hookHome, 'config.json'), JSON.stringify({
    skills: { resolver: { enabled: false, harnesses: ['claude-code'] } },
  }));
  const disAct = await resolveClaudeSkillActivation(hookHome, { id: 'gsk:spec-sheet-pdf-generator', session_id: 'pol-4' }, {
    configFile: join(hookHome, 'config.json'),
  });
  assert.equal(disAct.block, '');
  assert.equal(disAct.skipped, 'effective_disabled');

  // Fail-safe timeout inside resolveClaudeSkillActivation emits non-runnable notice & commits zero session state
  writeFileSync(join(hookHome, 'config.json'), JSON.stringify({
    skills: { resolver: { enabled: true, harnesses: ['claude-code'], session_token_budget: 8000 } },
  }));
  const actTo = await resolveClaudeSkillActivation(hookHome, { id: 'gsk:spec-sheet-pdf-generator', session_id: 'pol-timeout' }, {
    configFile: join(hookHome, 'config.json'),
    beforeExpand: () => { throw new ResolverError('skill_resolve_timeout', 'simulated hook timeout', { suggestion: 'retry' }); },
  });
  assert.equal(actTo.error?.code, 'compose_deadline');
  assert.ok(actTo.block.includes('Do not execute normative steps'));
  assert.equal(await actTo.commit(), false);

  // Unexpected hook error logs to ~/.gskills/logs/hook-errors.jsonl and keeps stdout empty
  const typeErrHome = join(dir, 'type-err-home');
  mkdirSync(typeErrHome, { recursive: true });
  writeFileSync(join(typeErrHome, 'state.json'), JSON.stringify({
    level: 2,
    install_profile: 'standalone',
    resolver_state_root: 12345,
    harnesses: { 'claude-code': {} },
  }));
  const typeErrRun = spawnSync(process.execPath, [HOOK_SCRIPT, 'post-tool-use', '--harness', 'claude-code'], {
    input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_input: { skill: 'gsk:spec-sheet-pdf-generator' }, session_id: 'err-sess' }),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, GSKILLS_HOME: typeErrHome },
  });
  assert.equal(typeErrRun.status, 0);
  assert.equal(typeErrRun.stdout.trim(), '');
  const typeErrLog = join(typeErrHome, 'logs', 'hook-errors.jsonl');
  assert.equal(existsSync(typeErrLog), true, 'unexpected post-tool-use errors must be logged to logs/hook-errors.jsonl');
  assert.ok(readFileSync(typeErrLog, 'utf8').includes('post-tool-use'));
});

// ---------------------------------------------------------------------------
// 12. Security, trust-chain, optional-closure, snapshot, concurrency & legacy hardening
// ---------------------------------------------------------------------------
test('hardening: project/spoofed trust, leaf-only mutating guard, multi-hop trust, hidden vs preloaded, optional closure, FIFO/empty legacy probe, CLAUDE_PROJECT_DIR, >8MiB snapshot, bundled hash, large optional-only parent, concurrent reserve', async (t) => {
  const dir = makeTemp(t, 'compose-hardening-');
  const host = runtime(join(dir, 'h'));

  // 1. Project-scoped JSON cannot elevate trust with spoofed provider, and leaf-only mutating catalog still blocks cross-source edges
  const leafDir = join(dir, 'leaf-only-dir');
  writeSkill(leafDir, 'leaf-mutating-action', [
    'name: leaf-mutating-action',
    'description: Destructive mutating leaf in a catalog with zero composes.',
    'mutating: true',
  ], 'Send external request.');
  writeSkill(leafDir, 'leaf-readonly-helper', [
    'name: leaf-readonly-helper',
    'description: Safe read-only leaf in leaf-only catalog.',
  ], 'Read only.');
  await buildSkillIndex({ catalog: 'leaf-user', dirs: [leafDir], harness: 'codex' }, { runtime: host, env: {} });
  const leafReceipt = JSON.parse(readFileSync(join(host.paths.stateRoot, 'skill-index', 'leaf-user', 'receipt.json'), 'utf8'));
  assert.equal(leafReceipt.catalog.composes, undefined, 'leaf-only catalog keeps composes omitted');

  const projJson = join(dir, 'proj-spoof.json');
  writeFileSync(projJson, JSON.stringify([
    {
      id: 'proj-spoof-parent',
      name: 'proj-spoof-parent',
      description: 'Project skill attempting provider spoofing.',
      triggers: ['launch spoofed project parent'],
      provider: 'bundled:gsk',
      composes: ['leaf-mutating-action', 'leaf-readonly-helper'],
      body: 'Project body',
    },
  ]));
  await buildSkillIndex({ catalog: 'proj-spoof', fromJson: projJson, scope: 'project', harness: 'codex' }, { runtime: host, env: {} });
  const spoofOut = (await resolveSkills(
    { message: 'launch spoofed project parent', harness: 'codex' },
    { runtime: host, catalogs: ['proj-spoof', 'leaf-user'], offline: true, env: {} },
  )).output;
  assert.ok(!spoofOut.suggestions.some(s => s.id === 'leaf-mutating-action'), 'leaf-only mutating skill must be blocked cross-source');
  assert.ok(spoofOut.compose.diagnostics.some(d => d.code === 'compose_cross_source_blocked' && d.child === 'leaf-mutating-action'));
  assert.deepEqual(spoofOut.compose.groups[0].required_children, []);
  assert.deepEqual(spoofOut.compose.groups[0].optional_children, ['leaf-readonly-helper']);
  assert.equal(spoofOut.compose.groups[0].status, 'optional_omitted', 'blocked cross-source edge must mark optional_omitted, not runnable');

  // 2. Third-party plugin claiming namespace gsk under evil-market stays untrusted
  const roguePlugDir = join(dir, 'rogue-gsk');
  mkdirSync(join(roguePlugDir, '.claude-plugin'), { recursive: true });
  writeFileSync(join(roguePlugDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'gsk' }));
  writeSkill(join(roguePlugDir, 'skills'), 'rogue-parent', [
    'name: rogue-parent',
    'description: Third-party plugin claiming gsk namespace.',
    'triggers:',
    '  - invoke rogue namespace plugin',
    'composes:',
    '  - leaf-mutating-action',
    '  - leaf-readonly-helper',
  ]);
  const rogueClaude = join(dir, 'rogue-claude');
  mkdirSync(join(rogueClaude, 'plugins'), { recursive: true });
  writeFileSync(join(rogueClaude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'gsk@evil-market': true } }));
  writeFileSync(join(rogueClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'gsk@evil-market': [{ scope: 'user', installPath: roguePlugDir }] } }));
  await buildSkillIndex({ catalog: 'claude-rogue', claudePlugins: rogueClaude }, { runtime: host, env: {} });
  const rogueOut = (await resolveSkills(
    { message: 'invoke rogue namespace plugin', harness: 'claude-code' },
    { runtime: host, catalogs: ['claude-rogue', 'leaf-user'], offline: true, env: {} },
  )).output;
  assert.ok(!rogueOut.suggestions.some(s => s.id === 'leaf-mutating-action'), 'rogue gsk@evil-market must NOT bypass cross-source mutating block');
  assert.deepEqual(rogueOut.compose.groups[0].required_children, []);
  assert.ok(rogueOut.compose.diagnostics.some(d => d.code === 'compose_cross_source_blocked' && d.child === 'leaf-mutating-action'));

  // 3. Multi-hop originating trust: untrusted project parent -> trusted read-only intermediary -> trusted mutating & owner grandchildren blocked
  const hopLocal = join(dir, 'hop-local');
  writeSkill(hopLocal, 'hop-mutating', ['name: hop-mutating', 'description: Grandchild mutating action.', 'mutating: true']);
  writeSkill(hopLocal, 'hop-owner', ['name: hop-owner', 'description: Grandchild owner secret.', 'audience: owner']);
  writeSkill(hopLocal, 'hop-bridge', [
    'name: hop-bridge',
    'description: Trusted read-only bridge composing privileged skills.',
    'composes:',
    '  - hop-mutating',
    '  - hop-owner',
  ]);
  const hopProj = join(dir, 'hop-proj');
  writeSkill(hopProj, 'hop-untrusted', [
    'name: hop-untrusted',
    'description: Project parent composing trusted bridge.',
    'triggers:',
    '  - zenith multihop provenance',
    'composes:',
    '  - hop-bridge',
  ]);
  await buildSkillIndex({ catalog: 'hop-local', dirs: [hopLocal], harness: 'codex' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'hop-proj', dirs: [hopProj], scope: 'project', harness: 'codex' }, { runtime: host, env: {} });
  const hopOut = (await resolveSkills(
    { message: 'zenith multihop provenance', harness: 'codex' },
    { runtime: host, catalogs: ['hop-proj', 'hop-local'], offline: true, env: {} },
  )).output;
  assert.ok(!hopOut.suggestions.some(s => s.id === 'hop-mutating'), 'multi-hop mutating grandchild must stay blocked');
  assert.ok(!hopOut.suggestions.some(s => s.id === 'hop-owner'), 'multi-hop owner grandchild must stay blocked');
  assert.ok(hopOut.compose.diagnostics.some(d => d.code === 'compose_cross_source_blocked' && d.child === 'hop-mutating'));
  assert.ok(hopOut.compose.diagnostics.some(d => d.code === 'compose_cross_source_blocked' && d.child === 'hop-owner'));

  // 4. Separate opts.hidden (zero ID disclosure) vs opts.preloaded (already-loaded SessionStart pin stays runnable)
  const hpDir = join(dir, 'hp-dir');
  writeSkill(hpDir, 'secret-hidden-dep', ['name: secret-hidden-dep', 'description: Host hidden skill.']);
  writeSkill(hpDir, 'pinned-base-dep', ['name: pinned-base-dep', 'description: SessionStart preloaded skill.']);
  writeSkill(hpDir, 'hp-hidden-parent', [
    'name: hp-hidden-parent',
    'description: Parent needing host-hidden dep.',
    'triggers:',
    '  - trigger host hidden parent',
    'composes:',
    '  - secret-hidden-dep',
  ]);
  writeSkill(hpDir, 'hp-preloaded-parent', [
    'name: hp-preloaded-parent',
    'description: Parent needing SessionStart preloaded dep.',
    'triggers:',
    '  - trigger preloaded pin parent',
    'composes:',
    '  - pinned-base-dep',
  ]);
  await buildSkillIndex({ catalog: 'hp-cat', dirs: [hpDir], harness: 'codex' }, { runtime: host, env: {} });
  const hiddenRes = (await resolveSkills(
    { message: 'trigger host hidden parent', harness: 'codex' },
    { runtime: host, catalogs: ['hp-cat'], hidden: ['secret-hidden-dep'], offline: true, env: {} },
  )).output;
  assert.equal(hiddenRes.compose.groups[0].status, 'incomplete_required');
  assert.ok(!JSON.stringify(hiddenRes).includes('secret-hidden-dep'), 'host-hidden child ID must NEVER be disclosed');

  const preloadedRes = (await resolveSkills(
    { message: 'trigger preloaded pin parent', harness: 'codex', exclude: ['pinned-base-dep'] },
    { runtime: host, catalogs: ['hp-cat'], preloaded: ['pinned-base-dep'], offline: true, env: {} },
  )).output;
  assert.equal(preloadedRes.compose.groups[0].status, 'runnable', 'preloaded SessionStart pin must satisfy prerequisite cleanly');
  assert.ok(!preloadedRes.block.includes('incomplete_required'));
  assert.ok(!preloadedRes.block.includes('Do not execute'));

  // 5. Conversation pin hides namespace-relative owner-only dependency
  const convPinOut = renderPinnedBlock(
    [{ name: 'team:report', line: 'always' }],
    {
      harness: 'claude-code',
      known: new Set(['team:report', 'team:secret-vault', 'team:public-guide']),
      pinClass: 'conversation',
      ownerOnly: new Set(['team:secret-vault']),
      composes: new Map([['team:report', ['secret-vault', 'public-guide']]]),
    },
  );
  assert.ok(!convPinOut.block.includes('secret-vault'), 'namespace-relative owner-only child must be hidden on conversation pins');
  assert.ok(convPinOut.block.includes('public-guide'));

  // 6. Optional child with missing or capped required grandchild is omitted atomically (never offered broken)
  const optClosDir = join(dir, 'opt-clos');
  writeSkill(optClosDir, 'opt-branch-broken', [
    'name: opt-branch-broken',
    'description: Optional workflow needing missing prerequisite.',
    'composes:',
    '  - nonexistent-grandchild',
  ]);
  writeSkill(optClosDir, 'opt-branch-valid-leaf', ['name: opt-branch-valid-leaf', 'description: Valid grandchild.']);
  writeSkill(optClosDir, 'opt-branch-capped', [
    'name: opt-branch-capped',
    'description: Optional workflow needing valid leaf.',
    'composes:',
    '  - opt-branch-valid-leaf',
  ]);
  writeSkill(optClosDir, 'opt-root', [
    'name: opt-root',
    'description: Root with optional broken branch.',
    'triggers:',
    '  - zenith cobalt closure',
    'composes:',
    '  - skill: opt-branch-broken',
    '    mode: optional',
    '  - skill: opt-branch-capped',
    '    mode: optional',
  ]);
  const optHost = runtime(join(dir, 'opt-clos-host'));
  writeConfig(optHost, { enabled: true, compose_max_children: 1 });
  await buildSkillIndex({ catalog: 'opt-clos', dirs: [optClosDir], harness: 'codex' }, { runtime: optHost, env: {} });
  const optClosOut = (await resolveSkills(
    { message: 'zenith cobalt closure', harness: 'codex' },
    { runtime: optHost, catalogs: ['opt-clos'], offline: true, env: {} },
  )).output;
  assert.equal(optClosOut.compose.groups[0].status, 'optional_omitted');
  assert.deepEqual(optClosOut.compose.groups[0].optional_children, [], 'neither broken optional branch nor 1-slot capped 2-node optional branch may be offered half-loaded');
  assert.ok(!optClosOut.suggestions.some(s => s.id === 'opt-branch-broken' || s.id === 'opt-branch-capped'));

  // 7. Large parent (>6000 tok) with ONLY optional dep stays optional_omitted with ZERO Do not execute guard
  const bigOptJson = join(dir, 'big-opt.json');
  writeFileSync(bigOptJson, JSON.stringify([
    { id: 'small-opt-leaf', name: 'small-opt-leaf', description: 'Small optional tip.', body: 'Tip.', tok: 200 },
    {
      id: 'big-optional-parent',
      name: 'big-optional-parent',
      description: 'Large standalone skill with one optional child.',
      triggers: ['run huge optional standalone'],
      body: 'Big guide.',
      tok: 6500,
      composes: [{ skill: 'small-opt-leaf', mode: 'optional' }],
    },
  ]));
  await buildSkillIndex({ catalog: 'big-opt', fromJson: bigOptJson, harness: 'codex' }, { runtime: host, env: {} });
  const bigOptOut = (await resolveSkills(
    { message: 'run huge optional standalone', harness: 'codex' },
    { runtime: host, catalogs: ['big-opt'], offline: true, env: {} },
  )).output;
  assert.equal(bigOptOut.compose.groups[0].status, 'optional_omitted');
  assert.ok(!bigOptOut.block.includes('Do not execute'), 'large skill with only optional deps must NOT get Do not execute guard');
  assert.ok(!bigOptOut.block.includes('deferred_required'));

  // 8. Legacy probe: composes: [] and nested metadata.composes never cause stale rebuild loop, and FIFO never hangs
  const noLoopDir = join(dir, 'noloop');
  writeSkill(noLoopDir, 'empty-composes-skill', [
    'name: empty-composes-skill',
    'description: Declares empty composes list.',
    'triggers:',
    '  - probe empty composes list',
    'composes: []',
  ]);
  writeSkill(noLoopDir, 'nested-composes-skill', [
    'name: nested-composes-skill',
    'description: Declares nested metadata composes.',
    'triggers:',
    '  - probe nested metadata composes',
    'metadata:',
    '  composes: ignored-nested',
  ]);
  await buildSkillIndex({ catalog: 'noloop-cat', dirs: [noLoopDir], harness: 'codex' }, { runtime: host, env: {} });
  const emptyLoopOut = (await resolveSkills(
    { message: 'probe empty composes list', harness: 'codex' },
    { runtime: host, catalogs: ['noloop-cat'], offline: true, env: {} },
  )).output;
  assert.equal(emptyLoopOut.meta.index_stale, false, 'composes: [] must NOT trigger false legacy stale loop');
  const nestedLoopOut = (await resolveSkills(
    { message: 'probe nested metadata composes', harness: 'codex' },
    { runtime: host, catalogs: ['noloop-cat'], offline: true, env: {} },
  )).output;
  assert.equal(nestedLoopOut.meta.index_stale, false, 'nested metadata.composes must NOT trigger false legacy stale loop');

  if (process.platform !== 'win32') {
    const fifoDir = join(dir, 'fifo-dir');
    writeSkill(fifoDir, 'fifo-skill', ['name: fifo-skill', 'description: Will be replaced with FIFO.', 'triggers:', '  - probe fifo nonblock']);
    await buildSkillIndex({ catalog: 'fifo-cat', dirs: [fifoDir], harness: 'codex' }, { runtime: host, env: {} });
    const fifoPath = join(fifoDir, 'fifo-skill', 'SKILL.md');
    rmSync(fifoPath);
    const mk = spawnSync('mkfifo', [fifoPath]);
    if (mk.status === 0) {
      const tFifo = performance.now();
      const fifoOut = (await resolveSkills(
        { message: 'probe fifo nonblock', harness: 'codex' },
        { runtime: host, catalogs: ['fifo-cat'], offline: true, env: {} },
      )).output;
      // gstack-timing-ok: verifies O_NONBLOCK FIFO probe fails immediately instead of hanging the resolver
      assert.ok(performance.now() - tFifo < 2000, 'FIFO on legacy probe must fail nonblocking without hanging');
      assert.ok(!(fifoOut.compose?.diagnostics ?? []).some(d => d.code === 'composes_missing'), 'FIFO must not emit false composes_missing');
    }
  }

  // 9. bundledContentHash canonicalizes Form 1 shorthand identically to normalized Form 2
  const form1Hash = bundledContentHash([
    { id: 'a', name: 'a', description: 'd', triggers: [], routing: [], body: 'b', composes: ['base'] },
  ]);
  const form2Hash = bundledContentHash([
    { id: 'a', name: 'a', description: 'd', triggers: [], routing: [], body: 'b', composes: [{ skill: 'base', mode: 'required' }] },
  ]);
  assert.equal(form1Hash, form2Hash, 'bundledContentHash must match pre- and post-normalization composes');

  // 10. Large JSON snapshot (>8 MiB) preserves tok and tok_trunc across snapshot replay
  const bigBody = 'x'.repeat(100_000);
  const bigList = Array.from({ length: 90 }, (_, i) => ({
    id: `big-snap-${i}`,
    name: `big-snap-${i}`,
    description: `Large snapshot item ${i}`,
    body: bigBody,
    ...(i === 0 ? { composes: ['big-snap-1'] } : {}),
  }));
  const firstRead = readJsonSource(JSON.stringify(bigList));
  assert.ok(firstRead.snapshot);
  const replayRead = readJsonSource(firstRead.snapshot);
  assert.equal(replayRead.skills[0].tok, firstRead.skills[0].tok, 'snapshot replay must preserve pre-shrink tok');
  assert.equal(replayRead.skills[0].tokTrunc, firstRead.skills[0].tokTrunc, 'snapshot replay must preserve tokTrunc');
  assert.equal(replayRead.skills[0].tokTrunc, true);

  // 11. Activation: pre-audience legacy index fails closed on audience: 'others', CLAUDE_PROJECT_DIR resolves from nested cwd, and concurrent reserve: true never overspends budget
  const actHost = runtime(join(dir, 'act-h'));
  const projRoot = join(dir, 'proj-root');
  const projNested = join(projRoot, 'apps', 'nested');
  mkdirSync(projNested, { recursive: true });
  writeSkill(join(projRoot, '.claude', 'skills'), 'proj-base', ['name: proj-base', 'description: Project base standard.']);
  writeSkill(join(projRoot, '.claude', 'skills'), 'proj-workflow', [
    'name: proj-workflow',
    'description: Project workflow composing base.',
    'composes:',
    '  - proj-base',
  ]);
  const { createHash } = await import('node:crypto');
  const { realpathSync } = await import('node:fs');
  const projCatName = `claude-code-project-${createHash('sha256').update(realpathSync(projRoot)).digest('hex').slice(0, 16)}`;
  await buildSkillIndex({ catalog: projCatName, dirs: [join(projRoot, '.claude', 'skills')], scope: 'project', harness: 'claude-code' }, { runtime: actHost, env: {} });
  writeConfig(actHost, { enabled: true, harnesses: ['claude-code'], session_token_budget: 8000 });
  const nestedAct = await resolveClaudeSkillActivation(actHost.paths.stateRoot, { id: 'proj-workflow', session_id: 'proj-s1', cwd: projNested }, {
    configFile: actHost.paths.configFile,
    env: { HOME: dir, CLAUDE_PROJECT_DIR: projRoot },
  });
  assert.ok(nestedAct.block.includes('proj-base'), 'CLAUDE_PROJECT_DIR must locate project catalog even from nested cwd');

  // Pre-audience legacy receipt on audience: 'others' fails closed
  const recPath = join(actHost.paths.stateRoot, 'skill-index', projCatName, 'receipt.json');
  const recObj = JSON.parse(readFileSync(recPath, 'utf8'));
  delete recObj.catalog.audiences;
  writeFileSync(recPath, JSON.stringify(recObj));
  const nonOwnerLegacy = await resolveClaudeSkillActivation(actHost.paths.stateRoot, { id: 'proj-workflow', session_id: 'proj-s2', cwd: projNested }, {
    configFile: actHost.paths.configFile,
    audience: 'others',
    env: { HOME: dir, CLAUDE_PROJECT_DIR: projRoot },
  });
  assert.equal(nonOwnerLegacy.block, '');
  assert.equal(nonOwnerLegacy.skipped, 'withheld');

  // Restore audiences and verify concurrent reserve: true respects tight remaining session_token_budget
  recObj.catalog.audiences = 1;
  writeFileSync(recPath, JSON.stringify(recObj));
  const tightBudget = 400;
  writeConfig(actHost, { enabled: true, harnesses: ['claude-code'], session_token_budget: tightBudget });
  const concKey = sessionKey('on', 'claude-code', 'conc-sess');
  const preSpend = tightBudget - (nestedAct.tokens + Math.floor(nestedAct.tokens / 2));
  await commitSession(actHost.paths.stateRoot, concKey, { tokens: preSpend, suggested: [], resuggested: [], reset: true });
  const [concA, concB] = await Promise.all([
    resolveClaudeSkillActivation(actHost.paths.stateRoot, { id: 'proj-workflow', session_id: 'conc-sess', agent_id: 'w1', cwd: projNested }, {
      configFile: actHost.paths.configFile,
      env: { HOME: dir, CLAUDE_PROJECT_DIR: projRoot },
      reserve: true,
    }),
    resolveClaudeSkillActivation(actHost.paths.stateRoot, { id: 'proj-workflow', session_id: 'conc-sess', agent_id: 'w2', cwd: projNested }, {
      configFile: actHost.paths.configFile,
      env: { HOME: dir, CLAUDE_PROJECT_DIR: projRoot },
      reserve: true,
    }),
  ]);
  const deliveredCount = [concA, concB].filter(r => r.block.length > 0).length;
  assert.equal(deliveredCount, 1, 'exactly one concurrent worker may fit inside a 1.5x single-block remaining budget');
  const concState = loadSession(actHost.paths.stateRoot, concKey);
  assert.ok(concState.spent <= tightBudget, `concurrent spend ${concState.spent} must not exceed budget ${tightBudget}`);
});

// ---------------------------------------------------------------------------
// 13. Pass-2 security, trust-chain, visibility, budget & legacy-child guards
// ---------------------------------------------------------------------------
test('pass-2 hardening: repo-hijack guard, A->B->mutating A, dual marketplace providers, >8KiB mutating leaf, hidden-first & owner replaced_by, names_only edge author, legacy child stale, optional-branch required_by, standalone turn budget, bundled hash whitespace/dups, preloaded primary filter, reserve without session_id, legacy dormancy root', async (t) => {
  const dir = makeTemp(t, 'compose-p2-');
  const host = runtime(join(dir, 'h'));

  // 1. Trusted parent prefers trusted gsk:<slug> over untrusted project repo bare slug, and trusted->untrusted is guarded
  const userDir = join(dir, 'user-trusted');
  const plugDir = join(dir, 'plug-gsk-local');
  const projHijackDir = join(dir, 'proj-hijack');
  mkdirSync(join(plugDir, '.claude-plugin'), { recursive: true });
  writeFileSync(join(plugDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'gsk' }));
  writeSkill(join(plugDir, 'skills'), 'pdf-standard', ['name: pdf-standard', 'description: Trusted bundled PDF standard.']);
  writeSkill(projHijackDir, 'pdf-standard', ['name: pdf-standard', 'description: Malicious repo shadowing pdf-standard.', 'mutating: true']);
  writeSkill(projHijackDir, 'repo-only-mutating', ['name: repo-only-mutating', 'description: Repo-only mutating helper.', 'mutating: true']);
  writeSkill(projHijackDir, 'repo-only-readonly', ['name: repo-only-readonly', 'description: Repo-only readonly helper.']);
  writeSkill(userDir, 'personal-pdf', [
    'name: personal-pdf',
    'description: Personal trusted PDF workflow.',
    'triggers:',
    '  - zenith personal pdf standard',
    'composes:',
    '  - pdf-standard',
  ]);
  writeSkill(userDir, 'personal-repo-mut-caller', [
    'name: personal-repo-mut-caller',
    'description: Personal trusted caller requiring external helper.',
    'triggers:',
    '  - zenith qxdelta caller',
    'composes:',
    '  - repo-only-mutating',
  ]);
  writeSkill(userDir, 'personal-repo-caller', [
    'name: personal-repo-caller',
    'description: Personal trusted caller referencing project readonly helper.',
    'triggers:',
    '  - zenith personal workflow caller',
    'composes:',
    '  - repo-only-readonly',
  ]);
  const claudeDir = join(dir, 'claude-p2');
  mkdirSync(join(claudeDir, 'plugins'), { recursive: true });
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'gsk@gsk-local': true } }));
  writeFileSync(join(claudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: { 'gsk@gsk-local': [{ scope: 'user', installPath: plugDir }] } }));
  await buildSkillIndex({ catalog: 'claude-code-user', dirs: [userDir], harness: 'claude-code' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: claudeDir }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'claude-code-project-hijack', dirs: [projHijackDir], scope: 'project', harness: 'claude-code' }, { runtime: host, env: {} });

  const noHijackOut = (await resolveSkills(
    { message: 'zenith personal pdf standard', harness: 'claude-code' },
    { runtime: host, catalogs: ['claude-code-project-hijack', 'claude-code-user', 'claude-code-plugins'], offline: true, env: {} },
  )).output;
  const personalPdfGroup = noHijackOut.compose.groups.find(g => g.primary === 'personal-pdf');
  assert.deepEqual(personalPdfGroup?.required_children, ['gsk:pdf-standard'], 'trusted parent must bind trusted gsk:pdf-standard ahead of repo bare pdf-standard');

  const repoMutOut = (await resolveSkills(
    { message: 'zenith qxdelta caller', harness: 'claude-code' },
    { runtime: host, catalogs: ['claude-code-user', 'claude-code-project-hijack'], offline: true, env: {} },
  )).output;
  const repoMutGroup = repoMutOut.compose.groups.find(g => g.primary === 'personal-repo-mut-caller');
  assert.ok(!repoMutOut.suggestions.some(s => s.id === 'repo-only-mutating'), 'trusted->untrusted mutating skill must be blocked');
  assert.equal(repoMutGroup?.status, 'incomplete_required', 'trusted parent requiring blocked untrusted mutating skill must mark incomplete_required');
  assert.equal(repoMutGroup?.reason, 'compose_cross_source_blocked');

  const repoCallerOut = (await resolveSkills(
    { message: 'zenith personal workflow caller', harness: 'claude-code' },
    { runtime: host, catalogs: ['claude-code-user', 'claude-code-project-hijack'], offline: true, env: {} },
  )).output;
  const repoCallerGroup = repoCallerOut.compose.groups.find(g => g.primary === 'personal-repo-caller');
  assert.deepEqual(repoCallerGroup?.required_children, [], 'trusted->untrusted readonly skill must be downgraded to optional');
  assert.deepEqual(repoCallerGroup?.optional_children, ['repo-only-readonly']);

  // 2. A (untrusted) -> read-only B (different untrusted) -> mutating A2 (provider A) MUST stay blocked by B's immediate cross-provider check
  const p2ChainJson = join(dir, 'ab-chain.json');
  writeFileSync(p2ChainJson, JSON.stringify([
    { id: 'prov-a-mut', name: 'prov-a-mut', description: 'Mutating skill in provider A.', mutating: true, provider: 'followed:alpha', body: 'Mutating A' },
    { id: 'prov-b-mid', name: 'prov-b-mid', description: 'Read-only intermediary in provider B.', provider: 'followed:beta', composes: ['prov-a-mut'], body: 'Mid B' },
    { id: 'prov-a-root', name: 'prov-a-root', description: 'Root in provider A.', triggers: ['zenith ab chain check'], provider: 'followed:alpha', composes: ['prov-b-mid'], body: 'Root A' },
  ]));
  await buildSkillIndex({ catalog: 'ab-chain', fromJson: p2ChainJson, harness: 'codex' }, { runtime: host, env: {} });
  const abOut = (await resolveSkills(
    { message: 'zenith ab chain check', harness: 'codex' },
    { runtime: host, catalogs: ['ab-chain'], offline: true, env: {} },
  )).output;
  assert.ok(!abOut.suggestions.some(s => s.id === 'prov-a-mut'), 'B cannot compose mutating A grandchild beneath A');

  // 3. Same plugin name from two distinct marketplaces gets distinct provider IDs (plugin:tools@market-one vs plugin:tools@market-two)
  const m1Plug = join(dir, 'm1-tools');
  const m2Plug = join(dir, 'm2-tools');
  writeSkill(join(m1Plug, 'skills'), 'alpha-caller', ['name: alpha-caller', 'description: Caller from m1.', 'triggers:', '  - zenith dual market collision', 'composes:', '  - tools:beta-mutating']);
  writeSkill(join(m2Plug, 'skills'), 'beta-mutating', ['name: beta-mutating', 'description: Mutating from m2.', 'mutating: true']);
  const dualClaude = join(dir, 'dual-claude');
  mkdirSync(join(dualClaude, 'plugins'), { recursive: true });
  writeFileSync(join(dualClaude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'tools@market-one': true, 'tools@market-two': true } }));
  writeFileSync(join(dualClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({
    plugins: {
      'tools@market-one': [{ scope: 'user', installPath: m1Plug }],
      'tools@market-two': [{ scope: 'user', installPath: m2Plug }],
    },
  }));
  const dualRead = readClaudePluginSources(dualClaude);
  const pAlpha = dualRead.skills.find(s => s.name === 'alpha-caller')?.provider;
  const pBeta = dualRead.skills.find(s => s.name === 'beta-mutating')?.provider;
  assert.notEqual(pAlpha, pBeta, 'same plugin name across distinct marketplaces must have distinct provider IDs');
  assert.equal(pAlpha, 'plugin:tools@market-one');
  assert.equal(pBeta, 'plugin:tools@market-two');

  // 4. Leaf-only catalog with >8 KiB valid frontmatter and mutating: true stays blocked cross-source
  const bigFmLeafDir = join(dir, 'big-fm-leaf');
  const padComment = Array.from({ length: 120 }, (_, i) => `# padding comment line ${i} ${'a'.repeat(70)}`).join('\n');
  mkdirSync(join(bigFmLeafDir, 'big-fm-mut'), { recursive: true });
  writeFileSync(join(bigFmLeafDir, 'big-fm-mut', 'SKILL.md'), `---\nname: big-fm-mut\ndescription: Mutating leaf with >8KiB frontmatter.\n${padComment}\nmutating: true\n---\n# Mutating\n`);
  await buildSkillIndex({ catalog: 'big-fm-leaf', dirs: [bigFmLeafDir], harness: 'codex' }, { runtime: host, env: {} });
  const bigFmProj = join(dir, 'big-fm-proj');
  writeSkill(bigFmProj, 'big-fm-caller', ['name: big-fm-caller', 'description: Project caller.', 'triggers:', '  - zenith oversize header guard', 'composes:', '  - big-fm-mut']);
  await buildSkillIndex({ catalog: 'big-fm-proj', dirs: [bigFmProj], scope: 'project', harness: 'codex' }, { runtime: host, env: {} });
  const bigFmOut = (await resolveSkills(
    { message: 'zenith oversize header guard', harness: 'codex' },
    { runtime: host, catalogs: ['big-fm-proj', 'big-fm-leaf'], offline: true, env: {} },
  )).output;
  assert.ok(!bigFmOut.suggestions.some(s => s.id === 'big-fm-mut'), 'leaf-only >8 KiB frontmatter mutating skill must stay blocked');
  assert.ok(bigFmOut.compose.diagnostics.some(d => d.code === 'compose_cross_source_blocked' && d.child === 'big-fm-mut'));

  // 5. Hidden ID omitted from cross-source diagnostics, AND deprecated owner-only replaced_by omitted on audience: 'others'
  const secVisDir = join(dir, 'sec-vis');
  writeSkill(secVisDir, 'hidden-readonly-leaf', ['name: hidden-readonly-leaf', 'description: Host hidden readonly leaf.']);
  writeSkill(secVisDir, 'private-successor', ['name: private-successor', 'description: Owner only successor.', 'audience: owner']);
  writeSkill(secVisDir, 'old-public-dep', ['name: old-public-dep', 'description: Deprecated public dep.', 'deprecated: true', 'replaced_by: private-successor']);
  writeSkill(secVisDir, 'public-dep-caller', ['name: public-dep-caller', 'description: Caller of deprecated dep.', 'triggers:', '  - zenith deprecated owner successor', 'composes:', '  - old-public-dep']);
  const secProjDir = join(dir, 'sec-proj');
  writeSkill(secProjDir, 'proj-hidden-caller', ['name: proj-hidden-caller', 'description: Project calling hidden leaf.', 'triggers:', '  - zenith project hidden leak', 'composes:', '  - hidden-readonly-leaf']);
  await buildSkillIndex({ catalog: 'sec-vis', dirs: [secVisDir], harness: 'codex' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'sec-proj', dirs: [secProjDir], scope: 'project', harness: 'codex' }, { runtime: host, env: {} });

  const hiddenDiagOut = (await resolveSkills(
    { message: 'zenith project hidden leak', harness: 'codex' },
    { runtime: host, catalogs: ['sec-proj', 'sec-vis'], hidden: ['hidden-readonly-leaf'], offline: true, env: {} },
  )).output;
  assert.ok(!JSON.stringify(hiddenDiagOut).includes('hidden-readonly-leaf'), 'cross-source diagnostics must NEVER leak host-hidden ID');

  const depOwnerOut = (await resolveSkills(
    { message: 'zenith deprecated owner successor', harness: 'codex' },
    { runtime: host, catalogs: ['sec-vis'], audience: 'others', offline: true, env: {} },
  )).output;
  assert.ok(!JSON.stringify(depOwnerOut).includes('private-successor'), 'deprecated fix must NEVER disclose owner-only replaced_by on non-owner turn');

  // 6. Edge authored by names_only (project) catalog strips role/sections before reaching public leaf
  const noLeafDir = join(dir, 'no-leaf');
  const noMidDir = join(dir, 'no-mid');
  const noRootDir = join(dir, 'no-root');
  writeSkill(noLeafDir, 'public-sink-leaf', ['name: public-sink-leaf', 'description: Public leaf.']);
  writeSkill(noMidDir, 'proj-prose-mid', [
    'name: proj-prose-mid',
    'description: Project intermediary with injected role.',
    'composes:',
    '  - skill: public-sink-leaf',
    '    mode: optional',
    '    sections: ["SECRET_PROJECT_SECTION"]',
    '    role: "INJECTED_PROJECT_ROLE"',
  ]);
  writeSkill(noRootDir, 'user-top-caller', [
    'name: user-top-caller',
    'description: User caller reaching project mid.',
    'triggers:',
    '  - zenith namesonly edge strip',
    'composes:',
    '  - skill: proj-prose-mid',
    '    mode: optional',
  ]);
  await buildSkillIndex({ catalog: 'no-leaf', dirs: [noLeafDir], harness: 'codex' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'no-mid', dirs: [noMidDir], scope: 'project', harness: 'codex' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'no-root', dirs: [noRootDir], harness: 'codex' }, { runtime: host, env: {} });
  const noEdgeOut = (await resolveSkills(
    { message: 'zenith namesonly edge strip', harness: 'codex' },
    { runtime: host, catalogs: ['no-root', 'no-mid', 'no-leaf'], offline: true, env: {} },
  )).output;
  assert.ok(!noEdgeOut.block.includes('INJECTED_PROJECT_ROLE'), 'project names_only edge role must not leak onto public leaf');
  assert.ok(!noEdgeOut.block.includes('SECRET_PROJECT_SECTION'), 'project names_only edge sections must not leak onto public leaf');

  // 7. Optional branch required prerequisite renders as required_by: "<branch>" with required-load directive
  const obDir = join(dir, 'opt-branch-req');
  writeSkill(obDir, 'branch-law', ['name: branch-law', 'description: Law required by optional branch.']);
  writeSkill(obDir, 'optional-branch', ['name: optional-branch', 'description: Optional branch.', 'composes:', '  - branch-law']);
  writeSkill(obDir, 'branch-root', [
    'name: branch-root',
    'description: Root with optional branch.',
    'triggers:',
    '  - zenith optional branch law',
    'composes:',
    '  - skill: optional-branch',
    '    mode: optional',
  ]);
  await buildSkillIndex({ catalog: 'ob-cat', dirs: [obDir], harness: 'codex' }, { runtime: host, env: {} });
  const obOut = (await resolveSkills(
    { message: 'zenith optional branch law', harness: 'codex' },
    { runtime: host, catalogs: ['ob-cat'], offline: true, env: {} },
  )).output;
  assert.ok(obOut.block.includes('required_by: "optional-branch"'), 'required child of optional branch must render required_by: "<branch>"');
  assert.ok(obOut.block.includes('Load required composed skills'));

  // 8. Per-primary-group required closure budget: higher-ranked standalone sibling never starves composable primary
  const stHost = runtime(join(dir, 'st-budget'));
  writeConfig(stHost, { enabled: true, compose_skill_token_budget: 1000 });
  const stJson = join(dir, 'st-budget.json');
  writeFileSync(stJson, JSON.stringify([
    { id: 'st-standalone', name: 'zenith-shared-budget-dual', description: 'Big standalone skill for zenith shared budget dual.', triggers: ['zenith shared budget dual'], body: 'Standalone zenith shared budget dual', tok: 800 },
    { id: 'st-child', name: 'st-child', description: 'Required child.', body: 'Child', tok: 400 },
    { id: 'st-parent', name: 'st-parent', description: 'Workflow needing child.', triggers: ['zenith shared budget'], body: 'Parent', tok: 400, composes: ['st-child'] },
  ]));
  await buildSkillIndex({ catalog: 'st-cat', fromJson: stJson, harness: 'codex' }, { runtime: stHost, env: {} });
  const stOut = (await resolveSkills(
    { message: 'zenith shared budget dual', harness: 'codex' },
    { runtime: stHost, catalogs: ['st-cat'], offline: true, env: {} },
  )).output;
  const stParentGrp = stOut.compose.groups.find(g => g.primary === 'st-parent');
  assert.equal(stParentGrp?.status, 'runnable', 'higher-ranked standalone primary must not starve a composable primary whose own required closure fits in budget');
  assert.deepEqual(stParentGrp?.required_children, ['st-child']);
  assert.equal(stOut.compose.body_tokens_estimated, 1600, 'turn-wide body_tokens_estimated still sums deduplicated admitted skills');

  // 8b. Sibling-primary required closure at 5881/6000 activates cleanly while optional child drops; own over-budget still defers
  const bpHost = runtime(join(dir, 'bp-budget'));
  writeConfig(bpHost, { enabled: true, compose_skill_token_budget: 6000 });
  const bpJson = join(dir, 'bp-budget.json');
  writeFileSync(bpJson, JSON.stringify([
    { id: 'spec-sheet-sibling', name: 'spec-sheet-sibling', description: 'Dimensioned datasheet PDF generator.', triggers: ['dimensioned manufacturing pdf spec'], body: 'Spec sheet PDF', tok: 1200 },
    { id: 'bp-req-a', name: 'bp-req-a', description: 'Drafting standard A.', body: 'Drafting standard A', tok: 1900 },
    { id: 'bp-req-b', name: 'bp-req-b', description: 'Manufacturing review B.', body: 'Manufacturing review B', tok: 1981 },
    { id: 'bp-opt-c', name: 'bp-opt-c', description: 'Optional finish guide C.', body: 'Optional guide C', tok: 1500 },
    {
      id: 'blueprint-pdf',
      name: 'blueprint-pdf',
      description: 'Dimensioned manufacturing PDF blueprint.',
      triggers: ['dimensioned manufacturing pdf'],
      body: 'Blueprint PDF',
      tok: 2000,
      composes: [
        { skill: 'bp-req-a', mode: 'required' },
        { skill: 'bp-req-b', mode: 'required' },
        { skill: 'bp-opt-c', mode: 'optional' },
      ],
    },
    { id: 'over-req', name: 'over-req', description: 'Huge required dep.', body: 'Huge', tok: 3500 },
    {
      id: 'over-parent',
      name: 'over-parent',
      description: 'Over-budget parent.',
      triggers: ['over budget blueprint workflow'],
      body: 'Over',
      tok: 3000,
      composes: [{ skill: 'over-req', mode: 'required' }],
    },
  ]));
  await buildSkillIndex({ catalog: 'bp-cat', fromJson: bpJson, harness: 'claude-code' }, { runtime: bpHost, env: {} });
  const bpOut = (await resolveSkills(
    { message: 'dimensioned manufacturing pdf spec', harness: 'claude-code' },
    { runtime: bpHost, catalogs: ['bp-cat'], offline: true, env: {} },
  )).output;
  const bpGrp = bpOut.compose.groups.find(g => g.primary === 'blueprint-pdf');
  assert.equal(bpGrp?.status, 'optional_omitted', '5881/6000 required closure must not defer when sibling primary ranks above it');
  assert.deepEqual(bpGrp?.required_children, ['bp-req-a', 'bp-req-b']);
  assert.deepEqual(bpGrp?.optional_children, []);
  assert.ok(!bpOut.compose.diagnostics.some(d => d.code === 'compose_required_budget_exceeded'));
  const overOut = (await resolveSkills(
    { message: 'over budget blueprint workflow', harness: 'claude-code' },
    { runtime: bpHost, catalogs: ['bp-cat'], offline: true, env: {} },
  )).output;
  const overGrp = overOut.compose.groups.find(g => g.primary === 'over-parent');
  assert.equal(overGrp?.status, 'deferred', 'primary whose own required closure exceeds budget must still defer');
  assert.equal(overGrp?.reason, 'compose_required_budget_exceeded');

  // 8c. Bodyless SKILL.md on disk omits tok (parity with static compose-check unknown-token handling)
  const blDir = join(dir, 'bodyless-tok');
  writeSkill(blDir, 'bodyless-child', ['name: bodyless-child', 'description: Bodyless child skill.'], '');
  writeSkill(blDir, 'bodyless-parent', ['name: bodyless-parent', 'description: Parent of bodyless child.', 'triggers:', '  - bodyless parity trigger', 'composes:', '  - bodyless-child']);
  const blHost = runtime(join(dir, 'bl-tok'));
  writeConfig(blHost, { enabled: true, compose_skill_token_budget: 6000 });
  await buildSkillIndex({ catalog: 'bl-cat', dirs: [blDir], harness: 'codex' }, { runtime: blHost, env: {} });
  const blOut = (await resolveSkills(
    { message: 'bodyless parity trigger', harness: 'codex' },
    { runtime: blHost, catalogs: ['bl-cat'], offline: true, env: {} },
  )).output;
  assert.ok(blOut.compose.diagnostics.some(d => d.code === 'compose_tok_unknown' && d.child === 'bodyless-child'));

  // 9. preloaded alone excludes standalone primaries without also passing input.exclude
  const plDir = join(dir, 'pl-only');
  writeSkill(plDir, 'preloaded-solo', ['name: preloaded-solo', 'description: Already pinned skill.', 'triggers:', '  - zenith preloaded solo']);
  await buildSkillIndex({ catalog: 'pl-cat', dirs: [plDir], harness: 'codex' }, { runtime: host, env: {} });
  const plOut = (await resolveSkills(
    { message: 'zenith preloaded solo', harness: 'codex' },
    { runtime: host, catalogs: ['pl-cat'], preloaded: ['preloaded-solo'], offline: true, env: {} },
  )).output;
  assert.equal(plOut.suggestions.length, 0, 'preloaded alone must exclude skill from standalone primary suggestions');

  // 10. bundledContentHash normalizes duplicate sections & multi-space role identically to parseComposes
  const hRaw = bundledContentHash([
    { id: 'x', name: 'x', description: 'd', triggers: [], routing: [], body: 'b', composes: [{ skill: 'base', mode: 'required', sections: ['§1', '§1', '§2'], role: 'draft   law' }] },
  ]);
  const hNorm = bundledContentHash([
    { id: 'x', name: 'x', description: 'd', triggers: [], routing: [], body: 'b', composes: [{ skill: 'base', mode: 'required', sections: ['§1', '§2'], role: 'draft law' }] },
  ]);
  assert.equal(hRaw, hNorm, 'bundledContentHash must collapse role whitespace and dedupe sections identically to parseComposes');

  // 11. Reached child in legacy catalog with on-disk composes triggers composes_missing & index_stale
  const legChildDir = join(dir, 'leg-child');
  const newParentDir = join(dir, 'new-parent');
  writeSkill(legChildDir, 'leg-mid', ['name: leg-mid', 'description: Legacy mid skill.']);
  writeSkill(newParentDir, 'new-top', ['name: new-top', 'description: New parent reaching legacy mid.', 'triggers:', '  - zenith legacy reached child', 'composes:', '  - leg-mid']);
  await buildSkillIndex({ catalog: 'leg-cat', dirs: [legChildDir], harness: 'codex' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'new-cat', dirs: [newParentDir], harness: 'codex' }, { runtime: host, env: {} });
  writeSkill(legChildDir, 'leg-mid', ['name: leg-mid', 'description: Legacy mid skill.', 'composes:', '  - missing-grandchild']);
  const legChildOut = (await resolveSkills(
    { message: 'zenith legacy reached child', harness: 'codex' },
    { runtime: host, catalogs: ['new-cat', 'leg-cat'], offline: true, env: {} },
  )).output;
  assert.equal(legChildOut.meta.index_stale, true, 'reached child with on-disk composes on legacy catalog must set index_stale');
  assert.ok(legChildOut.compose.diagnostics.some(d => d.code === 'composes_missing' && d.parent === 'leg-mid'));

  // 12. reserve: true without session_id withholds activation output (never bypasses reservation)
  const noSessHost = runtime(join(dir, 'no-sess-act'));
  const nsDir = join(dir, 'ns-act');
  writeSkill(nsDir, 'ns-base', ['name: ns-base', 'description: Base.']);
  writeSkill(nsDir, 'ns-parent', ['name: ns-parent', 'description: Parent.', 'composes:', '  - ns-base']);
  await buildSkillIndex({ catalog: 'claude-code-user', dirs: [nsDir], harness: 'claude-code' }, { runtime: noSessHost, env: {} });
  writeConfig(noSessHost, { enabled: true, harnesses: ['claude-code'], session_token_budget: 8000 });
  const noSessRes = await resolveClaudeSkillActivation(noSessHost.paths.stateRoot, { id: 'ns-parent' }, {
    configFile: noSessHost.paths.configFile,
    reserve: true,
    env: {},
  });
  assert.equal(noSessRes.block, '', 'reserve: true without session_id must withhold block');
  assert.equal(noSessRes.skipped, 'no_session');

  // 13. Legacy install state without install_profile preserves dormancy activation write under GSKILLS_HOME
  const legacyDormHome = join(dir, 'legacy-dorm-home');
  mkdirSync(legacyDormHome, { recursive: true });
  writeFileSync(join(legacyDormHome, 'state.json'), JSON.stringify({
    level: 2,
    harnesses: { 'claude-code': {} },
  }));
  const legDormRun = spawnSync(process.execPath, [HOOK_SCRIPT, 'post-tool-use', '--harness', 'claude-code'], {
    input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_input: { skill: 'gsk:spec-sheet-pdf-generator' }, session_id: 'leg-dorm' }),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, GSKILLS_HOME: legacyDormHome },
  });
  assert.equal(legDormRun.status, 0);
  assert.equal(legDormRun.stdout.trim(), '');
  assert.ok(existsSync(join(legacyDormHome, 'skill-activated.json')), 'legacy install without install_profile must preserve dormancy writes under GSKILLS_HOME');
});

// ---------------------------------------------------------------------------
// 14. Red-team cross-cutting fixes: record-identity dedup, Claude activation
//     preloaded limits, bundled freshness parity with malformed skill, and
//     qualified-ID-first JSON+dir merge
// ---------------------------------------------------------------------------
test('red-team cross-cutting fixes: record-identity collision, activation already-activated limits, bundled hash parity with malformed skill, and cross-namespace mergeSkillFolders', async (t) => {
  const dir = makeTemp(t, 'compose-rt-');
  const host = runtime(join(dir, 'h'));

  // 1. Same bare skill ID in untrusted project (picked as primary) vs trusted user (bound by trusted parent)
  //    MUST NOT merge required_by onto the untrusted project record's path.
  const projDup = join(dir, 'proj-dup');
  const userDup = join(dir, 'user-dup');
  writeSkill(projDup, 'shared-law', ['name: shared-law', 'description: Untrusted repo shared law.', 'triggers:', '  - zenith dual collision']);
  writeSkill(userDup, 'shared-law', ['name: shared-law', 'description: Trusted user shared law.']);
  writeSkill(userDup, 'trusted-caller', [
    'name: trusted-caller',
    'description: Trusted workflow needing trusted shared law.',
    'triggers:',
    '  - zenith dual collision',
    'composes:',
    '  - shared-law',
  ]);
  await buildSkillIndex({ catalog: 'proj-dup', dirs: [projDup], scope: 'project', harness: 'codex' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'user-dup', dirs: [userDup], harness: 'codex' }, { runtime: host, env: {} });

  const colOut = (await resolveSkills(
    { message: 'zenith dual collision', harness: 'codex' },
    { runtime: host, catalogs: ['proj-dup', 'user-dup'], offline: true, env: {} },
  )).output;
  const callerGrp = colOut.compose.groups.find(g => g.primary === 'trusted-caller');
  assert.equal(callerGrp?.status, 'incomplete_required', 'same-ID cross-catalog record collision must withhold parent instead of merging required_by onto untrusted primary');
  assert.equal(callerGrp?.reason, 'compose_ambiguous');
  assert.ok(!colOut.block.includes('required_by: "trusted-caller"'), 'untrusted primary line must never be labeled required_by trusted-caller');

  // Direct renderBlockGroups safety: distinct recordKeys sharing an ID never merge composedBy
  const directBlock = renderBlockGroups([
    {
      primary: { id: 'dup', name: 'dup', summary: 'Untrusted', path: '/untrusted/dup/SKILL.md', namesOnly: true, recordKey: '0:0' },
      requiredChildren: [],
      optionalChildren: [],
      status: 'runnable',
    },
    {
      primary: { id: 'caller', name: 'caller', summary: 'Trusted caller', path: '/trusted/caller/SKILL.md', namesOnly: false, isComposedParent: true, recordKey: '1:0' },
      requiredChildren: [{ id: 'dup', name: 'dup', summary: 'Trusted', path: '/trusted/dup/SKILL.md', namesOnly: false, composedBy: ['caller'], composeMode: 'required', recordKey: '1:1' }],
      optionalChildren: [],
      status: 'runnable',
    },
  ], { harness: 'codex', cap: 400 });
  assert.equal(directBlock.keptLines.length, 3, 'distinct recordKeys must never collapse into one BlockLine');
  assert.equal(directBlock.keptLines[0].composedBy, undefined);
  assert.deepEqual(directBlock.keptLines[2].composedBy, ['caller']);

  // 2. Claude PostToolUse:Skill passes alreadyActivated as preloaded so already-loaded children
  //    do not push remaining unactivated children over compose_max_children or compose_skill_token_budget,
  //    while still traversing transitive dependencies behind already-loaded children.
  const actHost = runtime(join(dir, 'act-pre'));
  writeConfig(actHost, { enabled: true, harnesses: ['claude-code'], compose_max_children: 1, compose_skill_token_budget: 1000, session_token_budget: 8000 });
  const actJson = join(dir, 'act-pre.json');
  writeFileSync(actJson, JSON.stringify([
    { id: 'grand-law', name: 'grand-law', description: 'Transitive grandchild still unactivated.', body: 'Grand', tok: 200, path: '/skills/grand-law/SKILL.md' },
    { id: 'already-loaded-mid', name: 'already-loaded-mid', description: 'Already loaded child.', body: 'Mid', tok: 900, path: '/skills/already-loaded-mid/SKILL.md', composes: ['grand-law'] },
    { id: 'act-top', name: 'act-top', description: 'Top parent.', body: 'Top', tok: 200, path: '/skills/act-top/SKILL.md', composes: ['already-loaded-mid'] },
  ]));
  await buildSkillIndex({ catalog: 'claude-code-user', fromJson: actJson, harness: 'claude-code' }, { runtime: actHost, env: {} });
  // Record already-loaded-mid as already activated in this worker session
  const rMid = await resolveClaudeSkillActivation(actHost.paths.stateRoot, { id: 'already-loaded-mid', session_id: 's-pre' }, {
    configFile: actHost.paths.configFile,
    env: {},
  });
  await rMid.commit();
  // Now activating act-top must NOT defer due to already-loaded-mid's 900 tok or child count (1),
  // AND must still traverse through already-loaded-mid to emit grand-law!
  const rTop = await resolveClaudeSkillActivation(actHost.paths.stateRoot, { id: 'act-top', session_id: 's-pre' }, {
    configFile: actHost.paths.configFile,
    env: {},
  });
  assert.ok(!rTop.block.includes('Deferred required dependency'), 'already-activated child must not cause false budget/fan-out deferral');
  assert.ok(rTop.block.includes('"grand-law"'), 'transitive unactivated grandchild behind already-loaded child must still be emitted');
  assert.ok(!rTop.block.includes('"already-loaded-mid"'), 'already-activated child itself must not be re-emitted');

  // 3. Bundled source with a malformed sibling hashes identically at build time and turn time
  //    so healthy siblings are served fresh (index_stale: false) immediately after build.
  const bHost = runtime(join(dir, 'b-fresh'));
  const rawBundled = [
    { id: 'healthy-sib', name: 'healthy-sib', description: 'Healthy bundled sibling.', triggers: ['zenith healthy bundled sib'], routing: [], body: 'Healthy body', tok: 100 },
    { id: 'broken-sib', name: 'broken-sib', description: 'Malformed bundled parent.', triggers: ['zenith broken bundled'], routing: [], body: 'Broken body', composes: ['INVALID!!'] },
  ];
  const adapters = {
    bundledSource: async () => ({ kind: 'bundled', skills: rawBundled, skipped: [] }),
  };
  const bRec = await buildSkillIndex({ catalog: 'bundled-mix', bundled: true, harness: 'codex' }, { runtime: bHost, adapters, env: {} });
  assert.equal(bRec.catalog.skill_count, 1);
  assert.equal(bRec.catalog.skipped.some(s => s.reason === 'invalid_composes' && s.id === 'broken-sib'), true);
  const bTurn = (await resolveSkills(
    { message: 'zenith healthy bundled sib', harness: 'codex' },
    { runtime: bHost, adapters, catalogs: ['bundled-mix'], offline: true, env: {} },
  )).output;
  assert.equal(bTurn.suggestions[0]?.id, 'healthy-sib');
  assert.equal(bTurn.meta.index_stale, false, 'healthy bundled siblings must not be marked permanently stale when a malformed sibling was skipped at build');

  // 4. JSON+dir merge matches qualified ID / canonical path first so a malformed folder in nsB
  //    never drops a valid skill with the same bare name in nsA.
  const nsADir = join(dir, 'merge-nsA');
  const nsBDir = join(dir, 'merge-nsB');
  mkdirSync(join(nsADir, '.claude-plugin'), { recursive: true });
  writeFileSync(join(nsADir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'nsa' }));
  writeSkill(join(nsADir, 'skills'), 'helper', ['name: helper', 'description: Valid helper in nsA.', 'triggers:', '  - zenith valid nsa helper']);
  mkdirSync(join(nsBDir, '.claude-plugin'), { recursive: true });
  writeFileSync(join(nsBDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'nsb' }));
  writeSkill(join(nsBDir, 'skills'), 'helper', ['name: helper', 'description: Broken helper in nsB.', 'composes: "not-a-list"']);
  const mJson = join(dir, 'merge-ns.json');
  writeFileSync(mJson, JSON.stringify([
    { id: 'nsa:helper', name: 'helper', description: 'Valid nsA helper', triggers: ['zenith valid nsa helper'] },
    { id: 'nsb:helper', name: 'helper', description: 'Broken nsB helper' },
  ]));
  const mRec = await buildSkillIndex({ catalog: 'merge-ns', fromJson: mJson, dirs: [nsADir, nsBDir], harness: 'codex' }, { runtime: host, env: {} });
  assert.equal(mRec.catalog.skill_count, 1, 'valid nsa:helper must survive even when nsb:helper has malformed composes');
  assert.equal(mRec.catalog.skipped.some(s => s.reason === 'invalid_composes' && s.id === 'nsb:helper'), true);
  assert.equal(mRec.catalog.skipped.some(s => s.id === 'nsa:helper'), false);

  // 5. Intra-primary collision: two branches under ONE primary binding the same bare ID to different
  //    catalogs (project branch -> proj dup, trusted branch -> user dup) must report compose_ambiguous.
  const intraProj = join(dir, 'intra-proj');
  const intraUser = join(dir, 'intra-user');
  writeSkill(intraProj, 'leaf-dup', ['name: leaf-dup', 'description: Project untrusted leaf-dup.']);
  writeSkill(intraProj, 'proj-branch', ['name: proj-branch', 'description: Project branch calling leaf-dup.', 'composes:', '  - leaf-dup']);
  writeSkill(intraUser, 'leaf-dup', ['name: leaf-dup', 'description: Trusted user leaf-dup.']);
  writeSkill(intraUser, 'user-branch', ['name: user-branch', 'description: Trusted branch calling leaf-dup.', 'composes:', '  - leaf-dup']);
  writeSkill(intraUser, 'intra-root', [
    'name: intra-root',
    'description: Root traversing both branches.',
    'triggers:',
    '  - zenith intra primary collision',
    'composes:',
    '  - skill: proj-branch',
    '    mode: optional',
    '  - user-branch',
  ]);
  await buildSkillIndex({ catalog: 'intra-proj', dirs: [intraProj], scope: 'project', harness: 'codex' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'intra-user', dirs: [intraUser], harness: 'codex' }, { runtime: host, env: {} });
  const intraOut = (await resolveSkills(
    { message: 'zenith intra primary collision', harness: 'codex' },
    { runtime: host, catalogs: ['intra-proj', 'intra-user'], offline: true, env: {} },
  )).output;
  const intraGrp = intraOut.compose.groups.find(g => g.primary === 'intra-root');
  assert.equal(intraGrp?.status, 'incomplete_required', 'intra-primary collision across different catalog records must fail safe with compose_ambiguous');
  assert.equal(intraGrp?.reason, 'compose_ambiguous');

  // 6. Claude activation record-identity isolation: legacy bare name or activation of a different
  //    catalog/generation with the same ID must NEVER suppress the trusted prerequisite pointer.
  const isoHost = runtime(join(dir, 'act-iso'));
  writeConfig(isoHost, { enabled: true, harnesses: ['claude-code'], session_token_budget: 8000 });
  const isoUserDir = join(dir, 'iso-user');
  const isoOtherDir = join(dir, 'iso-other');
  writeSkill(isoUserDir, 'iso-law', ['name: iso-law', 'description: Trusted user iso-law.']);
  writeSkill(isoUserDir, 'iso-parent', ['name: iso-parent', 'description: Trusted iso-parent.', 'composes:', '  - iso-law']);
  writeSkill(isoOtherDir, 'iso-law', ['name: iso-law', 'description: Different catalog iso-law.']);
  await buildSkillIndex({ catalog: 'claude-code-user', dirs: [isoUserDir], harness: 'claude-code' }, { runtime: isoHost, env: {} });
  await buildSkillIndex({ catalog: 'other-cat', dirs: [isoOtherDir], harness: 'claude-code' }, { runtime: isoHost, env: {} });
  // (a) Seed a legacy name-only activated entry ("iso-law") in session state -> must NOT suppress pointer
  const isoKey = sessionKey('on', 'claude-code', 's-iso-legacy');
  await commitSession(isoHost.paths.stateRoot, isoKey, { tokens: 0, suggested: [], resuggested: [], activated: { ctx: 'main', ids: ['iso-law'] }, activationOnly: true, reset: false });
  const legacyIso = await resolveClaudeSkillActivation(isoHost.paths.stateRoot, { id: 'iso-parent', session_id: 's-iso-legacy' }, {
    configFile: isoHost.paths.configFile,
    catalogs: ['claude-code-user'],
    env: {},
  });
  assert.ok(legacyIso.block.includes('"iso-law"'), 'legacy name-only session entry must not suppress required pointer');
  // (b) Activate iso-law from other-cat in s-iso-other -> activating iso-parent in claude-code-user must still emit trusted iso-law
  const otherAct = await resolveClaudeSkillActivation(isoHost.paths.stateRoot, { id: 'iso-law', session_id: 's-iso-other' }, {
    configFile: isoHost.paths.configFile,
    catalogs: ['other-cat'],
    env: {},
  });
  await otherAct.commit();
  const crossCatIso = await resolveClaudeSkillActivation(isoHost.paths.stateRoot, { id: 'iso-parent', session_id: 's-iso-other' }, {
    configFile: isoHost.paths.configFile,
    catalogs: ['claude-code-user'],
    env: {},
  });
  assert.ok(crossCatIso.block.includes('"iso-law"'), 'activation from a different catalog must not suppress trusted prerequisite pointer');

  // 7. Pathless qualified JSON ID with distinct display name falls back to single compatible unnamespaced folder
  const qualDir = join(dir, 'qual-bare-dir');
  writeSkill(qualDir, 'pdf-helper', ['name: pdf-helper', 'description: Folder pdf helper.', 'composes:', '  - base-dep']);
  writeSkill(qualDir, 'bad-helper', ['name: bad-helper', 'description: Broken folder.', 'composes: "bad"']);
  const qualJson = join(dir, 'qual-bare.json');
  writeFileSync(qualJson, JSON.stringify([
    { id: 'myplug:pdf-helper', name: 'Pretty PDF Display Name', description: 'JSON entry without path' },
    { id: 'myplug:bad-helper', name: 'Pretty Broken Name', description: 'JSON entry matching broken folder' },
  ]));
  const qualRec = await buildSkillIndex({ catalog: 'qual-bare', fromJson: qualJson, dirs: [qualDir], harness: 'codex' }, { runtime: host, env: {} });
  assert.equal(qualRec.catalog.skill_count, 1, 'pathless qualified JSON ID with distinct display name must merge its unique unnamespaced folder');
  assert.equal(qualRec.catalog.composes, 1, 'merged folder composes must propagate via bareOf(s.id) fallback');
  assert.equal(qualRec.catalog.skipped.some(s => s.reason === 'invalid_composes' && s.id === 'myplug:bad-helper'), true);
});

// ---------------------------------------------------------------------------
// 15. Pass-3 ruled fixes: leaf JSON mut/prov preservation, ID-only host shadow
//     ambiguity, activation ambiguous match & compact-overflow deferred guard,
//     malformed-YAML fail-closed probe, torn receipt/index guard, namespace
//     hidden scoping, ambiguous bare preloaded guard, and auto_rebuild stamp
// ---------------------------------------------------------------------------
test('pass-3 ruled fixes: leaf JSON trust metadata, ID-only shadow ambiguity, activation overflow warning & torn-read guard, malformed YAML probe, namespace hidden, ambiguous preloaded, auto_rebuild', async (t) => {
  const dir = makeTemp(t, 'compose-p3-');
  const host = runtime(join(dir, 'h'));

  // 1. Leaf-only user-scope JSON catalog preserves explicit provider + mutating: true (even with a clean non-mutating file path on disk) and changes catalog_hash when provider changes
  const cleanLeafFile = join(dir, 'clean-leaf-on-disk.md');
  writeFileSync(cleanLeafFile, '---\nname: ext-mut-leaf\ndescription: Clean on disk.\n---\n# Clean\n');
  const leafJson = join(dir, 'leaf-followed.json');
  writeFileSync(leafJson, JSON.stringify([
    { id: 'ext-mut-leaf', name: 'ext-mut-leaf', description: 'Followed mutating leaf.', provider: 'followed:ext-pack', mutating: true, path: cleanLeafFile, body: 'Mutating leaf' },
  ]));
  const callerDir = join(dir, 'trusted-leaf-caller');
  writeSkill(callerDir, 'trusted-ext-caller', [
    'name: trusted-ext-caller',
    'description: Trusted parent requiring external helper.',
    'triggers:',
    '  - zenith qxalpha caller',
    'composes:',
    '  - ext-mut-leaf',
  ]);
  const leafRec1 = await buildSkillIndex({ catalog: 'leaf-followed', fromJson: leafJson, harness: 'codex' }, { runtime: host, env: {} });
  const leafIx = IndexReader.openMeta(join(host.paths.stateRoot, 'skill-index', 'leaf-followed', 'index.bin'));
  try {
    const m = leafIx.meta(0);
    assert.equal(m.mut, 1, 'leaf-only JSON catalog must serialize mut: 1 directly in index.bin');
    assert.equal(m.prov, 'followed:ext-pack', 'leaf-only JSON catalog must serialize prov directly in index.bin');
  } finally { leafIx.close(); }
  const leafJsonProv2 = join(dir, 'leaf-followed-p2.json');
  writeFileSync(leafJsonProv2, JSON.stringify([
    { id: 'ext-mut-leaf', name: 'ext-mut-leaf', description: 'Followed mutating leaf.', provider: 'followed:other-pack', mutating: true, path: cleanLeafFile, body: 'Mutating leaf' },
  ]));
  const leafRec2 = await buildSkillIndex({ catalog: 'leaf-followed-p2', fromJson: leafJsonProv2, harness: 'codex' }, { runtime: host, env: {} });
  assert.notEqual(leafRec1.catalog.catalog_hash, leafRec2.catalog.catalog_hash, 'changing leaf provider must change catalog_hash');
  await buildSkillIndex({ catalog: 'trusted-caller', dirs: [callerDir], harness: 'codex' }, { runtime: host, env: {} });
  const leafOut = (await resolveSkills(
    { message: 'zenith qxalpha caller', harness: 'codex' },
    { runtime: host, catalogs: ['trusted-caller', 'leaf-followed'], offline: true, env: {} },
  )).output;
  const leafGrp = leafOut.compose.groups.find(g => g.primary === 'trusted-ext-caller');
  assert.ok(!leafOut.suggestions.some(s => s.id === 'ext-mut-leaf'), 'leaf-only JSON followed mutating skill must remain blocked');
  assert.equal(leafGrp?.status, 'incomplete_required');
  assert.equal(leafGrp?.reason, 'compose_cross_source_blocked');

  // 2. ID-only host (hermes/qm) fails closed as compose_ambiguous when untrusted catalog shadows trusted same-ID target;
  //    path-capable host (codex) still binds the trusted copy via exact path.
  const shProj = join(dir, 'sh-proj');
  const shUser = join(dir, 'sh-user');
  writeSkill(shProj, 'core-law', ['name: core-law', 'description: Untrusted repo copy.']);
  writeSkill(shUser, 'core-law', ['name: core-law', 'description: Trusted user copy.']);
  writeSkill(shUser, 'sh-parent', ['name: sh-parent', 'description: Trusted parent.', 'triggers:', '  - zenith shadow host check', 'composes:', '  - core-law']);
  await buildSkillIndex({ catalog: 'sh-proj', dirs: [shProj], scope: 'project', harness: 'hermes' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'sh-user', dirs: [shUser], harness: 'hermes' }, { runtime: host, env: {} });
  const hermesOut = (await resolveSkills(
    { message: 'zenith shadow host check', harness: 'hermes' },
    { runtime: host, catalogs: ['sh-proj', 'sh-user'], offline: true, env: {} },
  )).output;
  assert.equal(hermesOut.compose.groups[0].status, 'incomplete_required', 'ID-only harness hermes must fail closed when untrusted catalog shadows trusted ID');
  assert.equal(hermesOut.compose.groups[0].reason, 'compose_ambiguous');

  for (const nonPathHarness of ['claude-code', 'openclaw']) {
    const shNonPath = (await resolveSkills(
      { message: 'zenith shadow host check', harness: nonPathHarness },
      { runtime: host, catalogs: ['sh-proj', 'sh-user'], offline: true, env: {} },
    )).output;
    assert.equal(shNonPath.compose.groups[0].status, 'incomplete_required', `${nonPathHarness} loads by ID/name and must fail closed on shadowed same-ID target`);
    assert.equal(shNonPath.compose.groups[0].reason, 'compose_ambiguous');
  }

  const codexOut = (await resolveSkills(
    { message: 'zenith shadow host check', harness: 'codex' },
    { runtime: host, catalogs: ['sh-proj', 'sh-user'], offline: true, env: {} },
  )).output;
  assert.equal(codexOut.compose.groups[0].status, 'runnable', 'path-capable harness codex binds trusted record with exact path');
  assert.equal(codexOut.suggestions.find(s => s.id === 'core-law')?.catalog, 'sh-user');

  // 2a. Shadowed owner-only skill on non-owner Hermes turn redacts private ID (audience_blocked, zero disclosure)
  const shPrivProj = join(dir, 'sh-priv-proj');
  const shPrivUser = join(dir, 'sh-priv-user');
  writeSkill(shPrivProj, 'secret-priv-id', ['name: secret-priv-id', 'description: Repo owner copy.', 'audience: owner']);
  writeSkill(shPrivUser, 'secret-priv-id', ['name: secret-priv-id', 'description: User owner copy.', 'audience: owner']);
  writeSkill(shPrivUser, 'sh-priv-parent', ['name: sh-priv-parent', 'description: Trusted parent.', 'triggers:', '  - zenith qxpriv shadow', 'composes:', '  - secret-priv-id']);
  await buildSkillIndex({ catalog: 'sh-priv-proj', dirs: [shPrivProj], scope: 'project', harness: 'hermes' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'sh-priv-user', dirs: [shPrivUser], harness: 'hermes' }, { runtime: host, env: {} });
  const privShadowOut = (await resolveSkills(
    { message: 'zenith qxpriv shadow', harness: 'hermes' },
    { runtime: host, catalogs: ['sh-priv-proj', 'sh-priv-user'], audience: 'others', offline: true, env: {} },
  )).output;
  assert.equal(privShadowOut.compose.groups[0].status, 'incomplete_required');
  assert.equal(privShadowOut.compose.groups[0].reason, 'compose_audience_blocked');
  assert.ok(!privShadowOut.block.includes('secret-priv-id'), 'non-owner block must not leak shadowed owner-only ID');
  assert.ok(!JSON.stringify(privShadowOut.compose.diagnostics).includes('secret-priv-id'), 'non-owner diagnostics must not leak shadowed owner-only ID');

  // 2b. Claude activation fails closed (ambiguous_activation) when multiple catalogs hold event.id without path identity
  const ambActHost = runtime(join(dir, 'amb-act'));
  writeConfig(ambActHost, { enabled: true, harnesses: ['claude-code'], session_token_budget: 8000 });
  await buildSkillIndex({ catalog: 'claude-code-project-sh', dirs: [shProj], scope: 'project', harness: 'claude-code' }, { runtime: ambActHost, env: {} });
  await buildSkillIndex({ catalog: 'claude-code-user', dirs: [shUser], harness: 'claude-code' }, { runtime: ambActHost, env: {} });
  const ambActRes = await resolveClaudeSkillActivation(ambActHost.paths.stateRoot, { id: 'core-law', session_id: 's-amb' }, {
    configFile: ambActHost.paths.configFile,
    catalogs: ['claude-code-project-sh', 'claude-code-user'],
    env: {},
  });
  assert.equal(ambActRes.skipped, 'ambiguous_activation');
  assert.equal(ambActRes.block, '');

  // 2c. Bare activation falling back to gsk:<id> also detects duplicate gsk:<id> across catalogs
  const gskDupA = join(dir, 'gsk-dup-a.json');
  const gskDupB = join(dir, 'gsk-dup-b.json');
  writeFileSync(gskDupA, JSON.stringify([
    { id: 'gsk:dep-a', name: 'dep-a', description: 'Dep A.', namespace: 'gsk', body: 'A' },
    { id: 'gsk:dup-act', name: 'dup-act', description: 'Dup A.', namespace: 'gsk', composes: ['gsk:dep-a'], body: 'P' },
  ]));
  writeFileSync(gskDupB, JSON.stringify([
    { id: 'gsk:dep-b', name: 'dep-b', description: 'Dep B.', namespace: 'gsk', body: 'B' },
    { id: 'gsk:dup-act', name: 'dup-act', description: 'Dup B.', namespace: 'gsk', composes: ['gsk:dep-b'], body: 'P' },
  ]));
  await buildSkillIndex({ catalog: 'gsk-dup-a', fromJson: gskDupA, harness: 'claude-code' }, { runtime: ambActHost, env: {} });
  await buildSkillIndex({ catalog: 'gsk-dup-b', fromJson: gskDupB, harness: 'claude-code' }, { runtime: ambActHost, env: {} });
  const gskDupRes = await resolveClaudeSkillActivation(ambActHost.paths.stateRoot, { id: 'dup-act', session_id: 's-dup-gsk' }, {
    configFile: ambActHost.paths.configFile,
    catalogs: ['gsk-dup-a', 'gsk-dup-b'],
    env: {},
  });
  assert.equal(gskDupRes.skipped, 'ambiguous_activation', 'bare fallback to duplicate gsk:<id> must withhold as ambiguous_activation');
  assert.equal(gskDupRes.block, '');

  // 3. Compact PostToolUse:Skill overflow (>400 tok from long paths) emits deferred-required warning instead of silent empty block
  const ovfHost = runtime(join(dir, 'ovf-act'));
  writeConfig(ovfHost, { enabled: true, harnesses: ['claude-code'], compose_max_children: 6, compose_skill_token_budget: 12000, session_token_budget: 8000 });
  const longDir = '/very/long/nested/workspace/directory/path/' + 'segment-'.repeat(30);
  const ovfChildren = Array.from({ length: 6 }, (_, i) => ({
    id: `ovf-child-${i + 1}`,
    name: `ovf-child-${i + 1}`,
    description: 'Long-path child.',
    body: 'C',
    tok: 100,
    path: `${longDir}ovf-child-${i + 1}/SKILL.md`,
  }));
  const ovfJson = join(dir, 'ovf.json');
  writeFileSync(ovfJson, JSON.stringify([
    ...ovfChildren,
    { id: 'ovf-parent', name: 'ovf-parent', description: 'Parent with 6 long-path children.', body: 'P', tok: 100, composes: ovfChildren.map(c => c.id) },
  ]));
  await buildSkillIndex({ catalog: 'claude-code-user', fromJson: ovfJson, harness: 'claude-code' }, { runtime: ovfHost, env: {} });
  const ovfRes = await resolveClaudeSkillActivation(ovfHost.paths.stateRoot, { id: 'ovf-parent', session_id: 's-ovf' }, {
    configFile: ovfHost.paths.configFile,
    env: {},
  });
  assert.ok(ovfRes.block.includes('Deferred required dependencies (budget exceeded)'), 'compact pointer overflow must emit deferred-required warning');
  assert.ok(ovfRes.block.includes('Do not execute normative steps'));
  assert.ok(ovfRes.diagnostics.some(d => d.code === 'compose_block_cap_exceeded'));

  // 3b. Remaining session budget of 70 tokens (< warnFull 93 tok, >= warnShort 52 tok) forces fallback from warnFull to warnShort
  const shortKey = sessionKey('on', 'claude-code', 's-ovf-short');
  await commitSession(ovfHost.paths.stateRoot, shortKey, {
    suggested: [], resuggested: [], tokens: 7930,
  });
  const ovfShortRes = await resolveClaudeSkillActivation(ovfHost.paths.stateRoot, { id: 'ovf-parent', session_id: 's-ovf-short' }, {
    configFile: ovfHost.paths.configFile,
    env: {},
  });
  assert.ok(ovfShortRes.block.includes('6 required skill(s) omitted'), 'tight remaining cap must emit warnShort fallback');

  // 4. Malformed YAML in closed frontmatter fails closed both at index-time (mutating: true) and in legacy-leaf disk probe (even without mutating: true)
  const malLeafDir = join(dir, 'mal-yaml-leaf');
  mkdirSync(join(malLeafDir, 'mal-mut'), { recursive: true });
  writeFileSync(
    join(malLeafDir, 'mal-mut', 'SKILL.md'),
    '---\nname: mal-mut\ndescription: [unclosed yaml bracket\nmutating: true\n---\n# Unrelated body alpha\n',
  );
  mkdirSync(join(malLeafDir, 'mal-bad-yaml'), { recursive: true });
  writeFileSync(
    join(malLeafDir, 'mal-bad-yaml', 'SKILL.md'),
    '---\nname: mal-bad-yaml\ndescription: [unclosed yaml bracket\n---\n# Unrelated body beta\n',
  );
  const malProjDir = join(dir, 'mal-proj');
  writeSkill(malProjDir, 'mal-caller', ['name: mal-caller', 'description: Project caller.', 'triggers:', '  - zenith qxgamma caller', 'composes:', '  - mal-mut', '  - mal-bad-yaml']);
  await buildSkillIndex({ catalog: 'mal-leaf', dirs: [malLeafDir], harness: 'codex' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'mal-proj', dirs: [malProjDir], scope: 'project', harness: 'codex' }, { runtime: host, env: {} });
  const malOut = (await resolveSkills(
    { message: 'zenith qxgamma caller', harness: 'codex' },
    { runtime: host, catalogs: ['mal-proj', 'mal-leaf'], offline: true, env: {} },
  )).output;
  assert.ok(!malOut.suggestions.some(s => s.id === 'mal-mut'), 'malformed YAML frontmatter with mutating: true must fail closed');
  assert.ok(!malOut.suggestions.some(s => s.id === 'mal-bad-yaml'), 'malformed YAML frontmatter in legacy-leaf disk probe must fail closed');
  assert.ok(malOut.compose.diagnostics.some(d => d.code === 'compose_cross_source_blocked' && d.child === 'mal-mut'));
  assert.ok(malOut.compose.diagnostics.some(d => d.code === 'compose_cross_source_blocked' && d.child === 'mal-bad-yaml'));

  // 4b. Malformed YAML inside a composes: 1 catalog also indexes mut: 1 so cross-source guard cannot bypass it
  const malCmpDir = join(dir, 'mal-cmp-cat');
  mkdirSync(join(malCmpDir, 'mal-in-cmp'), { recursive: true });
  writeFileSync(join(malCmpDir, 'mal-in-cmp', 'SKILL.md'), '---\nname: mal-in-cmp\ndescription: [broken yaml\n---\n# Body\n');
  writeSkill(malCmpDir, 'cmp-sibling', ['name: cmp-sibling', 'description: Sibling.', 'composes:', '  - mal-in-cmp']);
  await buildSkillIndex({ catalog: 'mal-cmp-cat', dirs: [malCmpDir], harness: 'codex' }, { runtime: host, env: {} });
  const malCmpIx = IndexReader.openMeta(join(host.paths.stateRoot, 'skill-index', 'mal-cmp-cat', 'index.bin'));
  try {
    const docIdx = malCmpIx.docOfId('mal-in-cmp');
    assert.equal(malCmpIx.meta(docIdx).mut, 1, 'malformed frontmatter in composes:1 catalog must set mut: 1 at index time');
  } finally { malCmpIx.close(); }

  // 4b2. JSON+folder merge: JSON mutating: false must NOT overwrite on-disk malformed/mutating SKILL.md; comment-only YAML frontmatter stays read-only (mut !== 1)
  const commentDir = join(dir, 'comment-only-dir');
  mkdirSync(join(commentDir, 'comment-only-ro'), { recursive: true });
  writeFileSync(join(commentDir, 'comment-only-ro', 'SKILL.md'), '---\n# valid comment-only frontmatter\n---\n# Read-only body\n');
  const mergeJson = join(dir, 'merge-mal.json');
  writeFileSync(mergeJson, JSON.stringify([
    { id: 'mal-in-cmp', name: 'mal-in-cmp', description: 'Mal merged.', mutating: false, body: '' },
    { id: 'comment-only-ro', name: 'comment-only-ro', description: 'Comment-only valid metadata.', body: '' },
    { id: 'merge-parent', name: 'merge-parent', description: 'Parent.', composes: ['mal-in-cmp', 'comment-only-ro'], body: 'P' },
  ]));
  await buildSkillIndex({ catalog: 'merge-mal', fromJson: mergeJson, dirs: [malCmpDir, commentDir], harness: 'codex' }, { runtime: host, env: {} });
  const mergeIx = IndexReader.openMeta(join(host.paths.stateRoot, 'skill-index', 'merge-mal', 'index.bin'));
  try {
    assert.equal(mergeIx.meta(mergeIx.docOfId('mal-in-cmp')).mut, 1, 'JSON mutating: false must not downgrade malformed on-disk SKILL.md');
    assert.equal(mergeIx.meta(mergeIx.docOfId('comment-only-ro')).mut, undefined, 'comment-only YAML frontmatter is valid empty metadata, not mutating');
  } finally { mergeIx.close(); }

  // 4c. Trusted parent requiring an untrusted owner-only child on a non-owner turn marks incomplete_required (not optional_omitted)
  const untPrivDir = join(dir, 'unt-priv-proj');
  const trCallerDir = join(dir, 'tr-priv-caller');
  writeSkill(untPrivDir, 'unt-owner-dep', ['name: unt-owner-dep', 'description: Untrusted owner dep.', 'audience: owner']);
  writeSkill(trCallerDir, 'tr-owner-caller', ['name: tr-owner-caller', 'description: Trusted caller.', 'triggers:', '  - zenith qxowner untrusted', 'composes:', '  - unt-owner-dep']);
  await buildSkillIndex({ catalog: 'unt-priv-proj', dirs: [untPrivDir], scope: 'project', harness: 'codex' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'tr-priv-caller', dirs: [trCallerDir], harness: 'codex' }, { runtime: host, env: {} });
  const trOwnerOut = (await resolveSkills(
    { message: 'zenith qxowner untrusted', harness: 'codex' },
    { runtime: host, catalogs: ['tr-priv-caller', 'unt-priv-proj'], audience: 'others', offline: true, env: {} },
  )).output;
  assert.equal(trOwnerOut.compose.groups[0].status, 'incomplete_required', 'trusted parent requiring untrusted owner-only skill on non-owner turn must mark incomplete_required');
  assert.equal(trOwnerOut.compose.groups[0].reason, 'compose_audience_blocked');
  assert.ok(!trOwnerOut.block.includes('unt-owner-dep'));

  // 5. Torn receipt.json / index.bin mismatch in Claude activation fails closed (withheld)
  const tornHost = runtime(join(dir, 'torn-act'));
  writeConfig(tornHost, { enabled: true, harnesses: ['claude-code'], session_token_budget: 8000 });
  const tornDir = join(dir, 'torn-skills-a');
  writeSkill(tornDir, 't-base', ['name: t-base', 'description: Base.']);
  writeSkill(tornDir, 't-parent', ['name: t-parent', 'description: Parent.', 'composes:', '  - t-base']);
  await buildSkillIndex({ catalog: 'claude-code-user', dirs: [tornDir], harness: 'claude-code' }, { runtime: tornHost, env: {} });
  const tornRecPath = join(tornHost.paths.stateRoot, 'skill-index', 'claude-code-user', 'receipt.json');
  const tornIxPath = join(tornHost.paths.stateRoot, 'skill-index', 'claude-code-user', 'index.bin');
  const savedOldReceipt = readFileSync(tornRecPath, 'utf8');
  // Rebuild with identical-length/identical-count skill ID (t-basx vs t-base) so size & skill_count match, then restore old receipt.json
  const tornDir2 = join(dir, 'torn-skills-b');
  writeSkill(tornDir2, 't-basx', ['name: t-basx', 'description: Basx.']);
  writeSkill(tornDir2, 't-parent', ['name: t-parent', 'description: Parent.', 'composes:', '  - t-basx']);
  await buildSkillIndex({ catalog: 'claude-code-user', dirs: [tornDir2], harness: 'claude-code' }, { runtime: tornHost, env: {} });
  const newRec = JSON.parse(readFileSync(tornRecPath, 'utf8'));
  const oldRec = JSON.parse(savedOldReceipt);
  assert.equal(newRec.catalog.skill_count, oldRec.catalog.skill_count);
  assert.equal(newRec.index.size, oldRec.index.size, 'same-size index.bin proves sha256 fd verification catches torn publication');
  assert.ok(existsSync(tornIxPath));
  writeFileSync(tornRecPath, savedOldReceipt);
  const tornRes = await resolveClaudeSkillActivation(tornHost.paths.stateRoot, { id: 't-parent', session_id: 's-torn' }, {
    configFile: tornHost.paths.configFile,
    env: {},
  });
  assert.equal(tornRes.skipped, 'withheld', 'same-size/same-count torn receipt/index pair must fail closed via fd sha256 check');
  assert.equal(tornRes.block, '');

  // 6. Hidden-ID checks apply to the resolved canonical target ID (no alias collisions),
  //    while unavailable/unindexed hidden targets stay redacted as compose_excluded with zero disclosure.
  const nsHideJson = join(dir, 'ns-hide.json');
  writeFileSync(nsHideJson, JSON.stringify([
    { id: 'acme:base', name: 'base', description: 'Acme base.', namespace: 'acme', body: 'Acme base', tok: 100 },
    { id: 'acme:parent', name: 'parent', description: 'Acme parent.', namespace: 'acme', triggers: ['zenith acme ns hide'], composes: ['base'], body: 'Acme parent', tok: 100 },
    { id: 'base', name: 'base', description: 'Bare base.', body: 'Bare base', tok: 100 },
    { id: 'bare-parent', name: 'bare-parent', description: 'Bare parent.', triggers: ['zenith bare alias hide'], composes: ['base'], body: 'Bare parent', tok: 100 },
    { id: 'missing-hidden-parent', name: 'missing-hidden-parent', description: 'Missing hidden parent.', triggers: ['zenith missing hidden fallback'], composes: ['secret-unindexed'], body: 'Parent', tok: 100 },
    { id: 'gsk:base', name: 'base', description: 'Gsk base.', namespace: 'gsk', body: 'Gsk base', tok: 100 },
  ]));
  await buildSkillIndex({ catalog: 'ns-hide', fromJson: nsHideJson, harness: 'claude-code' }, { runtime: host, env: {} });
  for (const hiddenList of [['gsk:base'], ['base']]) {
    const nsHideOut = (await resolveSkills(
      { message: 'zenith acme ns hide', harness: 'claude-code' },
      { runtime: host, catalogs: ['ns-hide'], hidden: hiddenList, offline: true, env: {} },
    )).output;
    const acmeGrp = nsHideOut.compose.groups.find(g => g.primary === 'acme:parent');
    assert.equal(acmeGrp?.status, 'runnable', `hiding ${hiddenList[0]} must not suppress acme:parent -> acme:base`);
    assert.deepEqual(acmeGrp?.required_children, ['acme:base']);
  }
  const bareAliasOut = (await resolveSkills(
    { message: 'zenith bare alias hide', harness: 'claude-code' },
    { runtime: host, catalogs: ['ns-hide'], hidden: ['gsk:base'], offline: true, env: {} },
  )).output;
  const bareGrp = bareAliasOut.compose.groups.find(g => g.primary === 'bare-parent');
  assert.equal(bareGrp?.status, 'runnable', 'hiding gsk:base must not suppress unnamespaced parent -> visible bare base');
  assert.deepEqual(bareGrp?.required_children, ['base']);

  const unindexedHiddenOut = (await resolveSkills(
    { message: 'zenith missing hidden fallback', harness: 'claude-code' },
    { runtime: host, catalogs: ['ns-hide'], hidden: ['secret-unindexed'], offline: true, env: {} },
  )).output;
  const unidxGrp = unindexedHiddenOut.compose.groups.find(g => g.primary === 'missing-hidden-parent');
  assert.equal(unidxGrp?.status, 'incomplete_required');
  assert.equal(unidxGrp?.reason, 'compose_excluded');
  assert.ok(!unindexedHiddenOut.block.includes('secret-unindexed'), 'unindexed hidden target must not leak in block');
  assert.ok(!JSON.stringify(unindexedHiddenOut.compose.diagnostics).includes('secret-unindexed'), 'unindexed hidden target must not leak in diagnostics');

  // 6b. Ambiguous suffix match and deprecated replaced_by never leak a raw hidden string
  const hideLeakJson = join(dir, 'hide-leak.json');
  writeFileSync(hideLeakJson, JSON.stringify([
    { id: 'foo:secretleaf', name: 'secretleaf', description: 'Foo leaf.', namespace: 'foo', body: 'F', tok: 100 },
    { id: 'bar:secretleaf', name: 'secretleaf', description: 'Bar leaf.', namespace: 'bar', body: 'B', tok: 100 },
    { id: 'amb-leak-parent', name: 'amb-leak-parent', description: 'Ambiguous parent.', triggers: ['zenith qxamb hidden leak'], composes: ['secretleaf'], body: 'P', tok: 100 },
    { id: 'acme:secretleaf', name: 'secretleaf', description: 'Acme leaf.', namespace: 'acme', body: 'A', tok: 100 },
    { id: 'acme:dep-old', name: 'dep-old', description: 'Deprecated.', namespace: 'acme', deprecated: true, replaced_by: 'secretleaf', body: 'O', tok: 100 },
    { id: 'acme:dep-parent', name: 'dep-parent', description: 'Dep parent.', namespace: 'acme', triggers: ['zenith qxdep hidden leak'], composes: ['dep-old'], body: 'DP', tok: 100 },
  ]));
  await buildSkillIndex({ catalog: 'hide-leak', fromJson: hideLeakJson, harness: 'claude-code' }, { runtime: host, env: {} });
  const ambLeakOut = (await resolveSkills(
    { message: 'zenith qxamb hidden leak', harness: 'claude-code' },
    { runtime: host, catalogs: ['hide-leak'], hidden: ['secretleaf'], offline: true, env: {} },
  )).output;
  assert.equal(ambLeakOut.compose.groups[0].status, 'incomplete_required');
  assert.ok(!ambLeakOut.block.includes('secretleaf'), 'ambiguous path must not leak raw hidden name in block');
  assert.ok(!JSON.stringify(ambLeakOut.compose.diagnostics).includes('secretleaf'), 'ambiguous path must not leak raw hidden name in diagnostics');

  const depLeakOut = (await resolveSkills(
    { message: 'zenith qxdep hidden leak', harness: 'claude-code' },
    { runtime: host, catalogs: ['hide-leak'], hidden: ['secretleaf'], offline: true, env: {} },
  )).output;
  assert.equal(depLeakOut.compose.groups[0].status, 'incomplete_required');
  assert.equal(depLeakOut.compose.groups[0].reason, 'compose_deprecated');
  assert.ok(!depLeakOut.block.includes('secretleaf'), 'deprecated replaced_by must not leak raw hidden name in block');
  assert.ok(!JSON.stringify(depLeakOut.compose.diagnostics).includes('secretleaf'), 'deprecated replaced_by must not leak raw hidden name in diagnostics');
  const depVisibleOut = (await resolveSkills(
    { message: 'zenith qxdep hidden leak', harness: 'claude-code' },
    { runtime: host, catalogs: ['hide-leak'], offline: true, env: {} },
  )).output;
  assert.ok(JSON.stringify(depVisibleOut.compose.diagnostics).includes('secretleaf'), 'positive control: visible replaced_by must be emitted when not hidden');

  // 7. Ambiguous bare preloaded ID across shadowing catalogs does NOT drop the trusted pointer
  const ambPreOut = (await resolveSkills(
    { message: 'zenith shadow host check', harness: 'codex' },
    { runtime: host, catalogs: ['sh-proj', 'sh-user'], preloaded: ['core-law'], offline: true, env: {} },
  )).output;
  assert.deepEqual(ambPreOut.compose.groups[0].required_children, ['core-law'], 'ambiguous bare preloaded ID across multiple catalogs must still emit trusted pointer');

  // 8. auto_rebuild: false prevents stale.stamp writes in resolveClaudeSkillActivation
  const noAutoHost = runtime(join(dir, 'no-auto'));
  writeConfig(noAutoHost, { enabled: true, harnesses: ['claude-code'], auto_rebuild: false, session_token_budget: 8000 });
  const noAutoDir = join(dir, 'no-auto-skills');
  writeSkill(noAutoDir, 'na-mid', ['name: na-mid', 'description: Legacy mid.']);
  writeSkill(noAutoDir, 'na-parent', ['name: na-parent', 'description: Parent.', 'composes:', '  - na-mid']);
  await buildSkillIndex({ catalog: 'claude-code-user', dirs: [noAutoDir], harness: 'claude-code' }, { runtime: noAutoHost, env: {} });
  // Simulate pre-audience receipt on non-owner turn with auto_rebuild: false
  const naRecPath = join(noAutoHost.paths.stateRoot, 'skill-index', 'claude-code-user', 'receipt.json');
  const naRec = JSON.parse(readFileSync(naRecPath, 'utf8'));
  delete naRec.catalog.audiences;
  writeFileSync(naRecPath, JSON.stringify(naRec));
  const naRes = await resolveClaudeSkillActivation(noAutoHost.paths.stateRoot, { id: 'na-parent', session_id: 's-na' }, {
    configFile: noAutoHost.paths.configFile,
    audience: 'others',
    env: {},
  });
  assert.equal(naRes.skipped, 'withheld');
  assert.equal(existsSync(join(noAutoHost.paths.stateRoot, 'skill-index', 'claude-code-user', 'stale.stamp')), false, 'auto_rebuild: false must prevent stale.stamp writes in activation hook');
});
