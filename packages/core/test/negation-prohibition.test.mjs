import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  IndexReader,
  buildSkillIndex,
  openCatalog,
  resolveSkills,
  stripNegatedClauses,
} from '@gskills/core/resolver';
import { stripNegatedClausesDetailed } from '@gskills/core/resolver/tokenize';
import { __setPickerTransportForTests } from '@gskills/core/testing';
import { extractSelectorCandidates } from '../dist/resolver/rank.js';
import { extractProhibitedSkillIds } from '../dist/resolver/resolve.js';
import { applyBookIndexSurfacing, readBookSurfacingGate } from '../dist/resolver/book-index.js';
import { catalogFile } from '../dist/resolver/paths.js';
import { runtime } from './runtime.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const SKILLS_ROOT = join(REPO_ROOT, 'skills');

function mkTmp(t, label) {
  const dir = mkdtempSync(join(tmpdir(), `gskills-a10-${label}-`));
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

function linkDefaultStandaloneCatalog(t) {
  const dir = mkTmp(t, 'repo-st');
  const sets = JSON.parse(readFileSync(join(REPO_ROOT, 'sets.json'), 'utf8'));
  const bm = JSON.parse(readFileSync(join(REPO_ROOT, 'brain-modes.json'), 'utf8'));
  const optInOnly = new Set();
  for (const [, setDef] of Object.entries(sets.sets)) {
    if (setDef.opt_in_only === true) {
      for (const sk of setDef.skills ?? []) optInOnly.add(sk);
    }
  }
  const skillsDir = join(dir, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  for (const [slug, mode] of Object.entries(bm.skills)) {
    const brainMode = typeof mode === 'string' ? mode : mode?.brain_mode;
    if (brainMode === 'required') continue;
    if (!existsSync(join(SKILLS_ROOT, slug, 'SKILL.md'))) continue;
    if (!optInOnly.has(slug)) {
      symlinkSync(join(SKILLS_ROOT, slug), join(skillsDir, slug));
    }
  }
  return { dir, skillsDir };
}

test('A10 direct prohibitions, quoted/backtick targets, sentence punctuation, and explicit contrasts on standalone catalog', async (t) => {
  const { dir, skillsDir } = linkDefaultStandaloneCatalog(t);
  const host = runtime(dir);
  await buildSkillIndex({ catalog: 'standalone', dirs: [skillsDir], harness: 'codex' }, { runtime: host });

  // Punctuated contrasts & sentence-boundary prohibitions keep standalone "Use <alt>." as match_strength: named
  for (const p of [
    'Use excalidraw, not mermaid.',
    'Instead of mermaid, use excalidraw.',
    "Don't use mermaid. Use excalidraw.",
    "Do not use `mermaid`. Use excalidraw.",
    "Don't use $mermaid! Use excalidraw.",
    'Rather than invoking $qr-code, use excalidraw.',
    'Instead of running $mermaid, use excalidraw.',
  ]) {
    const r = await resolveSkills({ message: p, harness: 'codex' }, { runtime: host, catalogs: ['standalone'], offline: true });
    assert.equal(r.output.suggestions[0]?.id, 'excalidraw', `expected excalidraw #1 for "${p}"`);
    assert.equal(r.output.suggestions[0]?.match_strength, 'named', `expected named strength for "${p}"`);
    assert.ok(!r.output.suggestions.some(s => s.id === 'mermaid' || s.id === 'qr-code'), `prohibited skill must not appear for "${p}"`);
  }

  // Goal-splitting and wrapped backtick/quote targets never resurface prohibited skills
  for (const [prompt, banned] of [
    ["Don't use $qr-code to make a qr-code SVG.", 'qr-code'],
    ["Don't use excalidraw to make an excalidraw diagram.", 'excalidraw'],
    ['Do not use `mermaid` to make a mermaid diagram', 'mermaid'],
    ["Do not use 'mermaid' to make a mermaid diagram", 'mermaid'],
    ['Do not use "mermaid" to make a mermaid diagram', 'mermaid'],
    ['Do not use `$mermaid` to make a mermaid diagram', 'mermaid'],
    ['Do not use “mermaid” to make a mermaid diagram', 'mermaid'],
  ]) {
    const r = await resolveSkills({ message: prompt, harness: 'codex' }, { runtime: host, catalogs: ['standalone'], offline: true });
    assert.ok(!r.output.suggestions.some(s => s.id === banned), `prohibited skill ${banned} must never resurface for "${prompt}"`);
  }

  // Explicit contrasts, method-vs-goal infinitive preservation, pure prohibitions, and additive/definitional preservation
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
});

test('A10 contrastive action-verb phrasing and benign-contrast preservation', async (t) => {
  const dir = mkTmp(t, 'contrast-verbs');
  const host = runtime(dir);
  const catJson = join(dir, 'skills.json');
  writeFileSync(catJson, JSON.stringify([
    { id: 'qr-code', name: 'qr-code', description: 'Generate QR code SVG or PNG images.', triggers: ['make a qr code'], body: 'QR code', tok: 80 },
    { id: 'mermaid', name: 'mermaid', description: 'Render mermaid architecture diagrams.', triggers: ['draw a diagram', 'make a diagram'], body: 'Mermaid diagram', tok: 80 },
    { id: 'excalidraw', name: 'excalidraw', description: 'Draw hand-drawn whiteboard architecture diagrams.', triggers: ['draw a diagram', 'make a diagram'], body: 'Excalidraw diagram', tok: 80 },
    { id: 'graphviz', name: 'graphviz', description: 'Render graphviz dot diagrams.', triggers: ['diagram with graphviz'], body: 'Graphviz', tok: 80 },
    { id: 'acme@mkt:design-guide', name: 'design-guide', namespace: 'acme', description: 'Acme design guide rules.', triggers: ['design guide'], body: 'Acme guide', tok: 80 },
  ]));
  await buildSkillIndex({ catalog: 'cv-cat', fromJson: catJson }, { runtime: host });

  // Contrastive action-verb phrasings must strip and prohibit without inverting into named matches
  const prohibCases = [
    ['Rather than invoking $qr-code, draw a diagram', 'qr-code'],
    ['Rather than invoking qr-code, draw a diagram', 'qr-code'],
    ['Rather than invoking `mermaid`, draw a diagram', 'mermaid'],
    ['Instead of running $mermaid, draw a diagram', 'mermaid'],
    ['Instead of running @mermaid, draw a diagram', 'mermaid'],
    ['Instead of running /mermaid, draw a diagram', 'mermaid'],
    ['Instead of running qr-code, draw a diagram', 'qr-code'],
    ['Instead of running the mermaid skill, draw a diagram', 'mermaid'],
    ['Instead of running skill mermaid, draw a diagram', 'mermaid'],
    ['Instead of running `mermaid`, draw a diagram', 'mermaid'],
    ['Instead of loading $mermaid, draw a diagram', 'mermaid'],
    ['Instead of loading acme:design-guide, draw a diagram', 'acme:design-guide'],
    ['Instead of calling $mermaid, draw a diagram', 'mermaid'],
    ['Make a diagram, not loading $mermaid', 'mermaid'],
    ['Make a diagram (not loading $mermaid)', 'mermaid'],
    ['Make a diagram, not running $mermaid', 'mermaid'],
    ['Make a diagram (not running $mermaid)', 'mermaid'],
    ['Make a diagram, not running qr-code', 'qr-code'],
    ['Make a diagram (not running qr-code)', 'qr-code'],
    ['Make a diagram, not loading the mermaid skill', 'mermaid'],
    ['Make a diagram (not loading `mermaid`)', 'mermaid'],
    ['Make a diagram, not invoking $qr-code', 'qr-code'],
    ['Make a diagram (not invoking $qr-code)', 'qr-code'],
  ];
  for (const [message, banned] of prohibCases) {
    const r = await resolveSkills({ message, harness: 'codex' }, { runtime: host, catalogs: ['cv-cat'], offline: true });
    assert.ok(
      !r.output.suggestions.some(s => s.id === banned),
      `prohibited ${banned} must not appear or invert to named for "${message}"; got ${JSON.stringify(r.output.suggestions.map(s => [s.id, s.match_strength]))}`,
    );
    assert.ok(
      r.output.suggestions.some(s => s.id === 'excalidraw'),
      `valid alternative excalidraw should remain eligible for "${message}"`,
    );
  }

  // Benign ordinary English contrast phrases must remain completely unstripped
  const benignCases = [
    'The server is down, not running',
    'The background worker is idle (not running)',
    'The dashboard is blank, not loading',
    'The dashboard is blank, not loading properly',
    'Use a dry-run flag instead of running migrations',
    'Check the logs instead of running tests',
    'Read cached JSON instead of loading everything into memory',
    'Write pure SQL rather than running an ORM migration',
    'Return cached data, not loading from the database',
    'Use a mock instead of calling the external API',
    'Run in safe mode rather than mode: fast',
  ];
  for (const text of benignCases) {
    const detailed = stripNegatedClausesDetailed(text);
    assert.equal(detailed.text, text, `benign contrast phrase must not be stripped: "${text}"`);
    assert.equal(detailed.stripped, '', `benign contrast phrase must record empty stripped: "${text}"`);
    assert.equal(detailed.prohibited, '', `benign contrast phrase must record empty prohibited: "${text}"`);
  }
});

test('A10 namespace isolation, marketplace IDs, previous_user_message fallback, preloaded override, and meta-only lookup', async (t) => {
  const dir = mkTmp(t, 'ns-meta');
  const host = runtime(dir);
  const catJson = join(dir, 'skills.json');
  writeFileSync(catJson, JSON.stringify([
    { id: 'qr-code', name: 'qr-code', description: 'Generate QR code SVG or PNG images.', triggers: ['make a qr code'], body: 'QR code', tok: 80 },
    { id: 'mermaid', name: 'mermaid', description: 'Render mermaid architecture diagrams.', triggers: ['mermaid diagram'], body: 'Mermaid', tok: 80 },
    { id: 'gsk:mermaid', name: 'mermaid', namespace: 'gsk', description: 'Stock mermaid diagrams.', triggers: ['mermaid diagram'], body: 'Stock mermaid', tok: 80 },
    { id: 'graphviz', name: 'graphviz', description: 'Render graphviz dot diagrams.', triggers: ['diagram with graphviz'], body: 'Graphviz', tok: 80 },
    { id: 'design-guide', name: 'design-guide', description: 'Stock typography design guide.', triggers: ['design guide typography'], body: 'Stock guide', tok: 80 },
    { id: 'acme@mkt1:my-tool', name: 'my-tool', namespace: 'acme', description: 'Acme marketplace tool one.', triggers: ['acme my tool'], body: 'Acme tool 1', tok: 80 },
    { id: 'acme@mkt2:my-tool', name: 'my-tool', namespace: 'acme', description: 'Acme marketplace tool two.', triggers: ['acme my tool'], body: 'Acme tool 2', tok: 80 },
    { id: 'custom-pkg@mkt1:renamed-tool', name: 'renamed-tool', namespace: 'acme', description: 'Manifest-renamed plugin tool.', triggers: ['acme renamed tool'], body: 'Renamed', tok: 80 },
    { id: 'acme@mkt:design-guide', name: 'design-guide', namespace: 'acme', description: 'Acme marketplace design guide.', triggers: ['design guide typography'], body: 'Acme rules', tok: 80 },
    { id: 'beta:design-guide', name: 'design-guide', description: 'Beta design guide without namespace field.', triggers: ['beta design guide'], body: 'Beta rules', tok: 80 },
    { id: 'deck-parent', name: 'deck-parent', description: 'Build slide deck presentations.', triggers: ['build slide deck'], body: 'Deck', tok: 80, composes: ['design-guide'] },
  ]));
  await buildSkillIndex({ catalog: 'a10-cat', fromJson: catJson }, { runtime: host });

  // File-preservation & file-mutation clauses do not ban the skill itself
  const rLeave = await resolveSkills(
    { message: 'Leave the existing qr-code untouched; generate a new QR code', harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true },
  );
  assert.equal(rLeave.output.suggestions[0]?.id, 'qr-code');
  const rEdit = await resolveSkills(
    { message: 'Do not edit qr-code; generate a new QR code', harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true },
  );
  assert.equal(rEdit.output.suggestions[0]?.id, 'qr-code');

  // Bare prohibition preserves namespaced plugin sibling; gsk: bans bare stock slug
  const rNsContrast = await resolveSkills(
    { message: 'Instead of design-guide, use acme:design-guide', harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true },
  );
  assert.equal(rNsContrast.output.suggestions[0]?.id, 'acme:design-guide');
  assert.ok(!rNsContrast.output.suggestions.some(s => s.id === 'design-guide'));

  const rGskProhib = await resolveSkills(
    { message: "Don't use $gsk:qr-code to make a qr-code SVG.", harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true },
  );
  assert.ok(!rGskProhib.output.suggestions.some(s => s.id === 'qr-code'));

  // Marketplace-disambiguated display ID prohibition
  const rMkt = await resolveSkills(
    { message: 'Do not use acme:design-guide to make a design-guide typography', harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true },
  );
  assert.ok(!rMkt.output.suggestions.some(s => s.id === 'acme:design-guide' || s.id === 'acme@mkt:design-guide'));

  // Unscoped meta-only IndexReader fallback matches non-gsk marketplace IDs (acme@mkt1:my-tool -> acme:my-tool) and manifest-renamed plugins
  const metaReader = IndexReader.openMeta(catalogFile(host.paths.stateRoot, 'a10-cat', 'index.bin'));
  t.after(() => metaReader.close());
  assert.equal(metaReader.isMetaOnly, true);
  const metaProhib = extractProhibitedSkillIds('Do not use acme:my-tool', 'run a tool', [{ ix: metaReader }]);
  assert.ok(metaProhib.has('acme@mkt1:my-tool'), 'unscoped isMetaOnly fallback must match acme@mkt1:my-tool for acme:my-tool');
  assert.ok(metaProhib.has('acme@mkt2:my-tool'), 'unscoped isMetaOnly fallback must match acme@mkt2:my-tool for acme:my-tool');
  assert.ok(metaProhib.has('acme:my-tool'), 'unscoped isMetaOnly fallback must include canonical acme:my-tool');
  const metaRenamed = extractProhibitedSkillIds('Do not use acme:renamed-tool', 'run a tool', [{ ix: metaReader }]);
  assert.ok(metaRenamed.has('custom-pkg@mkt1:renamed-tool'), 'unscoped isMetaOnly fallback must match manifest-renamed marketplace skill');
  const metaSpecific = extractProhibitedSkillIds('Do not use acme@mkt1:my-tool', 'run a tool', [{ ix: metaReader }]);
  assert.ok(metaSpecific.has('acme@mkt1:my-tool'));
  assert.ok(!metaSpecific.has('acme@mkt2:my-tool'), 'explicit @mkt1 prohibition must not ban sibling @mkt2');
  assert.ok(!metaSpecific.has('acme:my-tool'), 'explicit @mkt1 prohibition must not broaden to canonical acme:my-tool');

  // previous_user_message fallback honors goal-split prohibitions
  const rPrev = await resolveSkills(
    { message: 'Please proceed with that request', previous_user_message: "Don't use $qr-code to make a qr-code SVG.", harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true },
  );
  assert.ok(!rPrev.output.suggestions.some(s => s.id === 'qr-code'));

  // Explicit per-turn prohibition overrides preloaded SessionStart pin in compose
  const rPreloadOverride = await resolveSkills(
    { message: 'Build slide deck, do not use design-guide', harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true, preloaded: ['design-guide'] },
  );
  assert.ok(!rPreloadOverride.output.suggestions.some(s => s.id === 'design-guide'));
  assert.equal(rPreloadOverride.output.compose?.groups[0]?.status, 'incomplete_required');

  // Namespaced contrast clauses strip cleanly without :slug inversion
  const rColon1 = await resolveSkills(
    { message: 'Make a diagram with graphviz rather than gsk:mermaid', harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true },
  );
  assert.equal(rColon1.output.suggestions[0]?.id, 'graphviz');
  assert.ok(!rColon1.output.suggestions.some(s => s.id === 'gsk:mermaid' || s.id === 'mermaid'));

  const rColon2 = await resolveSkills(
    { message: 'Build slide deck, not acme:design-guide', harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true },
  );
  assert.ok(!rColon2.output.suggestions.some(s => s.id === 'acme:design-guide' || s.id === 'acme@mkt:design-guide'));
  assert.ok(!rColon2.output.suggestions.some(s => s.id === 'design-guide' && s.match_strength === 'named'));

  // '@' explicit sigil prohibitions strip & ban cleanly
  for (const [msg, banned] of [
    ['Avoid @mermaid to make a mermaid diagram', 'mermaid'],
    ['Skip @design-guide to make a design-guide typography', 'design-guide'],
    ['Do not @design-guide to make a design-guide typography', 'design-guide'],
    ['Skip @acme:design-guide to make a design-guide typography', 'acme:design-guide'],
  ]) {
    const rAt = await resolveSkills({ message: msg, harness: 'codex' }, { runtime: host, catalogs: ['a10-cat'], offline: true });
    assert.ok(!rAt.output.suggestions.some(s => s.id === banned || s.id === `gsk:${banned}`), `must ban ${banned} on "${msg}"`);
  }

  // 64 compound prose tokens do not starve PROHIB_TARGET_RE, and optional article "the" is handled
  const prosePad = Array.from({ length: 64 }, (_, i) => `non-standard-${i}`).join(' ');
  const rStarve = await resolveSkills(
    { message: `Do not use mermaid with ${prosePad} styling to make a mermaid diagram`, harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true },
  );
  assert.ok(!rStarve.output.suggestions.some(s => s.id === 'mermaid' || s.id === 'gsk:mermaid'));
  const rArt = await resolveSkills(
    { message: 'Do not use the mermaid to make a mermaid diagram', harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true },
  );
  assert.ok(!rArt.output.suggestions.some(s => s.id === 'mermaid' || s.id === 'gsk:mermaid'));

  // --from-json skill without explicit namespace derives namespace from id prefix
  const rJsonNs1 = await resolveSkills(
    { message: 'Make a beta design guide, do not use design-guide', harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true },
  );
  assert.ok(rJsonNs1.output.suggestions.some(s => s.id === 'beta:design-guide'));
  const rJsonNs2 = await resolveSkills(
    { message: 'Do not use beta:design-guide; use design-guide for beta design guide', harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true },
  );
  assert.ok(!rJsonNs2.output.suggestions.some(s => s.id === 'beta:design-guide'));

  // Mid-sentence '/mermaid' path does not cancel prohibition, while leading '/mermaid' invokes
  const rSlashPath = await resolveSkills(
    { message: 'Do not use mermaid to build a mermaid diagram under /mermaid', harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true },
  );
  assert.ok(!rSlashPath.output.suggestions.some(s => s.id === 'mermaid' || s.id === 'gsk:mermaid'));
  const rLeadSlash = await resolveSkills(
    { message: '/mermaid build a diagram', harness: 'codex' },
    { runtime: host, catalogs: ['a10-cat'], offline: true },
  );
  assert.ok(rLeadSlash.output.suggestions.some(s => s.id === 'mermaid' || s.id === 'gsk:mermaid'));
});

test('A10 book-index transitive & marketplace-disambiguated composed-child prohibitions and preloaded subtraction', async (t) => {
  const dir = mkTmp(t, 'book-compose-prohib');
  const host = runtime(dir);

  // Build a real claude_plugins catalog with:
  // 1) gsk@aaa-other (colliding stock plugin, disabled on turn so gsk@gsk-local is live)
  // 2) gsk@gsk-local (disambiguated gsk@gsk-local:stock-guide, gsk@gsk-local:mid-helper -> gsk:stock-guide,
  //    gsk@gsk-local:stock-parent -> gsk:stock-guide, gsk@gsk-local:deep-parent -> gsk:mid-helper)
  // 3) acme@mkt0 (colliding acme plugin, disabled) + acme@mkt1 (disambiguated acme@mkt1:my-tool)
  const claudeDir = join(dir, 'claude-home');
  const gskOtherRoot = join(claudeDir, 'plugins', 'cache', 'aaa-other', 'gsk');
  const gskLocalRoot = join(claudeDir, 'plugins', 'cache', 'gsk-local', 'gsk');
  const acmeMkt0Root = join(claudeDir, 'plugins', 'cache', 'mkt0', 'acme');
  const acmeMkt1Root = join(claudeDir, 'plugins', 'cache', 'mkt1', 'acme');

  writeSkill(join(gskOtherRoot, 'skills'), 'stock-guide', { description: 'Other plugin stock guide.' });
  writeSkill(join(gskOtherRoot, 'skills'), 'mid-helper', { description: 'Other plugin mid helper.' });
  writeSkill(join(gskOtherRoot, 'skills'), 'stock-parent', { description: 'Other plugin stock parent.' });
  writeSkill(join(gskOtherRoot, 'skills'), 'deep-parent', { description: 'Other plugin deep parent.' });

  writeSkill(join(gskLocalRoot, 'skills'), 'stock-guide', { description: 'Trusted local stock guide.' });
  writeSkill(join(gskLocalRoot, 'skills'), 'mid-helper', {
    description: 'Trusted mid-level helper.',
    composes: [{ skill: 'gsk:stock-guide', mode: 'required', role: 'style rules' }],
  });
  writeSkill(join(gskLocalRoot, 'skills'), 'stock-parent', {
    description: 'Stock parent workflow.',
    composes: [{ skill: 'gsk:stock-guide', mode: 'required', role: 'style rules' }],
  });
  writeSkill(join(gskLocalRoot, 'skills'), 'deep-parent', {
    description: 'Transitive depth-2 parent workflow.',
    composes: [{ skill: 'gsk:mid-helper', mode: 'required', role: 'layout bridge' }],
  });
  writeSkill(join(gskLocalRoot, 'skills'), 'acme-consumer', {
    description: 'Parent referencing non-gsk marketplace tool.',
    composes: [{ skill: 'acme:my-tool', mode: 'optional', role: 'helper' }],
  });

  writeSkill(join(acmeMkt0Root, 'skills'), 'my-tool', { description: 'Disabled mkt0 acme tool.' });
  writeSkill(join(acmeMkt1Root, 'skills'), 'my-tool', { description: 'Live mkt1 acme tool.' });

  mkdirSync(join(claudeDir, 'plugins'), { recursive: true });
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({
    enabledPlugins: {
      'gsk@aaa-other': true,
      'gsk@gsk-local': true,
      'acme@mkt0': true,
      'acme@mkt1': true,
    },
  }));
  writeFileSync(join(claudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'gsk@aaa-other': [{ scope: 'user', installPath: gskOtherRoot, version: '1.0.0' }],
      'gsk@gsk-local': [{ scope: 'user', installPath: gskLocalRoot, version: '1.0.0' }],
      'acme@mkt0': [{ scope: 'user', installPath: acmeMkt0Root, version: '1.0.0' }],
      'acme@mkt1': [{ scope: 'user', installPath: acmeMkt1Root, version: '1.0.0' }],
    },
  }));

  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: claudeDir }, { runtime: host });

  // Also test depth-3 chain under compose_max_depth: 3 via a separate user catalog
  const depth3Dir = join(dir, 'depth3-skills');
  writeSkill(depth3Dir, 'd3-leaf', { description: 'Depth 3 leaf dependency.' });
  writeSkill(depth3Dir, 'd3-hop2', { description: 'Depth 2 hop.', composes: ['d3-leaf'] });
  writeSkill(depth3Dir, 'd3-hop1', { description: 'Depth 1 hop.', composes: ['d3-hop2'] });
  writeSkill(depth3Dir, 'd3-root', { description: 'Depth 3 root parent.', composes: ['d3-hop1'] });
  await buildSkillIndex({ catalog: 'depth3-cat', dirs: [depth3Dir], harness: 'codex' }, { runtime: host });

  const bookStoreDir = join(host.paths.stateRoot, 'books', 'state', 'default');
  mkdirSync(bookStoreDir, { recursive: true });
  writeFileSync(join(bookStoreDir, 'book-index.json'), JSON.stringify({
    store_id: 'default',
    books: [
      { shelf_slug: 'stock-book', title: 'Stock Guide Manual', visibility: 'public', sensitivity: 'public', concepts: ['quasargrid', 'typosynth'], skill_slug: 'stock-parent' },
      { shelf_slug: 'deep-book', title: 'Deep Chain Manual', visibility: 'public', sensitivity: 'public', concepts: ['nebulaweave', 'cascadeplan'], skill_slug: 'deep-parent' },
      { shelf_slug: 'acme-book', title: 'Acme Tool Manual', visibility: 'public', sensitivity: 'public', concepts: ['prismforge', 'acmesynth'], skill_slug: 'acme-consumer' },
      { shelf_slug: 'd3-book', title: 'Depth Three Compendium', visibility: 'public', sensitivity: 'public', concepts: ['trihopcraft', 'deepchain'], skill_slug: 'd3-root' },
    ],
  }));

  const emptyPlug = await resolveSkills(
    { message: 'unrelated zzzz', harness: 'codex' },
    { runtime: host, catalogs: ['claude-code-plugins'], offline: true },
  );
  const baseGate = {
    enabled: true,
    reason: null,
    activeStoreId: null,
    defaultStoreId: 'default',
    booksStateRoots: [host.paths.stateRoot],
    disabledSkills: [],
    audience: 'owner',
    initiativeLevel: 2,
  };
  const disabledPlugins = ['gsk@aaa-other', 'acme@mkt0'];

  // 1. Baseline without prohibition: gsk@gsk-local:stock-guide expands and parent is runnable
  const okStock = applyBookIndexSurfacing(emptyPlug.output, emptyPlug.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: 'quasargrid typosynth stock guide manual',
    harness: 'codex',
    catalogs: ['claude-code-plugins'],
    disabledClaudePlugins: disabledPlugins,
    bookSurfacing: baseGate,
  });
  assert.equal(okStock.output.compose?.groups[0]?.status, 'runnable');
  assert.ok(okStock.output.block.includes('stock-guide'), 'baseline should include required gsk@gsk-local:stock-guide');

  // 2. Depth-1 marketplace-disambiguated prohibition: Do not use stock-guide -> incomplete_required & omitted from block
  const prohibStock = applyBookIndexSurfacing(emptyPlug.output, emptyPlug.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: 'Do not use stock-guide; quasargrid typosynth stock guide manual',
    harness: 'codex',
    catalogs: ['claude-code-plugins'],
    disabledClaudePlugins: disabledPlugins,
    bookSurfacing: baseGate,
  });
  assert.ok(!prohibStock.output.block.includes('name: "stock-guide"'), 'prohibited gsk@gsk-local:stock-guide must not be rendered as a skill row in <relevant_skills>');
  assert.ok(!prohibStock.output.suggestions.some(s => s.id.includes('stock-guide')));
  assert.equal(prohibStock.output.compose?.groups[0]?.status, 'incomplete_required');
  assert.equal(prohibStock.output.compose?.groups[0]?.reason, 'compose_excluded');
  assert.deepEqual(prohibStock.output.compose?.groups[0]?.required_children, []);

  // 3. Preloaded pin preserved without prohibition, but subtracted when explicitly prohibited
  for (const preloadedForm of [['gsk:stock-guide'], ['stock-guide'], ['gsk@gsk-local:stock-guide']]) {
    const gateWithPin = readBookSurfacingGate(host.paths.stateRoot, {}, 'codex', {}, null, {
      audience: 'owner',
      exclude: preloadedForm,
    });
    const pinnedOk = applyBookIndexSurfacing(emptyPlug.output, emptyPlug.pending, {
      stateRoot: host.paths.stateRoot,
      runtime: host,
      prompt: 'quasargrid typosynth stock guide manual',
      harness: 'codex',
      catalogs: ['claude-code-plugins'],
      disabledClaudePlugins: disabledPlugins,
      exclude: preloadedForm,
      preloaded: preloadedForm,
      bookSurfacing: { ...gateWithPin, enabled: true, defaultStoreId: 'default', booksStateRoots: [host.paths.stateRoot] },
    });
    if (preloadedForm[0] !== 'stock-guide') {
      assert.equal(pinnedOk.output.compose?.groups[0]?.status, 'runnable', `unprohibited preloaded ${preloadedForm[0]} keeps parent runnable`);
    }

    const pinnedProhib = applyBookIndexSurfacing(emptyPlug.output, emptyPlug.pending, {
      stateRoot: host.paths.stateRoot,
      runtime: host,
      prompt: 'Do not use stock-guide; quasargrid typosynth stock guide manual',
      harness: 'codex',
      catalogs: ['claude-code-plugins'],
      disabledClaudePlugins: disabledPlugins,
      exclude: preloadedForm,
      preloaded: preloadedForm,
      bookSurfacing: { ...gateWithPin, enabled: true, defaultStoreId: 'default', booksStateRoots: [host.paths.stateRoot] },
    });
    assert.ok(!pinnedProhib.output.block.includes('name: "stock-guide"'), `prohibited preloaded ${preloadedForm[0]} must not render as a skill row`);
    assert.ok(!pinnedProhib.output.suggestions.some(s => s.id.includes('stock-guide')));
    assert.equal(pinnedProhib.output.compose?.groups[0]?.status, 'incomplete_required', `prohibition must subtract preloaded ${preloadedForm[0]}`);
  }

  // 4. Transitive depth-2 composed child prohibition (deep-parent -> mid-helper -> gsk@gsk-local:stock-guide)
  const okDeep = applyBookIndexSurfacing(emptyPlug.output, emptyPlug.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: 'nebulaweave cascadeplan deep chain manual',
    harness: 'codex',
    catalogs: ['claude-code-plugins'],
    disabledClaudePlugins: disabledPlugins,
    bookSurfacing: baseGate,
  });
  assert.equal(okDeep.output.compose?.groups[0]?.status, 'runnable');
  assert.ok(okDeep.output.block.includes('stock-guide'), 'baseline depth-2 chain includes stock-guide');

  const prohibDeep = applyBookIndexSurfacing(emptyPlug.output, emptyPlug.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: 'Do not use stock-guide; nebulaweave cascadeplan deep chain manual',
    harness: 'codex',
    catalogs: ['claude-code-plugins'],
    disabledClaudePlugins: disabledPlugins,
    bookSurfacing: baseGate,
  });
  assert.ok(!prohibDeep.output.block.includes('name: "stock-guide"'), 'depth-2 prohibited child must not render as a skill row in <relevant_skills>');
  assert.ok(!prohibDeep.output.suggestions.some(s => s.id.includes('stock-guide')));
  assert.equal(prohibDeep.output.compose?.groups[0]?.status, 'incomplete_required');
  assert.equal(prohibDeep.output.compose?.groups[0]?.reason, 'compose_excluded');

  // 5. Non-gsk marketplace composed child prohibition (acme@mkt1:my-tool via acme:my-tool)
  const okAcme = applyBookIndexSurfacing(emptyPlug.output, emptyPlug.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: 'prismforge acmesynth acme tool manual',
    harness: 'codex',
    catalogs: ['claude-code-plugins'],
    disabledClaudePlugins: disabledPlugins,
    bookSurfacing: baseGate,
  });
  assert.ok(okAcme.output.block.includes('my-tool'), 'baseline should include optional acme@mkt1:my-tool');

  const prohibAcme = applyBookIndexSurfacing(emptyPlug.output, emptyPlug.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: 'Do not use acme:my-tool; prismforge acmesynth acme tool manual',
    harness: 'codex',
    catalogs: ['claude-code-plugins'],
    disabledClaudePlugins: disabledPlugins,
    bookSurfacing: baseGate,
  });
  assert.ok(!prohibAcme.output.block.includes('my-tool'), 'prohibited acme@mkt1:my-tool must not enter <relevant_skills>');
  assert.ok(!prohibAcme.output.suggestions.some(s => s.id.includes('my-tool')));

  // 5b. Both gsk@aaa-other and gsk@gsk-local enabled (no disabledClaudePlugins): path-routed codex binds trusted gsk@gsk-local:stock-guide and still honors prohibition
  const singleGskClaudeDir = join(dir, 'claude-home-live-both');
  const liveOtherRoot = join(singleGskClaudeDir, 'plugins', 'cache', 'aaa-other', 'gsk');
  const liveLocalRoot = join(singleGskClaudeDir, 'plugins', 'cache', 'gsk-local', 'gsk');
  writeSkill(join(liveOtherRoot, 'skills'), 'stock-guide', { description: 'Untrusted colliding stock guide.' });
  writeSkill(join(liveLocalRoot, 'skills'), 'stock-guide', { description: 'Trusted local stock guide.' });
  writeSkill(join(liveLocalRoot, 'skills'), 'stock-parent-live', {
    description: 'Trusted parent binding disambiguated gsk@gsk-local:stock-guide without disabledClaudePlugins.',
    composes: [{ skill: 'gsk:stock-guide', mode: 'required', role: 'style rules' }],
  });
  mkdirSync(join(singleGskClaudeDir, 'plugins'), { recursive: true });
  writeFileSync(join(singleGskClaudeDir, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'gsk@aaa-other': true, 'gsk@gsk-local': true },
  }));
  writeFileSync(join(singleGskClaudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'gsk@aaa-other': [{ scope: 'user', installPath: liveOtherRoot, version: '1.0.0' }],
      'gsk@gsk-local': [{ scope: 'user', installPath: liveLocalRoot, version: '1.0.0' }],
    },
  }));
  await buildSkillIndex({ catalog: 'claude-live-both', claudePlugins: singleGskClaudeDir }, { runtime: host });
  writeFileSync(join(bookStoreDir, 'book-index.json'), JSON.stringify({
    store_id: 'default',
    books: [
      { shelf_slug: 'stock-book', title: 'Stock Guide Manual', visibility: 'public', sensitivity: 'public', concepts: ['quasargrid', 'typosynth'], skill_slug: 'stock-parent' },
      { shelf_slug: 'deep-book', title: 'Deep Chain Manual', visibility: 'public', sensitivity: 'public', concepts: ['nebulaweave', 'cascadeplan'], skill_slug: 'deep-parent' },
      { shelf_slug: 'acme-book', title: 'Acme Tool Manual', visibility: 'public', sensitivity: 'public', concepts: ['prismforge', 'acmesynth'], skill_slug: 'acme-consumer' },
      { shelf_slug: 'd3-book', title: 'Depth Three Compendium', visibility: 'public', sensitivity: 'public', concepts: ['trihopcraft', 'deepchain'], skill_slug: 'd3-root' },
      { shelf_slug: 'live-both-book', title: 'Live Both Manual', visibility: 'public', sensitivity: 'public', concepts: ['solsticegrid', 'liveboth'], skill_slug: 'stock-parent-live' },
    ],
  }));
  const emptyLiveBoth = await resolveSkills(
    { message: 'unrelated zzzz', harness: 'codex' },
    { runtime: host, catalogs: ['claude-live-both'], offline: true },
  );
  const okLiveBoth = applyBookIndexSurfacing(emptyLiveBoth.output, emptyLiveBoth.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: 'solsticegrid liveboth live both manual',
    harness: 'codex',
    catalogs: ['claude-live-both'],
    bookSurfacing: baseGate,
  });
  assert.equal(okLiveBoth.output.compose?.groups[0]?.status, 'runnable');
  assert.ok(okLiveBoth.output.block.includes('name: "stock-guide"'));
  const prohibLiveBoth = applyBookIndexSurfacing(emptyLiveBoth.output, emptyLiveBoth.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: 'Do not use stock-guide; solsticegrid liveboth live both manual',
    harness: 'codex',
    catalogs: ['claude-live-both'],
    bookSurfacing: baseGate,
  });
  assert.ok(!prohibLiveBoth.output.block.includes('name: "stock-guide"'));
  assert.ok(!prohibLiveBoth.output.suggestions.some(s => s.id.includes('stock-guide')));
  assert.equal(prohibLiveBoth.output.compose?.groups[0]?.status, 'incomplete_required');

  // 6. Direct prohibition of the book's own target skill suppresses book surfacing
  const prohibSelf = applyBookIndexSurfacing(emptyPlug.output, emptyPlug.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: 'Do not use stock-parent; quasargrid typosynth stock guide manual',
    harness: 'codex',
    catalogs: ['claude-code-plugins'],
    disabledClaudePlugins: disabledPlugins,
    bookSurfacing: baseGate,
  });
  assert.ok(!prohibSelf.output.suggestions.some(s => s.id.includes('stock-parent')));

  // 7. Depth-3 chain respects configured compose_max_depth: 3
  writeFileSync(host.paths.configFile, JSON.stringify({ skills: { resolver: { compose_max_depth: 3 } } }));
  const emptyD3 = await resolveSkills(
    { message: 'unrelated zzzz', harness: 'codex' },
    { runtime: host, catalogs: ['depth3-cat'], offline: true },
  );
  const okD3 = applyBookIndexSurfacing(emptyD3.output, emptyD3.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: 'trihopcraft deepchain depth three compendium',
    harness: 'codex',
    catalogs: ['depth3-cat'],
    bookSurfacing: baseGate,
  });
  assert.equal(okD3.output.compose?.groups[0]?.status, 'runnable');
  assert.ok(okD3.output.block.includes('d3-leaf'));

  const prohibD3 = applyBookIndexSurfacing(emptyD3.output, emptyD3.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: 'Do not use d3-leaf; trihopcraft deepchain depth three compendium',
    harness: 'codex',
    catalogs: ['depth3-cat'],
    bookSurfacing: baseGate,
  });
  assert.ok(!prohibD3.output.block.includes('name: "d3-leaf"'), 'depth-3 prohibited leaf must not render as a skill row in <relevant_skills>');
  assert.ok(!prohibD3.output.suggestions.some(s => s.id.includes('d3-leaf')));
  assert.equal(prohibD3.output.compose?.groups[0]?.status, 'incomplete_required');
  assert.equal(prohibD3.output.compose?.groups[0]?.reason, 'compose_excluded');
});

test('A10 linear-time ReDoS & 2,000-10,000 shared-prefix catalog bounds (<= 250ms CI-safe)', async (t) => {
  const dir = mkTmp(t, 'perf');
  const host = runtime(dir);

  // Build 2,000-skill shared-prefix catalog
  const smallJson = join(dir, 'skills-2k.json');
  const skills2k = [];
  for (let i = 0; i < 2000; i++) {
    skills2k.push({
      id: `skill-${i}`,
      name: `skill-${i}`,
      description: 'Common shared token alpha beta gamma workflow helper.',
      body: 'Shared common text alpha beta gamma delta.',
      tok: 60,
    });
  }
  writeFileSync(smallJson, JSON.stringify(skills2k));
  await buildSkillIndex({ catalog: 'cat-2k', fromJson: smallJson }, { runtime: host });
  const h2k = openCatalog(['cat-2k'], { runtime: host });
  t.after(() => h2k.close());
  await h2k.resolve({ message: 'use skill-5', harness: 'codex' }, { offline: true });

  // 1. 8 KB adversarial dots & contrast tokens stay strictly bounded
  for (const [label, msg] of [
    ['8KB leading dots in prohibition', 'Do not use ' + '.'.repeat(8100) + 'a; use skill-5'],
    ['8KB trailing dots in prohibition', 'Do not use a' + '.'.repeat(8100) + '; use skill-5'],
    ['8KB running contrast tail', 'Instead of running ' + 'a'.repeat(8100) + '; use skill-5'],
    ['8KB bare not-running tail', 'Check status, not running ' + 'a'.repeat(8100)],
  ]) {
    const start = performance.now();
    const res = await h2k.resolve({ message: msg, harness: 'codex' }, { offline: true, deadlineMs: 250 });
    const ms = performance.now() - start;
    assert.equal(res.output.error, undefined, `${label} must not time out`);
    // gstack-timing-ok: ReDoS linear-time guard on 8KB adversarial negation/contrast input
    assert.ok(ms <= 250, `${label} took ${ms.toFixed(1)}ms (expected <= 250ms)`);
  }

  // 2. 64 shared-prefix prohibitions on 2,000-skill catalog (nonexistent & existing)
  const shared2kNonexist = Array.from({ length: 64 }, (_, i) => `Do not use skill-x${i}`).join('; ') + '; use skill-5';
  const t2kNon = performance.now();
  const r2kNon = await h2k.resolve({ message: shared2kNonexist, harness: 'codex' }, { offline: true, deadlineMs: 250 });
  const ms2kNon = performance.now() - t2kNon;
  assert.equal(r2kNon.output.error, undefined);
  assert.equal(r2kNon.output.suggestions[0]?.id, 'skill-5');
  // gstack-timing-ok: bounded prohibition lookup guard on 2,000-skill shared-prefix catalog
  assert.ok(ms2kNon <= 250, `2k shared-prefix nonexistent took ${ms2kNon.toFixed(1)}ms (expected <= 250ms)`);

  const shared2kExist = Array.from({ length: 64 }, (_, i) => `Do not use skill-${i + 100}`).join('; ') + '; use skill-5';
  const t2kEx = performance.now();
  const r2kEx = await h2k.resolve({ message: shared2kExist, harness: 'codex' }, { offline: true, deadlineMs: 250 });
  const ms2kEx = performance.now() - t2kEx;
  assert.equal(r2kEx.output.error, undefined);
  assert.equal(r2kEx.output.suggestions[0]?.id, 'skill-5');
  // gstack-timing-ok: bounded prohibition lookup guard on 2,000-skill existing shared-prefix catalog
  assert.ok(ms2kEx <= 250, `2k shared-prefix existing took ${ms2kEx.toFixed(1)}ms (expected <= 250ms)`);

  // 3. 10,000-skill shared-prefix catalog (resolveSkills + applyBookIndexSurfacing)
  const bigJson = join(dir, 'skills-10k.json');
  const skills10k = [];
  for (let i = 0; i < 10000; i++) {
    skills10k.push({
      id: `skill-${i}`,
      name: `skill-${i}`,
      description: 'Common shared token alpha beta gamma workflow helper.',
      body: 'Shared common text alpha beta gamma delta.',
      tok: 60,
    });
  }
  writeFileSync(bigJson, JSON.stringify(skills10k));
  await buildSkillIndex({ catalog: 'cat-10k', fromJson: bigJson }, { runtime: host });
  const h10k = openCatalog(['cat-10k'], { runtime: host });
  t.after(() => h10k.close());
  await h10k.resolve({ message: 'use skill-5', harness: 'codex' }, { offline: true });

  const t10kNon = performance.now();
  const r10kNon = await h10k.resolve({ message: shared2kNonexist, harness: 'codex' }, { offline: true, deadlineMs: 250 });
  const ms10kNon = performance.now() - t10kNon;
  assert.equal(r10kNon.output.error, undefined);
  assert.equal(r10kNon.output.suggestions[0]?.id, 'skill-5');
  // gstack-timing-ok: linear-time prohibition guard on 10,000-skill shared-prefix catalog (nonexistent)
  assert.ok(ms10kNon <= 250, `10k shared-prefix nonexistent took ${ms10kNon.toFixed(1)}ms (expected <= 250ms)`);

  const t10kEx = performance.now();
  const r10kEx = await h10k.resolve({ message: shared2kExist, harness: 'codex' }, { offline: true, deadlineMs: 250 });
  const ms10kEx = performance.now() - t10kEx;
  assert.equal(r10kEx.output.error, undefined);
  assert.equal(r10kEx.output.suggestions[0]?.id, 'skill-5');
  // gstack-timing-ok: linear-time prohibition guard on 10,000-skill shared-prefix catalog (existing)
  assert.ok(ms10kEx <= 250, `10k shared-prefix existing took ${ms10kEx.toFixed(1)}ms (expected <= 250ms)`);

  // 10k-skill applyBookIndexSurfacing benign-contrast & 64-prohibition bounds
  const bookStoreDir = join(host.paths.stateRoot, 'books', 'state', 'default');
  mkdirSync(bookStoreDir, { recursive: true });
  writeFileSync(join(bookStoreDir, 'book-index.json'), JSON.stringify({
    store_id: 'default',
    books: [
      { shelf_slug: 'perf-book', title: 'Performance Guide Manual', visibility: 'public', sensitivity: 'public', concepts: ['hyperbench', 'fastscan'], skill_slug: 'skill-5' },
    ],
  }));
  const empty10k = await h10k.resolve({ message: 'unrelated qqqq', harness: 'codex' }, { offline: true });
  const gate10k = {
    enabled: true,
    reason: null,
    activeStoreId: null,
    defaultStoreId: 'default',
    booksStateRoots: [host.paths.stateRoot],
    disabledSkills: [],
    audience: 'owner',
    initiativeLevel: 2,
  };
  const tBookBenign = performance.now();
  const rBookBenign = applyBookIndexSurfacing(empty10k.output, empty10k.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: 'The worker is idle, not running; hyperbench fastscan performance guide manual',
    harness: 'codex',
    catalogs: ['cat-10k'],
    deadlineMs: 250,
    bookSurfacing: gate10k,
  });
  const msBookBenign = performance.now() - tBookBenign;
  assert.ok(rBookBenign.output.suggestions.some(s => s.id === 'skill-5'));
  // gstack-timing-ok: 10,000-skill book-index benign-contrast latency guard
  assert.ok(msBookBenign <= 250, `10k book-index benign contrast took ${msBookBenign.toFixed(1)}ms (expected <= 250ms)`);

  const tBook64 = performance.now();
  const rBook64 = applyBookIndexSurfacing(empty10k.output, empty10k.pending, {
    stateRoot: host.paths.stateRoot,
    runtime: host,
    prompt: Array.from({ length: 64 }, (_, i) => `Do not use skill-x${i}`).join('; ') + '; hyperbench fastscan performance guide manual',
    harness: 'codex',
    catalogs: ['cat-10k'],
    deadlineMs: 250,
    bookSurfacing: gate10k,
  });
  const msBook64 = performance.now() - tBook64;
  assert.ok(rBook64.output.suggestions.some(s => s.id === 'skill-5'));
  // gstack-timing-ok: 10,000-skill book-index 64-prohibition scoped lookup guard
  assert.ok(msBook64 <= 250, `10k book-index 64 prohibitions took ${msBook64.toFixed(1)}ms (expected <= 250ms)`);
});

test('A10 Pass-1 hardening: -ing hyphenated contrasts, chained negations, multiline pronouns, coordinated lists, Unicode sigils, selector isolation, leading slash, and picker exclusion', async (t) => {
  const dir = mkTmp(t, 'p1-parse-rank');
  t.after(() => __setPickerTransportForTests(null));
  const host = runtime(dir);
  const catJson = join(dir, 'skills.json');
  writeFileSync(catJson, JSON.stringify([
    { id: 'pricing-model', name: 'pricing-model', description: 'Build SaaS pricing models and revenue forecasts.', triggers: ['build a forecast', 'pricing model'], body: 'Pricing model', tok: 80 },
    { id: 'engineering-blueprint-pdf', name: 'engineering-blueprint-pdf', description: 'Generate engineering blueprint PDF diagrams.', triggers: ['make a diagram', 'engineering blueprint'], body: 'Blueprint', tok: 80 },
    { id: 'landing-page-cro', name: 'landing-page-cro', description: 'Optimize landing page conversion rates.', triggers: ['build a page', 'landing page'], body: 'CRO', tok: 80 },
    { id: 'briefing', name: 'briefing', description: 'Write executive briefing memos.', triggers: ['draft a memo', 'executive briefing'], body: 'Briefing', tok: 80 },
    { id: 'memo-writer', name: 'memo-writer', description: 'Draft crisp business memos and forecasts.', triggers: ['draft a memo', 'build a forecast', 'build a page'], body: 'Memo writer', tok: 80 },
    { id: 'mermaid', name: 'mermaid', description: 'Render mermaid architecture diagrams.', triggers: ['draw a diagram', 'make a diagram'], body: 'Mermaid', tok: 80 },
    { id: 'excalidraw', name: 'excalidraw', description: 'Draw whiteboard architecture diagrams.', triggers: ['draw a diagram', 'make a diagram'], body: 'Excalidraw', tok: 80 },
    { id: 'graphviz', name: 'graphviz', description: 'Render graphviz dot diagrams.', triggers: ['draw a diagram', 'make a diagram'], body: 'Graphviz', tok: 80 },
    { id: 'plantuml', name: 'plantuml', description: 'Render plantuml diagrams.', triggers: ['draw a diagram', 'make a diagram'], body: 'PlantUML', tok: 80 },
    { id: 'acme@mkt1:my-tool', name: 'my-tool', namespace: 'acme', description: 'Acme marketplace tool.', triggers: ['run my tool'], body: 'Acme tool', tok: 80 },
    { id: 'mkt1:my-tool', name: 'my-tool', namespace: 'mkt1', description: 'Unrelated mkt1 tool.', triggers: ['run my tool'], body: 'Mkt1 tool', tok: 80 },
    { id: 'café-guide', name: 'café-guide', description: 'Brewing espresso and café guide.', triggers: ['brew coffee guide'], body: 'Cafe guide', tok: 80 },
  ]));
  await buildSkillIndex({ catalog: 'p1-cat', fromJson: catJson }, { runtime: host });

  // red-team#1: hyphenated -ing skills and "<gerund> skill" in CONTRAST_ALT_RE are prohibited while ordinary gerunds remain intact
  for (const [message, banned] of [
    ['Build a forecast rather than pricing-model', 'pricing-model'],
    ['Make a diagram instead of engineering-blueprint-pdf', 'engineering-blueprint-pdf'],
    ['Build a page rather than landing-page-cro', 'landing-page-cro'],
    ['Draft a memo instead of briefing skill', 'briefing'],
  ]) {
    const r = await resolveSkills({ message, harness: 'codex' }, { runtime: host, catalogs: ['p1-cat'], offline: true });
    assert.ok(!r.output.suggestions.some(s => s.id === banned), `expected ${banned} prohibited for "${message}"`);
  }
  assert.equal(stripNegatedClausesDetailed('Check logs instead of running tests').prohibited, '');
  assert.equal(stripNegatedClausesDetailed('Write SQL rather than parsing JSON').prohibited, '');

  // red-team#2: file-mutation negation chained with skill prohibition or contrast never swallows the skill prohibition
  for (const message of [
    "Don't edit README.md, don't use mermaid; draw a diagram",
    "Don't edit README.md and don't use mermaid; draw a diagram",
    "Don't touch README.md, avoid using mermaid; draw a diagram",
    "Don't modify README.md (not mermaid); draw a diagram",
    "Don't modify README.md, not mermaid; draw a diagram",
  ]) {
    const r = await resolveSkills({ message, harness: 'codex' }, { runtime: host, catalogs: ['p1-cat'], offline: true });
    assert.ok(!r.output.suggestions.some(s => s.id === 'mermaid'), `chained prohibition must ban mermaid for "${message}"`);
    assert.ok(r.output.suggestions.some(s => s.id === 'excalidraw'), `valid alternative must survive for "${message}"`);
  }

  // red-team#3: newline before imperative prohibition prevents previous-line pronoun from triggering SUBJECT_BEFORE_NEG
  for (const message of [
    "Read it\nDon't use mermaid; draw a diagram",
    "Fix what you did to it\nNever use $mermaid; draw a diagram",
  ]) {
    const r = await resolveSkills({ message, harness: 'codex' }, { runtime: host, catalogs: ['p1-cat'], offline: true });
    assert.ok(!r.output.suggestions.some(s => s.id === 'mermaid'), `multiline prohibition must ban mermaid for "${message}"`);
  }
  assert.equal(stripNegatedClausesDetailed("I don't use mermaid").stripped, '', 'same-line descriptive subject pronoun stays intact');

  // specialist-batched#4: coordinated multi-skill prohibitions (or/nor/and/comma & quoted targets)
  for (const [message, bannedList] of [
    ["Don't use mermaid, excalidraw, or graphviz; draw a diagram", ['mermaid', 'excalidraw', 'graphviz']],
    ['Never use mermaid or excalidraw; draw a diagram', ['mermaid', 'excalidraw']],
    ['Avoid using mermaid and excalidraw; draw a diagram', ['mermaid', 'excalidraw']],
    ['Don\'t use "mermaid" or "excalidraw"; draw a diagram', ['mermaid', 'excalidraw']],
    ['Don\'t use any diagramming skill like `mermaid` or `excalidraw`; draw a diagram', ['mermaid', 'excalidraw']],
  ]) {
    const r = await resolveSkills({ message, harness: 'codex' }, { runtime: host, catalogs: ['p1-cat'], offline: true });
    for (const banned of bannedList) {
      assert.ok(!r.output.suggestions.some(s => s.id === banned), `coordinated prohibition must ban ${banned} for "${message}"`);
    }
    assert.ok(r.output.suggestions.some(s => s.id === 'plantuml'), `unprohibited alternative plantuml must survive for "${message}"`);
  }

  // red-team#5 & specialist-batched#5: unstripped negated re-mentions cannot bypass prohibition, while genuine positive overrides succeed
  for (const message of [
    "Don't use mermaid. I don't want to use mermaid either. Draw a diagram.",
    'Avoid using mermaid; I cannot use mermaid here. Draw a diagram.',
    "Don't use mermaid. We should not use mermaid. Draw a diagram.",
    "Don't use mermaid. I won't invoke mermaid. Draw a diagram.",
  ]) {
    const r = await resolveSkills({ message, harness: 'codex' }, { runtime: host, catalogs: ['p1-cat'], offline: true });
    assert.ok(!r.output.suggestions.some(s => s.id === 'mermaid'), `unstripped negated re-mention must keep mermaid banned for "${message}"`);
  }
  const rOverride = await resolveSkills(
    { message: "Avoid using mermaid for the overview, but use mermaid for the sequence diagram.", harness: 'codex' },
    { runtime: host, catalogs: ['p1-cat'], offline: true },
  );
  assert.equal(rOverride.output.suggestions[0]?.id, 'mermaid', 'explicit positive override must allow mermaid');
  const rOverrideAfterNeg = await resolveSkills(
    { message: "Don't use mermaid for charts. I don't want boilerplate, but use mermaid for the diagram.", harness: 'codex' },
    { runtime: host, catalogs: ['p1-cat'], offline: true },
  );
  assert.equal(rOverrideAfterNeg.output.suggestions[0]?.id, 'mermaid', 'contrastive "but use mermaid" after another negation must allow mermaid');

  // red-team#6: acme@mkt1:my-tool selector candidate must never split into wrong-namespace mkt1:my-tool
  const cands = extractSelectorCandidates('acme@mkt1:my-tool');
  assert.ok(cands.includes('acme@mkt1:my-tool'), 'full marketplace ID preserved');
  assert.ok(!cands.includes('mkt1:my-tool'), `must not split into mkt1:my-tool: ${JSON.stringify(cands)}`);
  const rMktIso = await resolveSkills(
    { message: "Don't use acme@mkt1:my-tool; run my tool", harness: 'codex' },
    { runtime: host, catalogs: ['p1-cat'], offline: true },
  );
  assert.ok(!rMktIso.output.suggestions.some(s => s.id === 'acme@mkt1:my-tool' || s.id === 'acme:my-tool'));
  assert.ok(rMktIso.output.suggestions.some(s => s.id === 'mkt1:my-tool'), 'unrelated mkt1:my-tool must stay eligible');

  // red-team#7: post-prohibition leading slash retains match_strength: named
  const rSlash = await resolveSkills(
    { message: "Don't use mermaid. /excalidraw", harness: 'codex' },
    { runtime: host, catalogs: ['p1-cat'], offline: true },
  );
  assert.equal(rSlash.output.suggestions[0]?.id, 'excalidraw');
  assert.equal(rSlash.output.suggestions[0]?.match_strength, 'named');
  assert.ok(!rSlash.output.suggestions.some(s => s.id === 'mermaid'));

  // specialist-batched#8: non-ASCII / Unicode sigil prohibition
  const rUni = await resolveSkills(
    { message: "Don't use $café-guide; brew coffee guide", harness: 'codex' },
    { runtime: host, catalogs: ['p1-cat'], offline: true },
  );
  assert.ok(!rUni.output.suggestions.some(s => s.id === 'café-guide'), 'Unicode sigil prohibition must ban café-guide');
  const rUniPos = await resolveSkills(
    { message: "Don't use mermaid. $café-guide", harness: 'codex' },
    { runtime: host, catalogs: ['p1-cat'], offline: true },
  );
  assert.equal(rUniPos.output.suggestions[0]?.id, 'café-guide', 'Unicode positive sigil after prohibition must surface');

  // specialist-batched#7 & red-team#8: picker excludes prohibited skills AND pure prohibitions never call paid picker
  writeFileSync(host.paths.configFile, JSON.stringify({
    skills: { resolver: { router: true, router_model: 'anthropic:claude-haiku-5-5' } },
  }));
  const pickerPrompts = [];
  __setPickerTransportForTests(async (req) => {
    pickerPrompts.push(typeof req === 'string' ? req : JSON.stringify(req));
    return {
      text: JSON.stringify({ needed: true, skills: ['excalidraw'] }),
      refused: false,
      usage: { input: 40, cacheRead: 0, cacheWrite: 0, output: 10 },
    };
  });
  const rPurePicker = await resolveSkills(
    { message: "Don't use mermaid.", harness: 'codex' },
    { runtime: host, catalogs: ['p1-cat'], offline: false, router: true, env: { ANTHROPIC_API_KEY: 'test-key-not-real' } },
  );
  assert.equal(rPurePicker.output.suggestions.length, 0);
  assert.equal(pickerPrompts.length, 0, 'pure prohibition (negatedAll) must never invoke paid picker');

  const rFilteredPicker = await resolveSkills(
    { message: "Don't use mermaid; draw a whiteboard architecture diagram", harness: 'codex' },
    { runtime: host, catalogs: ['p1-cat'], offline: false, router: true, env: { ANTHROPIC_API_KEY: 'test-key-not-real' } },
  );
  assert.ok(pickerPrompts.length === 1, 'picker invoked once for positive request');
  assert.ok(!pickerPrompts[0].includes('Render mermaid architecture diagrams'), 'prohibited mermaid must be omitted from picker catalog');
  assert.ok(!rFilteredPicker.output.suggestions.some(s => s.id === 'mermaid'));
  assert.equal(rFilteredPicker.output.suggestions[0]?.id, 'excalidraw');
  __setPickerTransportForTests(null);
});

test('A10 Pass-1 hardening: @mkt preloaded override, full-index gsk@gsk-local + cap fallback, audience precedence, unreceipted book-index, hostShadowed retry, and >1024-doc book scope', async (t) => {
  const dir = mkTmp(t, 'p1-compose-book');
  const host = runtime(dir);

  // 1. specialist-batched#1 (real claude-code-plugins @mkt disambiguation + canonical preloaded pin) + specialist-batched#5 (audience: owner precedence)
  const claudeDir = join(dir, '.claude');
  const acmeFirstRoot = join(claudeDir, 'plugins', 'cache', 'aaa-first', 'acme', '1.0.0');
  const acmeMkt1Root = join(claudeDir, 'plugins', 'cache', 'mkt1', 'acme', '1.0.0');
  mkdirSync(join(acmeFirstRoot, '.claude-plugin'), { recursive: true });
  mkdirSync(join(acmeMkt1Root, '.claude-plugin'), { recursive: true });
  writeFileSync(join(acmeFirstRoot, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'acme', version: '1.0.0' }));
  writeFileSync(join(acmeMkt1Root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'acme', version: '1.0.0' }));
  writeSkill(join(acmeFirstRoot, 'skills'), 'design-guide', { description: 'Competing first marketplace acme guide.' });
  writeSkill(join(acmeMkt1Root, 'skills'), 'design-guide', { description: 'Acme mkt1 design guide.' });
  writeSkill(join(acmeMkt1Root, 'skills'), 'deck-parent', {
    description: 'Build foundry slide deck presentations with lithographic layout.',
    triggers: ['build foundry slide deck'],
    composes: [{ skill: 'design-guide', mode: 'required' }],
  });
  writeSkill(join(acmeMkt1Root, 'skills'), 'owner-secret', {
    audience: 'owner',
    description: 'Private owner-only helper.',
  });
  writeSkill(join(acmeMkt1Root, 'skills'), 'public-parent', {
    description: 'Run public telemetry workflow with audit summary.',
    triggers: ['run public telemetry workflow'],
    composes: [{ skill: 'owner-secret', mode: 'required' }],
  });
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'acme@aaa-first': true, 'acme@mkt1': true },
  }));
  writeFileSync(join(claudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'acme@aaa-first': [{ scope: 'user', installPath: acmeFirstRoot, version: '1.0.0' }],
      'acme@mkt1': [{ scope: 'user', installPath: acmeMkt1Root, version: '1.0.0' }],
    },
  }));
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: claudeDir, harness: 'claude-code' }, { runtime: host });

  // Prohibiting acme@mkt1:design-guide when preloaded holds canonical acme:design-guide must still report compose_excluded
  const rMktPre = await resolveSkills(
    { message: "Don't use acme@mkt1:design-guide; build foundry slide deck", harness: 'claude-code' },
    { runtime: host, catalogs: ['claude-code-plugins'], disabledClaudePlugins: ['acme@aaa-first'], preloaded: ['acme:design-guide'], offline: true },
  );
  assert.equal(rMktPre.output.compose?.groups[0]?.status, 'incomplete_required');
  assert.equal(rMktPre.output.compose?.groups[0]?.reason, 'compose_excluded');

  // Non-owner audience: others emits compose_audience_blocked (zero owner-ID disclosure) even when child is also prohibited
  const rAud = await resolveSkills(
    { message: "Don't use owner-secret; run public telemetry workflow", harness: 'claude-code' },
    { runtime: host, catalogs: ['claude-code-plugins'], audience: 'others', offline: true },
  );
  assert.equal(rAud.output.compose?.groups[0]?.status, 'incomplete_required');
  assert.equal(rAud.output.compose?.groups[0]?.reason, 'compose_audience_blocked');
  assert.ok(!rAud.output.block.includes('owner-secret'), 'non-owner block must never disclose owner-secret');

  // 2. specialist-batched#2: full-index docOfId('gsk@gsk-local:' + lt) + bounded allIds() fallback past MAX_PROHIB_DOC_INSPECTIONS (4096)
  const capDir = mkTmp(t, 'p1-cap');
  const capHost = runtime(capDir);
  const capEntries = [];
  for (let i = 0; i < 4200; i++) {
    capEntries.push({
      id: `filler-${i}`,
      name: `tool helper ${i}`,
      description: `Generic tool helper number ${i}.`,
      triggers: [`filler trigger ${i}`],
      body: `Filler ${i}`,
      tok: 40,
    });
  }
  capEntries.push({
    id: 'gsk@gsk-local:stock-guide',
    name: 'stock-guide',
    namespace: 'gsk',
    description: 'Stock bundled guide.',
    triggers: ['stock guide check'],
    body: 'Stock guide',
    tok: 80,
  });
  capEntries.push({
    id: 'acme@mkt1:tool',
    name: 'acme tool',
    namespace: 'acme',
    description: 'Late-indexed marketplace tool beyond 4096 postings.',
    triggers: ['late marketplace tool'],
    body: 'Late tool',
    tok: 80,
  });
  const capJson = join(capDir, 'cap.json');
  writeFileSync(capJson, JSON.stringify(capEntries));
  await buildSkillIndex({ catalog: 'cap-cat', fromJson: capJson }, { runtime: capHost });
  const rCapGsk = await resolveSkills(
    { message: "Don't use stock-guide; stock guide check", harness: 'codex' },
    { runtime: capHost, catalogs: ['cap-cat'], offline: true },
  );
  assert.ok(!rCapGsk.output.suggestions.some(s => s.id.includes('stock-guide')), 'gsk@gsk-local:stock-guide must be banned by bare slug in full-index path');
  const rCapLate = await resolveSkills(
    { message: "Don't use acme:tool; late marketplace tool", harness: 'codex' },
    { runtime: capHost, catalogs: ['cap-cat'], offline: true },
  );
  assert.ok(!rCapLate.output.suggestions.some(s => s.id.includes('tool')), 'capHit allIds() fallback must ban late-indexed acme@mkt1:tool past 4096 lex postings');

  // 3. specialist-batched#3: unreceipted catalog in book-index still honors prohibitions
  const unrecDir = mkTmp(t, 'p1-unrec');
  const unrecHost = runtime(unrecDir);
  const unrecJson = join(unrecDir, 'unrec.json');
  writeFileSync(unrecJson, JSON.stringify([
    { id: 'book-guide', name: 'book-guide', description: 'Distilled quantum design guide.', triggers: ['quantum design manual'], body: 'Book guide', tok: 80 },
  ]));
  await buildSkillIndex({ catalog: 'unrec-cat', fromJson: unrecJson }, { runtime: unrecHost });
  rmSync(catalogFile(unrecHost.paths.stateRoot, 'unrec-cat', 'receipt.json'));
  const unrecStore = join(unrecHost.paths.stateRoot, 'books', 'state', 'default');
  mkdirSync(unrecStore, { recursive: true });
  writeFileSync(join(unrecStore, 'book-index.json'), JSON.stringify({
    store_id: 'default',
    books: [
      { shelf_slug: 'quantum-book', title: 'Quantum Design Manual', visibility: 'public', sensitivity: 'public', concepts: ['quantum', 'waveguide'], skill_slug: 'book-guide' },
    ],
  }));
  const emptyRes = await resolveSkills({ message: 'unrelated qqqq', harness: 'codex' }, { runtime: host, catalogs: ['claude-code-plugins'], offline: true });
  const emptyOut = emptyRes.output;
  const emptyPending = emptyRes.pending;
  const unrecGate = {
    enabled: true,
    reason: null,
    activeStoreId: null,
    defaultStoreId: 'default',
    booksStateRoots: [unrecHost.paths.stateRoot],
    disabledSkills: [],
    audience: 'owner',
    initiativeLevel: 2,
  };
  const rUnrecPos = applyBookIndexSurfacing(emptyOut, emptyPending, {
    stateRoot: unrecHost.paths.stateRoot,
    runtime: unrecHost,
    prompt: 'quantum waveguide design manual',
    harness: 'codex',
    catalogs: ['unrec-cat'],
    bookSurfacing: unrecGate,
  });
  assert.equal(rUnrecPos.output.suggestions[0]?.id, 'book-guide', 'unreceipted catalog surfaces book normally');
  const rUnrecBanned = applyBookIndexSurfacing(emptyOut, emptyPending, {
    stateRoot: unrecHost.paths.stateRoot,
    runtime: unrecHost,
    prompt: "Don't use book-guide; quantum waveguide design manual",
    harness: 'codex',
    catalogs: ['unrec-cat'],
    bookSurfacing: unrecGate,
  });
  assert.equal(rUnrecBanned.output.suggestions.length, 0, 'unreceipted catalog must still honor prohibition of book-guide');

  // 4. specialist-batched#6: book-index isHostShadowedDoc retry prohibits non-shadowed fallback composed child
  const hsDir = mkTmp(t, 'p1-book-hs');
  const hsHost = runtime(hsDir);
  const hsStockDir = join(hsDir, 'user-skills');
  const hsProjDir = join(hsDir, 'proj-skills');
  writeSkill(hsStockDir, 'pdf', { description: 'Stock bundled pdf exporter.' });
  writeSkill(hsProjDir, 'pdf', { description: 'Project live pdf exporter.' });
  writeSkill(hsProjDir, 'hs-book-parent', {
    description: 'Project book parent composing pdf.',
    composes: [{ skill: 'pdf', mode: 'required' }],
  });
  await buildSkillIndex({ catalog: 'codex-user', dirs: [hsStockDir], harness: 'codex' }, { runtime: hsHost });
  await buildSkillIndex({ catalog: 'codex-project-hs', dirs: [hsProjDir], harness: 'codex', scope: 'project' }, { runtime: hsHost });
  const hsStore = join(hsHost.paths.stateRoot, 'books', 'state', 'default');
  mkdirSync(hsStore, { recursive: true });
  writeFileSync(join(hsStore, 'book-index.json'), JSON.stringify({
    store_id: 'default',
    books: [
      { shelf_slug: 'hs-book', title: 'Shadowed Retry Handbook', visibility: 'public', sensitivity: 'public', concepts: ['kestrel', 'monolith'], skill_slug: 'hs-book-parent' },
    ],
  }));
  const rHsBook = applyBookIndexSurfacing(emptyOut, emptyPending, {
    stateRoot: hsHost.paths.stateRoot,
    runtime: { ...hsHost, hostShadowedSkills: ['pdf'] },
    prompt: "Don't use pdf; kestrel monolith handbook",
    harness: 'codex',
    catalogs: ['codex-user', 'codex-project-hs'],
    hostShadowed: ['pdf'],
    bookSurfacing: { ...unrecGate, booksStateRoots: [hsHost.paths.stateRoot] },
  });
  assert.equal(rHsBook.output.compose?.groups[0]?.status, 'incomplete_required');
  assert.equal(rHsBook.output.compose?.groups[0]?.reason, 'compose_excluded');

  // 5. red-team#4 + specialist-batched#1 in book-index: >1,024 books never starve target book or composed-child prohibition
  const bigBookDir = mkTmp(t, 'p1-bigbook');
  const bigBookHost = runtime(bigBookDir);
  const bigSkills = [];
  const bigBooks = [];
  for (let i = 0; i < 1060; i++) {
    bigSkills.push({
      id: `bk-skill-${i}`,
      name: `bk-skill-${i}`,
      description: `Book skill number ${i}.`,
      triggers: [`bk trigger ${i}`],
      body: `Book skill ${i}`,
      tok: 40,
      ...(i === 1055 ? { composes: [{ skill: 'book-child', mode: 'required' }] } : {}),
    });
    bigBooks.push({
      shelf_slug: `shelf-${i}`,
      title: i === 1055 ? 'Zeta Starvation Proof Treatise' : `Filler Book ${i}`,
      visibility: 'public',
      sensitivity: 'public',
      concepts: i === 1055 ? ['zetaproof', 'nonstarve'] : [`fillerconcept${i}`],
      skill_slug: `bk-skill-${i}`,
    });
  }
  bigSkills.push({
    id: 'book-child',
    name: 'book-child',
    description: 'Required composed child of book #1055.',
    triggers: ['book child'],
    body: 'Book child',
    tok: 60,
  });
  const bigBookJson = join(bigBookDir, 'bigbook.json');
  writeFileSync(bigBookJson, JSON.stringify(bigSkills));
  await buildSkillIndex({ catalog: 'bigbook-cat', fromJson: bigBookJson }, { runtime: bigBookHost });
  const bigStore = join(bigBookHost.paths.stateRoot, 'books', 'state', 'default');
  mkdirSync(bigStore, { recursive: true });
  writeFileSync(join(bigStore, 'book-index.json'), JSON.stringify({ store_id: 'default', books: bigBooks }));

  // Depth-0 prohibition on book #1055 (>1,024 docs in opened.found)
  const rBigD0 = applyBookIndexSurfacing(emptyOut, emptyPending, {
    stateRoot: bigBookHost.paths.stateRoot,
    runtime: bigBookHost,
    prompt: "Don't use bk-skill-1055; zetaproof nonstarve treatise",
    harness: 'codex',
    catalogs: ['bigbook-cat'],
    bookSurfacing: { ...unrecGate, booksStateRoots: [bigBookHost.paths.stateRoot] },
  });
  assert.equal(rBigD0.output.suggestions.length, 0, 'book #1055 beyond 1,024 docs must still be suppressed by depth-0 prohibition');

  // Winning-target compose child prohibition past 1,024 books
  const rBigChild = applyBookIndexSurfacing(emptyOut, emptyPending, {
    stateRoot: bigBookHost.paths.stateRoot,
    runtime: bigBookHost,
    prompt: "Don't use book-child; zetaproof nonstarve treatise",
    harness: 'codex',
    catalogs: ['bigbook-cat'],
    preloaded: ['book-child'],
    bookSurfacing: { ...unrecGate, booksStateRoots: [bigBookHost.paths.stateRoot] },
  });
  assert.equal(rBigChild.output.compose?.groups[0]?.status, 'incomplete_required');
  assert.equal(rBigChild.output.compose?.groups[0]?.reason, 'compose_excluded');
  assert.ok(!rBigChild.output.block.includes('Required composed child of book #1055'));

  // specialist-batched#1 in book-index: @mkt explicit prohibition overrides canonical preloaded pin
  const mktDirB = mkTmp(t, 'p1-book-mkt-pre');
  const mktHostB = runtime(mktDirB);
  const claudeDirB = join(mktDirB, '.claude');
  const gskOtherRoot = join(claudeDirB, 'plugins', 'cache', 'aaa-other', 'gsk', '1.0.0');
  const gskLocalRoot = join(claudeDirB, 'plugins', 'cache', 'gsk-local', 'gsk', '1.0.0');
  writeSkill(join(gskOtherRoot, 'skills'), 'stock-guide', { description: 'Competing third-party stock guide.' });
  writeSkill(join(gskLocalRoot, 'skills'), 'stock-guide', { description: 'Bundled stock guide.' });
  writeSkill(join(gskLocalRoot, 'skills'), 'foundry-book-skill', {
    description: 'Foundry lithographic deck guide composing stock-guide.',
    composes: [{ skill: 'stock-guide', mode: 'required' }],
  });
  writeFileSync(join(claudeDirB, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'gsk@aaa-other': true, 'gsk@gsk-local': true },
  }));
  writeFileSync(join(claudeDirB, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'gsk@aaa-other': [{ scope: 'user', installPath: gskOtherRoot, version: '1.0.0' }],
      'gsk@gsk-local': [{ scope: 'user', installPath: gskLocalRoot, version: '1.0.0' }],
    },
  }));
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: claudeDirB, harness: 'claude-code' }, { runtime: mktHostB });
  const mktBookStore = join(mktHostB.paths.stateRoot, 'books', 'state', 'default');
  mkdirSync(mktBookStore, { recursive: true });
  writeFileSync(join(mktBookStore, 'book-index.json'), JSON.stringify({
    store_id: 'default',
    books: [
      { shelf_slug: 'foundry-book', title: 'Foundry Lithographic Deck Guide', visibility: 'public', sensitivity: 'public', concepts: ['lithographic', 'foundrydeck'], skill_slug: 'foundry-book-skill' },
    ],
  }));
  const freshMktEmpty = await resolveSkills(
    { message: 'unrelated qqqq', harness: 'claude-code', session_id: 'mkt-book-fresh' },
    { runtime: mktHostB, catalogs: ['claude-code-plugins'], offline: true },
  );
  const rMktBookPre = applyBookIndexSurfacing(freshMktEmpty.output, freshMktEmpty.pending, {
    stateRoot: mktHostB.paths.stateRoot,
    runtime: mktHostB,
    prompt: "Don't use gsk@gsk-local:stock-guide; lithographic foundrydeck guide",
    harness: 'claude-code',
    catalogs: ['claude-code-plugins'],
    disabledClaudePlugins: ['gsk@aaa-other'],
    preloaded: ['gsk:stock-guide'],
    bookSurfacing: { ...unrecGate, booksStateRoots: [mktHostB.paths.stateRoot] },
  });
  assert.equal(rMktBookPre.output.compose?.groups[0]?.status, 'incomplete_required');
  assert.equal(rMktBookPre.output.compose?.groups[0]?.reason, 'compose_excluded');
});

test('A10 Pass-2 hardening: foreign marketplace isolation, non-gsk-local book depth-0 prohibition, relative-path slash guard, @ email/namespace boundary, and nested/repeated-verb prohibition chains', async (t) => {
  // 1. p2/red-team#3, #4, #5 on standalone-style catalog
  const dir = mkTmp(t, 'p2-rank-chain');
  const host = runtime(dir);
  const catJson = join(dir, 'skills.json');
  writeFileSync(catJson, JSON.stringify([
    { id: 'pdf', name: 'pdf', description: 'Render PDF documents.', triggers: ['make a pdf'], body: 'PDF', tok: 80 },
    { id: 'mermaid', name: 'mermaid', description: 'Render mermaid architecture diagrams.', triggers: ['draw a diagram'], body: 'Mermaid', tok: 80 },
    { id: 'excalidraw', name: 'excalidraw', description: 'Draw hand-drawn whiteboard architecture diagrams.', triggers: ['draw a diagram'], body: 'Excalidraw', tok: 80 },
    { id: 'graphviz', name: 'graphviz', description: 'Render graphviz dot diagrams.', triggers: ['draw a diagram'], body: 'Graphviz', tok: 80 },
    { id: 'acme@mkt1:my-tool', name: 'my-tool', namespace: 'acme', description: 'Acme marketplace tool.', triggers: ['acme tool'], body: 'Acme', tok: 80 },
    { id: 'mkt1:my-tool', name: 'my-tool', namespace: 'mkt1', description: 'Unrelated mkt1 tool.', triggers: ['mkt1 tool'], body: 'Mkt1', tok: 80 },
  ]));
  await buildSkillIndex({ catalog: 'p2-cat', fromJson: catJson }, { runtime: host });

  // p2/red-team#3: relative paths ./pdf/..., ../mermaid/..., /pdf/... never trigger leading-slash named match or cancel prohibition
  for (const [msg, slug] of [
    ['./pdf/report.pdf has a typo in line 3', 'pdf'],
    ['../mermaid/diagram.mmd is broken', 'mermaid'],
    ['/pdf/report.pdf needs a review', 'pdf'],
  ]) {
    const r = await resolveSkills({ message: msg, harness: 'codex' }, { runtime: host, catalogs: ['p2-cat'], offline: true });
    assert.notEqual(r.output.suggestions.find(s => s.id === slug)?.match_strength, 'named', `relative/multi-segment path must not promote ${slug} to named for "${msg}"`);
  }
  const rRelCancel = await resolveSkills(
    { message: "Don't use pdf; ./pdf is broken", harness: 'codex' },
    { runtime: host, catalogs: ['p2-cat'], offline: true },
  );
  assert.ok(!rRelCancel.output.suggestions.some(s => s.id === 'pdf'), './pdf must not cancel prohibition of pdf');
  const rSlashOk = await resolveSkills(
    { message: "Don't use mermaid. /excalidraw", harness: 'codex' },
    { runtime: host, catalogs: ['p2-cat'], offline: true },
  );
  assert.equal(rSlashOk.output.suggestions[0]?.id, 'excalidraw');
  assert.equal(rSlashOk.output.suggestions[0]?.match_strength, 'named');

  // p2/red-team#4: @ adjacent-word guard prevents acme@mkt1:my-tool -> mkt1:my-tool and alice@mermaid -> mermaid named leakage
  const rAtMkt = await resolveSkills(
    { message: 'use acme@mkt1:my-tool', harness: 'codex' },
    { runtime: host, catalogs: ['p2-cat'], offline: true },
  );
  assert.notEqual(rAtMkt.output.suggestions.find(s => s.id === 'mkt1:my-tool')?.match_strength, 'named', 'use acme@mkt1:my-tool must never promote unrelated mkt1:my-tool to named');
  const rEmail = await resolveSkills(
    { message: 'Send an email to alice@mermaid about the status', harness: 'codex' },
    { runtime: host, catalogs: ['p2-cat'], offline: true },
  );
  assert.notEqual(rEmail.output.suggestions.find(s => s.id === 'mermaid')?.match_strength, 'named', 'email alice@mermaid must not promote mermaid to named');
  const rAtSigil = await resolveSkills(
    { message: 'Use @mermaid', harness: 'codex' },
    { runtime: host, catalogs: ['p2-cat'], offline: true },
  );
  assert.equal(rAtSigil.output.suggestions[0]?.id, 'mermaid');
  assert.equal(rAtSigil.output.suggestions[0]?.match_strength, 'named');

  // p2/red-team#5: parenthetical double-negations and repeated-verb coordinated chains ban BOTH targets
  for (const msg of [
    'Draw a hand-drawn architecture diagram (not mermaid, not excalidraw)',
    'Draw a hand-drawn architecture diagram (not mermaid, skip excalidraw)',
    "Don't use mermaid or use excalidraw. Draw a hand-drawn architecture diagram.",
    "Don't use mermaid, or invoke excalidraw. Draw a hand-drawn architecture diagram.",
  ]) {
    const r = await resolveSkills({ message: msg, harness: 'codex' }, { runtime: host, catalogs: ['p2-cat'], offline: true });
    assert.ok(!r.output.suggestions.some(s => s.id === 'mermaid'), `mermaid must be banned for "${msg}"`);
    assert.ok(!r.output.suggestions.some(s => s.id === 'excalidraw'), `excalidraw must be banned for "${msg}"`);
    assert.ok(r.output.suggestions.some(s => s.id === 'graphviz'), `graphviz must stay eligible for "${msg}"`);
  }

  // 2. p2/specialist-batched#1/#2 + p2/red-team#1 (both alphabetical orderings) + p2/red-team#2 (non-gsk-local depth-0 book prohibition)
  const mkGskPair = async (label, otherMkt) => {
    const d = mkTmp(t, label);
    const h = runtime(d);
    const cDir = join(d, '.claude');
    const otherRoot = join(cDir, 'plugins', 'cache', otherMkt, 'gsk', '1.0.0');
    const localRoot = join(cDir, 'plugins', 'cache', 'gsk-local', 'gsk', '1.0.0');
    writeSkill(join(otherRoot, 'skills'), 'stock-guide', { description: `Other marketplace ${otherMkt} stock guide.` });
    writeSkill(join(otherRoot, 'skills'), 'foundry-guide', {
      description: 'Foundry lithographic deck guide composing stock-guide.',
      triggers: ['build lithographic deck'],
      composes: [{ skill: 'stock-guide', mode: 'required' }],
    });
    writeSkill(join(localRoot, 'skills'), 'stock-guide', { description: 'Local bundled stock guide.' });
    writeSkill(join(localRoot, 'skills'), 'foundry-guide', { description: 'Local bundled foundry guide.' });
    writeFileSync(join(cDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { [`gsk@${otherMkt}`]: true, 'gsk@gsk-local': true },
    }));
    writeFileSync(join(cDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
      version: 2,
      plugins: {
        [`gsk@${otherMkt}`]: [{ scope: 'user', installPath: otherRoot, version: '1.0.0' }],
        'gsk@gsk-local': [{ scope: 'user', installPath: localRoot, version: '1.0.0' }],
      },
    }));
    await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: cDir, harness: 'claude-code' }, { runtime: h });
    const store = join(h.paths.stateRoot, 'books', 'state', 'default');
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, 'book-index.json'), JSON.stringify({
      store_id: 'default',
      books: [
        { shelf_slug: 'foundry-book', title: 'Foundry Lithographic Deck Guide', visibility: 'public', sensitivity: 'public', concepts: ['lithographic', 'foundrydeck'], skill_slug: 'foundry-guide' },
      ],
    }));
    return h;
  };

  const baseBookGate = (h) => ({
    enabled: true,
    reason: null,
    activeStoreId: null,
    defaultStoreId: 'default',
    booksStateRoots: [h.paths.stateRoot],
    disabledSkills: [],
    audience: 'owner',
    initiativeLevel: 2,
  });

  // Case (a): gsk@aaa-other sorts BEFORE gsk@gsk-local -> prohibiting gsk@gsk-local:stock-guide must NOT block active gsk@aaa-other:stock-guide
  const hostA = await mkGskPair('p2-aaa', 'aaa-other');
  const rResA = await resolveSkills(
    { message: "Don't use gsk@gsk-local:stock-guide; build lithographic deck", harness: 'claude-code' },
    { runtime: hostA, catalogs: ['claude-code-plugins'], disabledClaudePlugins: ['gsk@gsk-local'], offline: true },
  );
  assert.equal(rResA.output.compose?.groups[0]?.status, 'runnable', 'gsk@aaa-other compose must stay runnable when only gsk@gsk-local is prohibited');

  const emptyA = await resolveSkills({ message: 'unrelated qqqq', harness: 'claude-code', session_id: 'bk-a' }, { runtime: hostA, catalogs: ['claude-code-plugins'], offline: true });
  const rBookA = applyBookIndexSurfacing(emptyA.output, emptyA.pending, {
    stateRoot: hostA.paths.stateRoot,
    runtime: hostA,
    prompt: "Don't use gsk@gsk-local:stock-guide; lithographic foundrydeck guide",
    harness: 'claude-code',
    catalogs: ['claude-code-plugins'],
    disabledClaudePlugins: ['gsk@gsk-local'],
    bookSurfacing: baseBookGate(hostA),
  });
  assert.equal(rBookA.output.compose?.groups[0]?.status, 'runnable', 'book-index gsk@aaa-other compose must stay runnable when only gsk@gsk-local is prohibited');

  // Case (b): gsk@zzz-other sorts AFTER gsk@gsk-local -> preloaded=['gsk:stock-guide'] + exclude=['gsk:stock-guide'] must stay runnable, AND prohibiting gsk@zzz-other:foundry-guide suppresses depth-0 book
  const hostZ = await mkGskPair('p2-zzz', 'zzz-other');
  const rResZ = await resolveSkills(
    { message: "Don't use gsk@gsk-local:stock-guide; build lithographic deck", exclude: ['gsk:stock-guide'], harness: 'claude-code' },
    { runtime: hostZ, catalogs: ['claude-code-plugins'], disabledClaudePlugins: ['gsk@gsk-local'], preloaded: ['gsk:stock-guide'], offline: true },
  );
  assert.equal(rResZ.output.compose?.groups[0]?.status, 'runnable', 'gsk@zzz-other with canonical preloaded+exclude must stay runnable when only gsk@gsk-local is prohibited');

  const emptyZ = await resolveSkills({ message: 'unrelated qqqq', harness: 'claude-code', session_id: 'bk-z' }, { runtime: hostZ, catalogs: ['claude-code-plugins'], offline: true });
  const rBookZProhib = applyBookIndexSurfacing(emptyZ.output, emptyZ.pending, {
    stateRoot: hostZ.paths.stateRoot,
    runtime: hostZ,
    prompt: "Don't use gsk@zzz-other:foundry-guide; lithographic foundrydeck guide",
    harness: 'claude-code',
    catalogs: ['claude-code-plugins'],
    disabledClaudePlugins: ['gsk@gsk-local'],
    bookSurfacing: baseBookGate(hostZ),
  });
  assert.equal(rBookZProhib.output.suggestions.length, 0, 'explicitly prohibiting disambiguated gsk@zzz-other:foundry-guide must suppress depth-0 book suggestion');
});

test('A10 Step-11 hardening: ReDoS whitespace cap, path-in-negation guard, paren/colon/conditional clause bounds, skill-noun chains, non-prohibited mention preservation, marketplace override, and book-index personal-skill isolation', async (t) => {
  const { dir, skillsDir } = linkDefaultStandaloneCatalog(t);
  const rt = runtime(dir);
  await buildSkillIndex({ catalog: 'standalone', dirs: [skillsDir], harness: 'codex' }, { runtime: rt });

  // 1. outside-voice#1: non-prohibited skill mentioned inside a prohibition clause is NOT banned
  for (const [message, mustContain, mustExclude] of [
    ['Do not use excalidraw for the qr-code, just make a qr-code PNG.', 'qr-code', 'excalidraw'],
    ['Do not run tests on the render-pdf output; just render the PDF with render-pdf.', 'render-pdf', null],
    ['Do not use mermaid for the slide-deck; build the slide-deck with images.', 'slide-deck', 'mermaid'],
    ['Make a qr-code PNG, not an excalidraw sketch of a qr-code.', 'qr-code', 'excalidraw'],
  ]) {
    const r = await resolveSkills({ message, harness: 'codex' }, { runtime: rt, catalogs: ['standalone'], offline: true });
    assert.ok(
      r.output.suggestions.some(s => s.id === mustContain),
      `expected ${mustContain} to remain suggested for "${message}"; got ${JSON.stringify(r.output.suggestions.map(s => s.id))}`,
    );
    if (mustExclude) {
      assert.ok(
        !r.output.suggestions.some(s => s.id === mustExclude),
        `expected ${mustExclude} to be prohibited for "${message}"`,
      );
    }
  }

  // 2. adversarial-native#1: O(N) performance on 8 KiB & 50 KiB whitespace prompts (zero WARM_DEADLINE_MS timeout)
  for (const prompt of [
    "don't edit README.md. Generate a PDF document." + ' '.repeat(8000),
    "I don't know how to generate a PDF document " + ' '.repeat(8000),
    "don't edit README.md. Generate a PDF document." + ' '.repeat(50000),
  ]) {
    const t0 = performance.now();
    const res = stripNegatedClausesDetailed(prompt);
    const dt = performance.now() - t0;
    assert.ok(dt < 100, `stripNegatedClausesDetailed must finish fast (<100ms), took ${dt.toFixed(1)}ms`);
    assert.ok(typeof res.text === 'string');
  }
  const tRes0 = performance.now();
  const rWs = await resolveSkills(
    { message: "don't edit README.md. Generate a PDF document." + ' '.repeat(8000), harness: 'codex' },
    { runtime: rt, catalogs: ['standalone'], offline: true },
  );
  const dtRes = performance.now() - tRes0;
  assert.equal(rWs.output.error, undefined, `8 KiB whitespace prompt must not timeout (got ${JSON.stringify(rWs.output.error)})`);
  assert.ok(dtRes < 250, `resolveSkills on 8 KiB whitespace prompt must stay fast, took ${dtRes.toFixed(1)}ms`);

  // Synthetic catalog with pdf, mermaid, excalidraw, d2, graphviz for exact Step-11 repros
  const synDir = mkTmp(t, 's11-syn');
  const synSkills = join(synDir, 'skills');
  writeSkill(synSkills, 'pdf', { description: 'Generate and convert PDF documents from markdown or notes.' });
  writeSkill(synSkills, 'mermaid', { description: 'Draw mermaid architecture diagrams and flowcharts.' });
  writeSkill(synSkills, 'excalidraw', { description: 'Draw hand-drawn architecture diagrams and flowcharts with excalidraw.' });
  writeSkill(synSkills, 'd2', { description: 'Draw architecture diagrams and flowcharts using d2.' });
  writeSkill(synSkills, 'graphviz', { description: 'Draw hand-drawn architecture diagrams and flowcharts with graphviz.', triggers: ['make a flowchart', 'make a hand-drawn architecture diagram', 'make a diagram'] });
  const synRt = runtime(synDir);
  await buildSkillIndex({ catalog: 's11-syn', dirs: [synSkills], harness: 'codex' }, { runtime: synRt });

  // 3. adversarial-native#2: multi-segment file paths in negation/contrast clauses never ban matching skills
  for (const [message, mustContain] of [
    ['Generate a PDF document from /docs/input.md rather than /pdf/draft.md', 'pdf'],
    ["Don't use pdf/old-template.html, generate a PDF document", 'pdf'],
    ['Convert /docs/notes.md, not /pdf/draft.md, into a PDF document', 'pdf'],
    ["Don't use `pdf/old.pdf`, generate a PDF document", 'pdf'],
    ["Don't use pdf\\old.pdf, generate a PDF document", 'pdf'],
    ["Don't use /mermaid/old.mmd; draw a mermaid diagram", 'mermaid'],
  ]) {
    const r = await resolveSkills({ message, harness: 'codex' }, { runtime: synRt, catalogs: ['s11-syn'], offline: true });
    assert.ok(
      r.output.suggestions.some(s => s.id === mustContain),
      `file path in negation must not ban ${mustContain} for "${message}"; got ${JSON.stringify(r.output.suggestions.map(s => s.id))}`,
    );
  }
  const rRealPath = await resolveSkills(
    { message: "Don't use /render-pdf/old.html, render the document with render-pdf", harness: 'codex' },
    { runtime: rt, catalogs: ['standalone'], offline: true },
  );
  assert.ok(rRealPath.output.suggestions.some(s => s.id === 'render-pdf'), 'real standalone render-pdf must not be banned by /render-pdf/old.html');

  // 4. adversarial-native#3 + outside-voice#2: NEG_CLAUSE_TAIL stops at ')', '(', ': ', and 'otherwise'
  for (const [message, mustContain, mustExclude] of [
    ["(Don't use mermaid) draw an architecture diagram with excalidraw", 'excalidraw', 'mermaid'],
    ["Don't use mermaid (use excalidraw)", 'excalidraw', 'mermaid'],
    ["Don't use mermaid: draw an architecture diagram with excalidraw", 'excalidraw', 'mermaid'],
    ["Draw a flowchart (don't use mermaid) using excalidraw", 'excalidraw', 'mermaid'],
    ["Don't use mermaid if excalidraw is available, otherwise use mermaid.", 'mermaid', null],
  ]) {
    const r = await resolveSkills({ message, harness: 'codex' }, { runtime: synRt, catalogs: ['s11-syn'], offline: true });
    assert.ok(
      r.output.suggestions.some(s => s.id === mustContain),
      `clause boundary must preserve ${mustContain} for "${message}"; got ${JSON.stringify(r.output.suggestions.map(s => s.id))}`,
    );
    if (mustExclude) {
      assert.ok(
        !r.output.suggestions.some(s => s.id === mustExclude),
        `prohibited ${mustExclude} must stay excluded for "${message}"`,
      );
    }
  }

  // 5. adversarial-native#4 + red-team#1: "<name> skill" chains and conjunction-joined nested "not" in parentheticals
  const rChain1 = await resolveSkills(
    { message: "Don't use the mermaid skill or excalidraw, make a hand-drawn architecture diagram", harness: 'codex' },
    { runtime: synRt, catalogs: ['s11-syn'], offline: true },
  );
  assert.ok(!rChain1.output.suggestions.some(s => s.id === 'mermaid' || s.id === 'excalidraw'), 'both mermaid and excalidraw must be prohibited after "mermaid skill or excalidraw"');
  assert.ok(rChain1.output.suggestions.some(s => s.id === 'graphviz' || s.id === 'd2'), 'non-prohibited diagram skill must still route');

  const rChain2 = await resolveSkills(
    { message: "Don't use the mermaid skill, excalidraw, or d2, make a flowchart", harness: 'codex' },
    { runtime: synRt, catalogs: ['s11-syn'], offline: true },
  );
  assert.ok(!rChain2.output.suggestions.some(s => ['mermaid', 'excalidraw', 'd2'].includes(s.id)), 'all three targets must be prohibited after "mermaid skill, excalidraw, or d2"');
  assert.ok(rChain2.output.suggestions.some(s => s.id === 'graphviz'), 'graphviz must still route when mermaid/excalidraw/d2 prohibited');

  for (const prompt of [
    'Make a diagram (not mermaid and not excalidraw)',
    'Make a diagram (not mermaid, and not excalidraw)',
    'Make a diagram (not mermaid or not excalidraw)',
  ]) {
    const rConj = await resolveSkills({ message: prompt, harness: 'codex' }, { runtime: synRt, catalogs: ['s11-syn'], offline: true });
    assert.ok(!rConj.output.suggestions.some(s => s.id === 'mermaid' || s.id === 'excalidraw'), `conjunction-joined parenthetical must prohibit both for "${prompt}"`);
    assert.ok(rConj.output.suggestions.some(s => s.id === 'graphviz' || s.id === 'd2'), `unprohibited diagram skill must remain for "${prompt}"`);
  }

  // 6. adversarial-native#5 + specialist-batched#1: extractSelectorCandidates rejects multi-segment paths without backtracking
  assert.deepEqual(extractSelectorCandidates('/pdf/report.pdf'), []);
  assert.deepEqual(extractSelectorCandidates('/pdfs/report.pdf'), []);
  assert.deepEqual(extractSelectorCandidates('/excalidraw/foo.png'), []);
  assert.deepEqual(extractSelectorCandidates('/pdf\\report.pdf'), []);
  assert.deepEqual(extractSelectorCandidates('. /excalidraw'), ['excalidraw']);
  assert.deepEqual(extractSelectorCandidates('/pdf.'), ['pdf']);

  // 7. adversarial-native#6: double-space benign contrast phrases stay intact
  assert.equal(stripNegatedClausesDetailed('Write notes, not  only a PDF document').prohibited, '');
  assert.equal(stripNegatedClausesDetailed('(not  running)').prohibited, '');
  assert.equal(stripNegatedClausesDetailed('rather than  reading files').prohibited, '');
  const rDblSp = await resolveSkills(
    { message: 'Write notes, not  only a PDF document', harness: 'codex' },
    { runtime: synRt, catalogs: ['s11-syn'], offline: true },
  );
  assert.ok(rDblSp.output.suggestions.some(s => s.id === 'pdf'), 'double-spaced "not  only a PDF document" must keep pdf');

  // 8. adversarial-native#7: explicit @marketplace prohibition is not canceled by bare ns:slug positive invoke
  const mktDir = mkTmp(t, 's11-mkt');
  const hostMkt = runtime(mktDir);
  const mktClaude = join(mktDir, '.claude');
  const mkt1Root = join(mktClaude, 'plugins', 'cache', 'mkt1', 'acme', '1.0.0');
  const mkt2Root = join(mktClaude, 'plugins', 'cache', 'mkt2', 'acme', '1.0.0');
  writeSkill(join(mkt1Root, 'skills'), 'my-tool', { name: 'my-tool', description: 'Mkt1 widget formatter tool for widgets.' });
  writeSkill(join(mkt2Root, 'skills'), 'my-tool', { name: 'my-tool', description: 'Mkt2 widget formatter tool for widgets.', triggers: ['widget formatting'] });
  writeFileSync(join(mktClaude, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'acme@mkt1': true, 'acme@mkt2': true },
  }));
  writeFileSync(join(mktClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'acme@mkt1': [{ scope: 'user', installPath: mkt1Root, version: '1.0.0' }],
      'acme@mkt2': [{ scope: 'user', installPath: mkt2Root, version: '1.0.0' }],
    },
  }));
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: mktClaude, harness: 'claude-code' }, { runtime: hostMkt });
  const rMkt = await resolveSkills(
    { message: "Don't use acme@mkt2:my-tool, run acme:my-tool for widget formatting", harness: 'claude-code' },
    { runtime: hostMkt, catalogs: ['claude-code-plugins'], offline: true },
  );
  assert.ok(rMkt.output.suggestions.every(s => !s.path?.includes('/mkt2/')), 'explicit @marketplace prohibition must survive bare ns:slug positive invoke');
  assert.ok(rMkt.output.suggestions.some(s => s.path?.includes('/mkt1/')), 'sibling marketplace skill must still route');

  // 9. red-team#2 + adversarial-native#1 defense-in-depth: book-index filters prohibited entry without polluting personal bare slug & caps 50 KiB prompt
  const bkDir = mkTmp(t, 's11-bk');
  const hostBk = runtime(bkDir);
  const userSkills = join(bkDir, 'user-skills');
  writeSkill(userSkills, 'stock-guide', { name: 'stock-guide', description: 'Personal lithographic book skill.' });
  await buildSkillIndex({ catalog: 'claude-code-user', dirs: [userSkills], harness: 'claude-code' }, { runtime: hostBk });
  const bkClaude = join(bkDir, '.claude');
  const localPlugRoot = join(bkClaude, 'plugins', 'cache', 'gsk-local', 'gsk', '1.0.0');
  const otherPlugRoot = join(bkClaude, 'plugins', 'cache', 'zzz-other', 'gsk', '1.0.0');
  writeSkill(join(localPlugRoot, 'skills'), 'stock-guide', { name: 'stock-guide', description: 'Local plugin lithographic book skill.' });
  writeSkill(join(otherPlugRoot, 'skills'), 'stock-guide', { name: 'stock-guide', description: 'Other plugin lithographic book skill.' });
  writeFileSync(join(bkClaude, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'gsk@gsk-local': true, 'gsk@zzz-other': true },
  }));
  writeFileSync(join(bkClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'gsk@gsk-local': [{ scope: 'user', installPath: localPlugRoot, version: '1.0.0' }],
      'gsk@zzz-other': [{ scope: 'user', installPath: otherPlugRoot, version: '1.0.0' }],
    },
  }));
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: bkClaude, harness: 'claude-code' }, { runtime: hostBk });
  const storeDir = join(hostBk.paths.stateRoot, 'books', 'state', 'default');
  mkdirSync(storeDir, { recursive: true });
  writeFileSync(join(storeDir, 'book-index.json'), JSON.stringify({
    store_id: 'default',
    books: [{
      shelf_slug: 'craft/litho',
      title: 'Lithographic Foundry Manual',
      skill_slug: 'stock-guide',
      visibility: 'public',
      sensitivity: 'public',
      concepts: ['lithographic', 'foundrydeck'],
    }],
  }));
  const emptyBk = await resolveSkills({ message: 'unrelated qqqq', harness: 'claude-code', session_id: 's11-bk-1' }, { runtime: hostBk, catalogs: ['claude-code-user', 'claude-code-plugins'], offline: true });
  const bkGate = {
    enabled: true,
    reason: null,
    activeStoreId: null,
    defaultStoreId: 'default',
    booksStateRoots: [hostBk.paths.stateRoot],
    disabledSkills: [],
    audience: 'owner',
    initiativeLevel: 2,
  };

  // Explicitly prohibiting gsk@zzz-other:stock-guide preserves unprohibited personal stock-guide
  const rBkKeep = applyBookIndexSurfacing(emptyBk.output, emptyBk.pending, {
    stateRoot: hostBk.paths.stateRoot,
    runtime: hostBk,
    prompt: "Don't use gsk@zzz-other:stock-guide; explain lithographic foundrydeck",
    harness: 'claude-code',
    catalogs: ['claude-code-user', 'claude-code-plugins'],
    disabledClaudePlugins: ['gsk@gsk-local'],
    bookSurfacing: bkGate,
  });
  assert.ok(rBkKeep.output.suggestions.some(s => s.id === 'stock-guide'), 'prohibiting disambiguated plugin must preserve colliding personal bare stock-guide');

  // Prohibiting bare stock-guide suppresses both
  const rBkBan = applyBookIndexSurfacing(emptyBk.output, emptyBk.pending, {
    stateRoot: hostBk.paths.stateRoot,
    runtime: hostBk,
    prompt: "Don't use stock-guide; explain lithographic foundrydeck",
    harness: 'claude-code',
    catalogs: ['claude-code-user', 'claude-code-plugins'],
    bookSurfacing: bkGate,
  });
  assert.equal(rBkBan.output.suggestions.length, 0, 'prohibiting bare stock-guide must suppress both personal and plugin entries');

  // 50 KiB whitespace prompt in applyBookIndexSurfacing stays fast (bounded by MESSAGE_CAP_BYTES)
  const tBk0 = performance.now();
  applyBookIndexSurfacing(emptyBk.output, emptyBk.pending, {
    stateRoot: hostBk.paths.stateRoot,
    runtime: hostBk,
    prompt: "Don't edit README.md; explain lithographic foundrydeck" + ' '.repeat(50000),
    harness: 'claude-code',
    catalogs: ['claude-code-user', 'claude-code-plugins'],
    bookSurfacing: bkGate,
  });
  const dtBk = performance.now() - tBk0;
  assert.ok(dtBk < 100, `applyBookIndexSurfacing on 50 KiB whitespace must stay <100ms, took ${dtBk.toFixed(1)}ms`);
});

test('A10 Pass-4 hardening: PRESERVE_NEG_RE whitespace ReDoS, admit() canonical seen non-poisoning, determiner/sigil/skill-adjacent prohibitions, scopedDocs @mkt precedence, comma/inline and-not continuations, and Windows leading-slash guard', async (t) => {
  const { dir, skillsDir } = linkDefaultStandaloneCatalog(t);
  const rt = runtime(dir);
  await buildSkillIndex({ catalog: 'standalone', dirs: [skillsDir], harness: 'codex' }, { runtime: rt });

  // 1. p4/red-team#1: PRESERVE_NEG_RE stays O(N) on 4 KiB / 8 KiB / 50 KiB whitespace
  for (const s of [
    'keep' + ' '.repeat(4000),
    'keep' + ' '.repeat(8188),
    'leave' + ' '.repeat(50000),
    'keep   a' + ' '.repeat(8000),
  ]) {
    const t0 = performance.now();
    stripNegatedClausesDetailed(s);
    const dt = performance.now() - t0;
    assert.ok(dt < 100, `PRESERVE_NEG_RE must stay fast (<100ms), took ${dt.toFixed(1)}ms`);
  }
  const presOk = stripNegatedClausesDetailed('Leave README.md untouched and make a qr-code');
  assert.ok(presOk.stripped.includes('Leave README.md untouched'), 'valid leave...untouched clause must still strip');
  assert.equal(presOk.prohibited, '', 'leave...untouched must not prohibit skills');

  // 2. p4/red-team#3: determiners/modifiers/sigils/skill-adjacent prohibitions suppress targets without re-banning bare mentions
  for (const [message, banned] of [
    ['Do not use this qr-code skill, make a qr-code PNG in python', 'qr-code'],
    ['Do not use the built-in qr-code skill, make a qr-code PNG', 'qr-code'],
    ['Make an architecture diagram, not via $excalidraw', 'excalidraw'],
  ]) {
    const r = await resolveSkills({ message, harness: 'codex' }, { runtime: rt, catalogs: ['standalone'], offline: true });
    assert.ok(
      !r.output.suggestions.some(s => s.id === banned),
      `prohibited ${banned} must be suppressed for "${message}"; got ${JSON.stringify(r.output.suggestions.map(s => [s.id, s.match_strength]))}`,
    );
  }
  // Confirm Opus-5.5 bare-mention preservation remains intact
  const rBareKeep = await resolveSkills(
    { message: 'Do not use excalidraw for the qr-code, just make a qr-code PNG.', harness: 'codex' },
    { runtime: rt, catalogs: ['standalone'], offline: true },
  );
  assert.ok(rBareKeep.output.suggestions.some(s => s.id === 'qr-code'), 'bare mention "for the qr-code" must remain suggested');
  assert.ok(!rBareKeep.output.suggestions.some(s => s.id === 'excalidraw'), 'prohibited excalidraw must stay suppressed');

  // Synthetic catalog for pdf/mermaid/excalidraw/qr-code checks (p4/red-team#3, #5, #6)
  const synDir = mkTmp(t, 'p4-syn');
  const synSkills = join(synDir, 'skills');
  writeSkill(synSkills, 'pdf', { description: 'Generate and convert PDF documents from markdown or notes.' });
  writeSkill(synSkills, 'mermaid', { description: 'Draw mermaid architecture diagrams and flowcharts.' });
  writeSkill(synSkills, 'excalidraw', { description: 'Draw hand-drawn architecture diagrams with excalidraw.' });
  writeSkill(synSkills, 'qr-code', { description: 'Generate QR code PNG images from URLs or text.' });
  const synRt = runtime(synDir);
  await buildSkillIndex({ catalog: 'p4-syn', dirs: [synSkills], harness: 'codex' }, { runtime: synRt });

  const rMyPdf = await resolveSkills(
    { message: 'Do not use my pdf skill, generate a PDF document', harness: 'codex' },
    { runtime: synRt, catalogs: ['p4-syn'], offline: true },
  );
  assert.ok(!rMyPdf.output.suggestions.some(s => s.id === 'pdf'), '"Do not use my pdf skill" must suppress pdf');

  // 3. p4/red-team#5: comma-and-not and inline and-not prohibit both targets while keeping positive goal
  for (const message of [
    'Do not use excalidraw, and not mermaid, make a qr-code',
    'Make a qr-code, not excalidraw and not mermaid',
  ]) {
    const r = await resolveSkills({ message, harness: 'codex' }, { runtime: synRt, catalogs: ['p4-syn'], offline: true });
    assert.ok(!r.output.suggestions.some(s => s.id === 'excalidraw' || s.id === 'mermaid'), `both excalidraw and mermaid must be banned for "${message}"`);
    assert.ok(r.output.suggestions.some(s => s.id === 'qr-code'), `qr-code must still route for "${message}"`);
  }

  // 4. p4/red-team#6: Windows leading-slash path '/pdf\draft.md' must not trigger named mention
  const rWin = await resolveSkills(
    { message: '/pdf\\draft.md', harness: 'codex' },
    { runtime: synRt, catalogs: ['p4-syn'], offline: true },
  );
  assert.notEqual(rWin.output.suggestions.find(s => s.id === 'pdf')?.match_strength, 'named', 'Windows path /pdf\\draft.md must not emit named');

  // 5. p4/red-team#2: admit() never poisons seen with canon when first-visited @marketplace sibling is prohibited
  const admDir = mkTmp(t, 'p4-admit');
  const admRt = runtime(admDir);
  const singleJson = join(admDir, 'single.json');
  writeFileSync(singleJson, JSON.stringify([
    { id: 'foo@mkt-a:bar', name: 'bar', namespace: 'foo', description: 'Foo bar tool from mkt-a.', triggers: ['run foobar workflow'], body: 'mkt-a', tok: 60 },
    { id: 'foo@mkt-b:bar', name: 'bar', namespace: 'foo', description: 'Foo bar tool from mkt-b.', triggers: ['run foobar workflow'], body: 'mkt-b', tok: 60 },
  ]));
  await buildSkillIndex({ catalog: 'p4-single', fromJson: singleJson, harness: 'claude-code' }, { runtime: admRt });
  const rAdmSingle = await resolveSkills(
    { message: 'Do not use foo@mkt-a:bar, use foo:bar', harness: 'claude-code' },
    { runtime: admRt, catalogs: ['p4-single'], offline: true },
  );
  assert.ok(rAdmSingle.output.suggestions.some(s => s.id === 'foo:bar' && s.summary.includes('mkt-b')), `single-catalog healthy sibling foo@mkt-b:bar must be admitted when earlier foo@mkt-a:bar is prohibited; got ${JSON.stringify(rAdmSingle.output.suggestions)}`);
  assert.ok(rAdmSingle.output.suggestions.every(s => !s.summary.includes('mkt-a')), 'prohibited foo@mkt-a:bar must stay excluded');

  const catAJson = join(admDir, 'cat-a.json');
  const catBJson = join(admDir, 'cat-b.json');
  writeFileSync(catAJson, JSON.stringify([
    { id: 'foo@mkt-a:bar', name: 'bar', namespace: 'foo', description: 'Foo bar tool from cat-a mkt-a.', triggers: ['run foobar workflow'], body: 'cat-a', tok: 60 },
  ]));
  writeFileSync(catBJson, JSON.stringify([
    { id: 'foo:bar', name: 'bar', namespace: 'foo', description: 'Foo bar tool from cat-b canonical.', triggers: ['run foobar workflow'], body: 'cat-b', tok: 60 },
  ]));
  await buildSkillIndex({ catalog: 'p4-cat-a', fromJson: catAJson, harness: 'claude-code' }, { runtime: admRt });
  await buildSkillIndex({ catalog: 'p4-cat-b', fromJson: catBJson, harness: 'claude-code' }, { runtime: admRt });
  const rAdmMulti = await resolveSkills(
    { message: 'Do not use foo@mkt-a:bar, use foo:bar', harness: 'claude-code' },
    { runtime: admRt, catalogs: ['p4-cat-a', 'p4-cat-b'], offline: true },
  );
  assert.ok(rAdmMulti.output.suggestions.some(s => s.id === 'foo:bar' && s.summary.includes('cat-b')), `multi-catalog canonical foo:bar must be admitted when earlier cat-a foo@mkt-a:bar is prohibited; got ${JSON.stringify(rAdmMulti.output.suggestions)}`);

  // 6. p4/red-team#4: meta-only scopedDocs honors stricter @marketplace idLow when both gsk@gsk-local:<slug> and gsk:<slug> appear in prohibited clause
  const mdDir = mkTmp(t, 'p4-meta-prec');
  const mdRt = runtime(mdDir);
  const mdClaude = join(mdDir, '.claude');
  const lRoot = join(mdClaude, 'plugins', 'cache', 'gsk-local', 'gsk', '1.0.0');
  const oRoot = join(mdClaude, 'plugins', 'cache', 'aaa-other', 'gsk', '1.0.0');
  writeSkill(join(lRoot, 'skills'), 'stock-guide', { description: 'Local stock guide.' });
  writeSkill(join(oRoot, 'skills'), 'stock-guide', { description: 'Other stock guide.' });
  writeFileSync(join(mdClaude, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'gsk@aaa-other': true, 'gsk@gsk-local': true },
  }));
  writeFileSync(join(mdClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'gsk@aaa-other': [{ scope: 'user', installPath: oRoot, version: '1.0.0' }],
      'gsk@gsk-local': [{ scope: 'user', installPath: lRoot, version: '1.0.0' }],
    },
  }));
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: mdClaude, harness: 'claude-code' }, { runtime: mdRt });
  const ixMeta = IndexReader.openMeta(catalogFile(mdRt.paths.stateRoot, 'claude-code-plugins', 'index.bin'));
  const scopeMap = new Map([[0, new Set(Array.from({ length: ixMeta.n }, (_, i) => i))]]);
  const prohibBoth = extractProhibitedSkillIds(
    "Don't use gsk:stock-guide or gsk@gsk-local:stock-guide",
    'use stock-guide',
    [{ ix: ixMeta }],
    undefined,
    scopeMap,
  );
  assert.ok(prohibBoth.has('gsk@gsk-local:stock-guide'), 'meta-only scopedDocs must enforce stricter gsk@gsk-local:stock-guide even when bare stock-guide is positively invoked');
});

test('A10 dotted ReDoS & path guards, standalone contrast fast-path, canonical admit fallback, contrast target modifiers, and fallback extractors', async (t) => {
  const dir = mkTmp(t, 'p5-regress');
  const skills = join(dir, 'skills');
  writeSkill(skills, 'pdf', { description: 'Generate and convert PDF documents from markdown or notes.' });
  writeSkill(skills, 'mermaid', { description: 'Draw mermaid architecture diagrams and flowcharts.' });
  writeSkill(skills, 'excalidraw', { description: 'Draw hand-drawn architecture diagrams with excalidraw.' });
  writeSkill(skills, 'qr-code', { description: 'Generate QR code PNG images from URLs or text.' });
  const rt = runtime(dir);
  await buildSkillIndex({ catalog: 'p5-syn', dirs: [skills], harness: 'codex' }, { runtime: rt });

  // 1. Dotted ReDoS inputs stay linear-time within warm deadline and do not time out
  const h = openCatalog(['p5-syn'], { runtime: rt });
  t.after(() => h.close());
  await h.resolve({ message: 'Generate a PDF document', harness: 'codex' }, { offline: true });
  for (const [label, message] of [
    ['8KB .@a/', 'Generate a PDF document. Do not use ' + '.@a'.repeat(2710) + '/'],
    ['8KB a.a', 'Generate a PDF document. Do not use a' + '.a'.repeat(4080)],
  ]) {
    const start = performance.now();
    const res = await h.resolve({ message, harness: 'codex' }, { offline: true, deadlineMs: 250 });
    const ms = performance.now() - start;
    assert.equal(res.output.error, undefined, `${label} must not time out`);
    assert.ok(res.output.suggestions.some(s => s.id === 'pdf'), `${label} must still route pdf`);
    // gstack-timing-ok: ReDoS linear-time guard on 8KB dotted prohibition payloads
    assert.ok(ms <= 250, `${label} took ${ms.toFixed(1)}ms (expected <= 250ms)`);
  }
  const fakeMetaView = [{ ix: { isMetaOnly: true, n: 0, docOfId: () => -1, allIds: () => new Map() } }];
  for (const [label, big] of [
    ['50KB .@a/', 'Do not use ' + '.@a'.repeat(16600) + '/'],
    ['50KB a.a', 'Do not use a' + '.a'.repeat(25000)],
    ['50KB a.a skill', 'Do not use a' + '.a'.repeat(25000) + ' skill'],
  ]) {
    const start = performance.now();
    const ids = extractProhibitedSkillIds(big, 'generate a pdf', fakeMetaView);
    const ms = performance.now() - start;
    assert.equal(ids.size, 0);
    // gstack-timing-ok: ReDoS and regex-size guard on 50KB direct extractor calls
    assert.ok(ms <= 250, `${label} took ${ms.toFixed(1)}ms (expected <= 250ms)`);
  }

  // 2. Dotted multi-segment file paths and positive-invoke .@ paths do not bypass path guards
  for (const message of [
    'Do not use /tmp/report.pdf skill, generate a PDF document',
    'Do not invoke a/b/report.pdf skill, generate a PDF document',
    'Do not use a/b.$pdf, generate a PDF document',
    'Do not use foo/bar.@pdf, generate a PDF document',
    'Do not use any $pdf/draft.md file, generate a PDF document',
    'Do not use any skill /pdf/draft.md file, generate a PDF document',
    'Do not use any skill $pdf\\draft.md file, generate a PDF document',
  ]) {
    const res = await h.resolve({ message, harness: 'codex' }, { offline: true });
    assert.ok(res.output.suggestions.some(s => s.id === 'pdf'), `path token must not falsely ban pdf in "${message}"`);
  }
  const rPosDotAt = await h.resolve(
    { message: 'Do not use $pdf; inspect foo/bar.@pdf and generate a PDF document', harness: 'codex' },
    { offline: true },
  );
  assert.ok(!rPosDotAt.output.suggestions.some(s => s.id === 'pdf'), 'positive-clause foo/bar.@pdf must not override explicit $pdf prohibition');

  // 3. Standalone comma/semicolon/dash + (and|or|nor) not contrasts pass NEGATION_FAST_RE
  for (const message of [
    'Draw a diagram, and not via $excalidraw',
    'Draw a diagram, and not $excalidraw',
    'Draw a diagram, or not via $excalidraw',
    'Draw a diagram; and not the built-in excalidraw skill',
    'Draw a diagram — nor not via $excalidraw',
  ]) {
    const res = await h.resolve({ message, harness: 'codex' }, { offline: true });
    assert.ok(!res.output.suggestions.some(s => s.id === 'excalidraw'), `standalone contrast must ban excalidraw in "${message}"`);
  }

  // 4. SKILL_TARGET_FOLLOW aligns with determiners and modifiers while preserving non-skill phrases
  for (const message of [
    'Draw a diagram instead of running my excalidraw skill',
    'Draw a diagram, not running this excalidraw skill',
    'Draw a diagram instead of running the builtin excalidraw skill',
    'Draw a diagram instead of running the stock excalidraw skill',
    'Draw a diagram instead of loading your custom excalidraw skill',
  ]) {
    const res = await h.resolve({ message, harness: 'codex' }, { offline: true });
    assert.ok(!res.output.suggestions.some(s => s.id === 'excalidraw'), `contrast with determiner/modifier must ban excalidraw in "${message}"`);
  }
  assert.equal(stripNegatedClauses('Fix the bug instead of running my unit tests'), 'Fix the bug instead of running my unit tests');

  // 5. Fallback extractors (PROHIB_SIGIL_RE, PROHIB_SKILL_POST_RE, PROHIB_SKILL_PRE_RE) uniquely exercised
  for (const [message, bannedId] of [
    ['Do not use a workaround through $excalidraw, draw a diagram', 'excalidraw'],
    ['Do not use any extra qr-code skill, make a qr-code PNG', 'qr-code'],
    ['Do not invoke some helper or skill pdf, generate a PDF document', 'pdf'],
  ]) {
    const res = await h.resolve({ message, harness: 'codex' }, { offline: true });
    assert.ok(!res.output.suggestions.some(s => s.id === bannedId), `fallback extractor must ban ${bannedId} in "${message}"`);
  }

  // 6. admit() does not poison seen with canonical id when canonical ns:slug is rejected before healthy @marketplace sibling
  const sibDir = mkTmp(t, 'p5-canon-sib');
  const sibRt = runtime(sibDir);
  const filler = [
    { id: 'other:alpha', name: 'alpha', namespace: 'other', description: 'Compile rust crates and check cargo workspaces.', tok: 60 },
    { id: 'other:beta', name: 'beta', namespace: 'other', description: 'Format SQL migrations and audit database indexes.', tok: 60 },
    { id: 'other:gamma', name: 'gamma', namespace: 'other', description: 'Inspect kubernetes pods and helm chart templates.', tok: 60 },
  ];
  const depJson = join(sibDir, 'dep.json');
  writeFileSync(depJson, JSON.stringify([
    { id: 'acme:pdf', name: 'pdf', namespace: 'acme', description: 'Generate PDF documents cleanly.', deprecated: true, tok: 60 },
    { id: 'acme@mkt2:pdf', name: 'pdf', namespace: 'acme', description: 'Generate PDF documents cleanly from mkt2.', tok: 60 },
    ...filler,
  ]));
  await buildSkillIndex({ catalog: 'p5-dep', fromJson: depJson, harness: 'claude-code' }, { runtime: sibRt });
  const rDep = await resolveSkills(
    { message: 'Generate a PDF document cleanly', harness: 'claude-code' },
    { runtime: sibRt, catalogs: ['p5-dep'], offline: true },
  );
  assert.ok(rDep.output.suggestions.some(s => s.id === 'acme:pdf' && s.summary.includes('mkt2')), `deprecated canonical must not hide healthy @mkt2 sibling; got ${JSON.stringify(rDep.output.suggestions)}`);

  const audJson = join(sibDir, 'aud.json');
  writeFileSync(audJson, JSON.stringify([
    { id: 'acme:pdf', name: 'pdf', namespace: 'acme', description: 'Generate PDF documents cleanly.', audience: 'owner', tok: 60 },
    { id: 'acme@mkt2:pdf', name: 'pdf', namespace: 'acme', description: 'Generate PDF documents cleanly from mkt2.', tok: 60 },
    ...filler,
  ]));
  await buildSkillIndex({ catalog: 'p5-aud', fromJson: audJson, harness: 'claude-code' }, { runtime: sibRt });
  const rAud = await resolveSkills(
    { message: 'Generate a PDF document cleanly', harness: 'claude-code' },
    { runtime: sibRt, catalogs: ['p5-aud'], offline: true, audience: 'others' },
  );
  assert.ok(rAud.output.suggestions.some(s => s.id === 'acme:pdf' && s.summary.includes('mkt2')), `owner-only canonical must not hide healthy @mkt2 sibling under audience=others; got ${JSON.stringify(rAud.output.suggestions)}`);

  const strJson = join(sibDir, 'str.json');
  writeFileSync(strJson, JSON.stringify([
    { id: 'acme:pdf', name: 'pdf', namespace: 'acme', description: 'Unrelated text.', body: 'Generate cobaltpdfreport artifacts cleanly.', tok: 60 },
    { id: 'acme@mkt2:pdf', name: 'pdf', namespace: 'acme', description: 'Generate cobaltpdfreport artifacts cleanly from mkt2.', tok: 60 },
    ...filler,
  ]));
  await buildSkillIndex({ catalog: 'p5-str', fromJson: strJson, harness: 'claude-code' }, { runtime: sibRt });
  const rStr = await resolveSkills(
    { message: 'Generate cobaltpdfreport artifacts cleanly', harness: 'claude-code', min_match_strength: 'description' },
    { runtime: sibRt, catalogs: ['p5-str'], offline: true },
  );
  assert.ok(rStr.output.suggestions.some(s => s.id === 'acme:pdf' && s.summary.includes('mkt2')), `below-floor canonical must not hide healthy description-matched @mkt2 sibling; got ${JSON.stringify(rStr.output.suggestions)}`);
});

test('A10 allowlist lookbehind boundary (~, }, =, #, ?) and @marketplace sibling session deduplication', async (t) => {
  const dir = mkTmp(t, 'p6-regress');
  const skills = join(dir, 'skills');
  writeSkill(skills, 'pdf', { description: 'Generate and convert PDF documents from markdown or notes.' });
  const rt = runtime(dir);
  await buildSkillIndex({ catalog: 'p6-syn', dirs: [skills], harness: 'codex' }, { runtime: rt });
  const h = openCatalog(['p6-syn'], { runtime: rt });
  t.after(() => h.close());

  // 1. Home/shell paths and URL fragments do not falsely ban pdf
  for (const message of [
    "Don't load ~/pdf skill drafts; create a PDF document summary",
    "Don't load ${HOME}/pdf skill drafts; create a PDF document summary",
    "Don't load https://example.com/docs#@pdf; create a PDF document summary",
    "Don't load https://example.com/export?$pdf; create a PDF document summary",
  ]) {
    const res = await h.resolve({ message, harness: 'codex' }, { offline: true });
    assert.ok(res.output.suggestions.some(s => s.id === 'pdf'), `boundary guard must not falsely ban pdf in "${message}"`);
  }

  // 2. URL query/assignment tokens in positive clause do not bypass explicit $pdf prohibition
  for (const message of [
    "Don't use $pdf; summarize the PDF from https://example.com/export?format=@pdf",
    "Don't use $pdf; write output=$pdf and generate a PDF document",
    "Don't use $pdf; fetch https://example.com/export?$pdf and generate a PDF document",
  ]) {
    const res = await h.resolve({ message, harness: 'codex' }, { offline: true });
    assert.ok(!res.output.suggestions.some(s => s.id === 'pdf'), `positive URL/assignment token must not bypass explicit $pdf ban in "${message}"`);
  }

  // 3. Admitted @marketplace sibling honors per-session no-repeat deduplication and resuggestion via displayPluginSkillId
  const sesDir = mkTmp(t, 'p6-ses-dedupe');
  const sesRt = runtime(sesDir);
  const sesJson = join(sesDir, 'ses.json');
  writeFileSync(sesJson, JSON.stringify([
    { id: 'acme:diagram', name: 'diagram', namespace: 'acme', description: 'Draw cobaltbox architectural diagrams cleanly.', deprecated: true, tok: 80 },
    { id: 'acme@mkt:diagram', name: 'diagram', namespace: 'acme', description: 'Draw cobaltbox architectural diagrams cleanly from mkt.', tok: 80 },
    { id: 'other:alpha', name: 'alpha', namespace: 'other', description: 'Compile rust crates and check cargo workspaces.', tok: 60 },
    { id: 'other:beta', name: 'beta', namespace: 'other', description: 'Format SQL migrations and audit database indexes.', tok: 60 },
    { id: 'other:gamma', name: 'gamma', namespace: 'other', description: 'Inspect kubernetes pods and helm chart templates.', tok: 60 },
  ]));
  await buildSkillIndex({ catalog: 'p6-ses', fromJson: sesJson, harness: 'claude-code' }, { runtime: sesRt });
  const t1 = await resolveSkills(
    { message: 'Draw a cobaltbox architectural diagram cleanly', harness: 'claude-code', session_id: 'ses-p6-mkt' },
    { runtime: sesRt, catalogs: ['p6-ses'], offline: true },
  );
  assert.equal(t1.output.suggestions[0]?.id, 'acme:diagram');
  assert.equal(t1.output.deduped.length, 0);
  assert.equal(await t1.commit(), true);
  const t2 = await resolveSkills(
    { message: 'Draw a cobaltbox architectural diagram cleanly', harness: 'claude-code', session_id: 'ses-p6-mkt' },
    { runtime: sesRt, catalogs: ['p6-ses'], offline: true },
  );
  assert.equal(t2.output.suggestions.length, 0, 'turn 2 must dedupe admitted @marketplace sibling via canonical dispId');
  assert.equal(t2.output.block_reason, 'deduped');
  assert.deepEqual(t2.output.deduped, ['acme:diagram']);
  assert.equal(await t2.commit(), true);
  const t3 = await resolveSkills(
    { message: 'Draw a cobaltbox architectural diagram cleanly', harness: 'claude-code', session_id: 'ses-p6-mkt' },
    { runtime: sesRt, catalogs: ['p6-ses'], offline: true },
  );
  assert.equal(t3.output.suggestions.length, 0, 'turn 3 must stay deduped');
  assert.deepEqual(t3.output.deduped, ['acme:diagram']);
  assert.equal(await t3.commit(), true);
  for (let i = 0; i < 8; i++) {
    const idle = await resolveSkills(
      { message: 'completely unrelated chatter turn ' + i, harness: 'claude-code', session_id: 'ses-p6-mkt' },
      { runtime: sesRt, catalogs: ['p6-ses'], offline: true },
    );
    await idle.commit();
  }
  const tResug = await resolveSkills(
    { message: 'Draw a cobaltbox architectural diagram cleanly', harness: 'claude-code', session_id: 'ses-p6-mkt' },
    { runtime: sesRt, catalogs: ['p6-ses'], offline: true },
  );
  assert.equal(tResug.output.suggestions[0]?.id, 'acme:diagram', 'turn >=10 after first suggestion may resuggest once');
  assert.deepEqual(tResug.pending?.delta.resuggested, ['acme:diagram'], 'resuggested delta must record canonical dispId so state.again prevents a third emission');
  assert.equal(await tResug.commit(), true);
  for (let i = 0; i < 10; i++) {
    const idle = await resolveSkills(
      { message: 'completely unrelated chatter after resug ' + i, harness: 'claude-code', session_id: 'ses-p6-mkt' },
      { runtime: sesRt, catalogs: ['p6-ses'], offline: true },
    );
    await idle.commit();
  }
  const tAfterAgain = await resolveSkills(
    { message: 'Draw a cobaltbox architectural diagram cleanly', harness: 'claude-code', session_id: 'ses-p6-mkt' },
    { runtime: sesRt, catalogs: ['p6-ses'], offline: true },
  );
  assert.equal(tAfterAgain.output.suggestions.length, 0, 'after single resuggestion, state.again[dispId] must block further resuggestions');
  assert.deepEqual(tAfterAgain.output.deduped, ['acme:diagram']);
});

test('A10 namespaced colon trail guard, parenthetical/contrast positive siblings, PROHIB_TARGET_RE word boundaries, suppressed plugin prohibition isolation, and exact explain doc tracking', async (t) => {
  const dir = mkTmp(t, 'p7-s11');
  const rt = runtime(dir);
  const synJson = join(dir, 'syn.json');
  writeFileSync(synJson, JSON.stringify([
    { id: 'gsk:pdf', name: 'pdf', namespace: 'gsk', description: 'Generate and convert PDF documents from markdown or notes.', tok: 60 },
    { id: 'pdf:ocr', name: 'ocr', namespace: 'pdf', description: 'Run OCR on scanned PDF reports.', composes: [{ skill: 'gsk:pdf', mode: 'optional' }], tok: 60 },
    { id: 'gsk:mermaid', name: 'mermaid', namespace: 'gsk', description: 'Draw mermaid architecture diagrams and flowcharts.', tok: 60 },
    { id: 'gsk:excalidraw', name: 'excalidraw', namespace: 'gsk', description: 'Draw hand-drawn architecture diagrams with excalidraw.', tok: 60 },
    { id: 'gsk:qr-code', name: 'qr-code', namespace: 'gsk', description: 'Generate QR code PNG images from URLs or text.', tok: 60 },
    { id: 'other:rust', name: 'rust', namespace: 'other', description: 'Compile rust crates and cargo workspaces.', tok: 60 },
  ]));
  await buildSkillIndex({ catalog: 'p7-syn', fromJson: synJson, harness: 'codex' }, { runtime: rt });
  const h = openCatalog(['p7-syn'], { runtime: rt });
  t.after(() => h.close());

  // 1. Namespaced positive invocation ($pdf:ocr / /pdf:ocr) must NOT cancel explicit $pdf prohibition (primary or composed)
  for (const message of [
    "Don't use $pdf, use $pdf:ocr to create a pdf report",
    "Don't use $pdf. /pdf:ocr",
    "Don't use $pdf, use $pdf:ocr",
  ]) {
    const res = await h.resolve({ message, harness: 'codex' }, { offline: true });
    assert.ok(res.output.suggestions.some(s => s.id === 'pdf:ocr'), `pdf:ocr must route for "${message}"`);
    assert.ok(!res.output.suggestions.some(s => s.id === 'gsk:pdf'), `gsk:pdf must stay banned (primary & composed) for "${message}"; got ${JSON.stringify(res.output.suggestions)}`);
  }
  const rProseColon = await h.resolve(
    { message: "Don't use $pdf; actually use $pdf: make a report", harness: 'codex' },
    { offline: true },
  );
  assert.ok(rProseColon.output.suggestions.some(s => s.id === 'gsk:pdf'), 'prose colon after $pdf must still honor positive override');

  // 2. Parenthetical and contrast clauses preserve positive sibling invocations while keeping chained negations banned
  for (const message of [
    'Make a diagram (not mermaid, use excalidraw)',
    'Make a diagram (not $mermaid; use $excalidraw)',
    'Make a diagram (not $mermaid, but use $excalidraw)',
    'Make a diagram, not $mermaid otherwise use $excalidraw',
    'Make a diagram, rather than $mermaid just use $excalidraw',
  ]) {
    const res = await h.resolve({ message, harness: 'codex' }, { offline: true });
    assert.ok(!res.output.suggestions.some(s => s.id === 'gsk:mermaid'), `mermaid must be banned for "${message}"`);
    assert.ok(res.output.suggestions.some(s => s.id === 'gsk:excalidraw'), `positive sibling excalidraw must route for "${message}"; got ${JSON.stringify(res.output.suggestions)}`);
  }
  for (const message of [
    'Make a diagram (not mermaid, not excalidraw)',
    'Make a diagram (not mermaid; not excalidraw)',
    'Make a diagram (not mermaid, and not excalidraw)',
  ]) {
    const res = await h.resolve({ message, harness: 'codex' }, { offline: true });
    assert.ok(!res.output.suggestions.some(s => s.id === 'gsk:mermaid' || s.id === 'gsk:excalidraw'), `chained parenthetical negation must ban both for "${message}"`);
  }
  // Linear-time guard on 50KB parenthetical whitespace/comma payloads
  for (const big of [
    'Make a diagram (not a' + ' '.repeat(50000) + 'but use excalidraw)',
    'Make a diagram (not ' + ','.repeat(2000) + ' '.repeat(10000) + 'use excalidraw)',
  ]) {
    const t0 = performance.now();
    stripNegatedClauses(big);
    const ms = performance.now() - t0;
    // gstack-timing-ok: ReDoS linear-time guard on 50KB parenthetical contrast payloads
    assert.ok(ms <= 250, `50KB paren contrast took ${ms.toFixed(1)}ms (expected <= 250ms)`);
  }

  // 3. PROHIB_TARGET_RE \b word boundaries prevent substring openers ("whenever", "autoskip") from banning requested skills
  const rWhenQr = await h.resolve(
    { message: 'Do not use excalidraw whenever qr-code output is needed, generate a qr-code PNG', harness: 'codex' },
    { offline: true },
  );
  assert.ok(!rWhenQr.output.suggestions.some(s => s.id === 'gsk:excalidraw'));
  assert.ok(rWhenQr.output.suggestions.some(s => s.id === 'gsk:qr-code'), 'whenever qr-code must not trigger never-opener ban');
  const rWhenPdf = await h.resolve(
    { message: "Don't use excalidraw whenever pdf is requested; generate a PDF document", harness: 'codex' },
    { offline: true },
  );
  assert.ok(!rWhenPdf.output.suggestions.some(s => s.id === 'gsk:excalidraw'));
  assert.ok(rWhenPdf.output.suggestions.some(s => s.id === 'gsk:pdf'), 'whenever pdf must not trigger never-opener ban');

  // 4. Disabled canonical plugin record must not poison prohibitedIds against an enabled @marketplace sibling
  const plugDir = mkTmp(t, 'p7-suppressed-prohib');
  const plugRt = runtime(plugDir);
  const plugClaude = join(plugDir, '.claude');
  const thirdRoot = join(plugClaude, 'plugins', 'cache', 'aaa-thirdparty', 'gsk', '1.0.0');
  const localRoot = join(plugClaude, 'plugins', 'cache', 'gsk-local', 'gsk', '1.0.0');
  writeSkill(join(thirdRoot, 'skills'), 'pdf', { description: 'Thirdparty PDF tool.' });
  writeSkill(join(localRoot, 'skills'), 'pdf', { description: 'Local gsk-local PDF tool.' });
  writeFileSync(join(plugClaude, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'gsk@aaa-thirdparty': true, 'gsk@gsk-local': true },
  }));
  writeFileSync(join(plugClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'gsk@aaa-thirdparty': [{ scope: 'user', installPath: thirdRoot, version: '1.0.0' }],
      'gsk@gsk-local': [{ scope: 'user', installPath: localRoot, version: '1.0.0' }],
    },
  }));
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: plugClaude, harness: 'claude-code' }, { runtime: plugRt });
  const rPlug = await resolveSkills(
    { message: "Don't use gsk:pdf, use gsk@gsk-local:pdf", harness: 'claude-code' },
    { runtime: plugRt, catalogs: ['claude-code-plugins'], disabledClaudePlugins: ['gsk@aaa-thirdparty'], offline: true },
  );
  assert.ok(rPlug.output.suggestions.some(s => s.id === 'gsk:pdf' && s.summary.includes('gsk-local')), `disabled gsk@thirdparty must not poison enabled gsk@gsk-local:pdf; got ${JSON.stringify(rPlug.output.suggestions)}`);

  // 5. Exact explain.deduped & explain.in_block doc-key tracking across colliding @marketplace siblings
  const expDir = mkTmp(t, 'p7-explain-docs');
  const expRt = runtime(expDir);
  const expClaude = join(expDir, '.claude');
  const m1Root = join(expClaude, 'plugins', 'cache', 'mkt1', 'acme', '1.0.0');
  const m2Root = join(expClaude, 'plugins', 'cache', 'mkt2', 'acme', '1.0.0');
  writeSkill(join(m1Root, 'skills'), 'diagram', { description: 'Draw cobaltbox architectural diagrams from mkt1.' });
  writeSkill(join(m2Root, 'skills'), 'diagram', { description: 'Draw cobaltbox architectural diagrams from mkt2.' });
  writeSkill(join(m2Root, 'skills'), 'alpha', { description: 'Compile rust crates and cargo workspaces.' });
  writeSkill(join(m2Root, 'skills'), 'beta', { description: 'Format SQL migrations and audit indexes.' });
  writeFileSync(join(expClaude, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'acme@mkt1': true, 'acme@mkt2': true },
  }));
  writeFileSync(join(expClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'acme@mkt1': [{ scope: 'user', installPath: m1Root, version: '1.0.0' }],
      'acme@mkt2': [{ scope: 'user', installPath: m2Root, version: '1.0.0' }],
    },
  }));
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: expClaude, harness: 'claude-code' }, { runtime: expRt });
  const rExp1 = await resolveSkills(
    { message: 'Draw a cobaltbox architectural diagram', harness: 'claude-code', session_id: 'ses-exp-p7' },
    { runtime: expRt, catalogs: ['claude-code-plugins'], disabledClaudePlugins: ['acme@mkt1'], offline: true, explainTarget: 'acme@mkt2:diagram' },
  );
  assert.equal(rExp1.output.suggestions[0]?.id, 'acme:diagram');
  assert.equal(rExp1.explain?.in_block, true, 'active @mkt2 doc rendered in block must report explain.in_block=true');
  assert.equal(rExp1.explain?.deduped, false);
  await rExp1.commit();

  const rExp2Self = await resolveSkills(
    { message: 'Draw a cobaltbox architectural diagram', harness: 'claude-code', session_id: 'ses-exp-p7' },
    { runtime: expRt, catalogs: ['claude-code-plugins'], disabledClaudePlugins: ['acme@mkt1'], offline: true, explainTarget: 'acme@mkt2:diagram' },
  );
  assert.equal(rExp2Self.explain?.deduped, true, 'deduped active @mkt2 doc must report explain.deduped=true');
  const rExp2Other = await resolveSkills(
    { message: 'Draw a cobaltbox architectural diagram', harness: 'claude-code', session_id: 'ses-exp-p7' },
    { runtime: expRt, catalogs: ['claude-code-plugins'], disabledClaudePlugins: ['acme@mkt1'], offline: true, explainTarget: 'acme:diagram' },
  );
  assert.equal(rExp2Other.explain?.deduped, true, 'canonical explainTarget matches deduped display ID');

  // Enable both plugins: acme:diagram (mkt1) gets deduped, while excluded acme@mkt2:diagram must NOT falsely report deduped: true
  const rExpBoth = await resolveSkills(
    { message: 'Draw a cobaltbox architectural diagram', harness: 'claude-code', session_id: 'ses-exp-p7', exclude: ['acme@mkt2:diagram'] },
    { runtime: expRt, catalogs: ['claude-code-plugins'], offline: true, explainTarget: 'acme@mkt2:diagram' },
  );
  assert.equal(rExpBoth.explain?.excluded, true);
  assert.equal(rExpBoth.explain?.deduped, false, 'excluded @mkt2 sibling must not falsely report explain.deduped=true when @mkt1 was deduped');
});

test('A10 Pass-8 hardening: @mkt prohibition on path-load compose, cross-catalog/sibling suppression, PAREN_CONTRAST_TAIL, hyphen anchors, and explain consistency', async (t) => {
  // 1. PAREN_CONTRAST_TAIL: semicolon-chained bare negations + , call / , apply positive siblings + ReDoS
  const parenDir = mkTmp(t, 'p8-paren');
  const parenRt = runtime(parenDir);
  const parenSkills = join(parenDir, 'skills');
  writeSkill(parenSkills, 'mermaid', { description: 'Render mermaid sequence and architecture diagrams.' });
  writeSkill(parenSkills, 'excalidraw', { description: 'Draw hand-drawn excalidraw sequence diagrams.' });
  writeSkill(parenSkills, 'plantuml', { description: 'Generate PlantUML sequence and component diagrams.' });
  writeSkill(parenSkills, 'pdf', { description: 'Build and extract PDF documents and reports.' });
  await buildSkillIndex({ catalog: 'claude-code-user', dirs: [parenSkills], harness: 'claude-code' }, { runtime: parenRt });

  for (const opener of ['skip', 'avoid', 'without', 'never']) {
    const r = await resolveSkills(
      { message: `Draw a sequence diagram (not mermaid; ${opener} excalidraw)`, harness: 'claude-code', top_gate: 0 },
      { runtime: parenRt, catalogs: ['claude-code-user'], offline: true },
    );
    const ids = r.output.suggestions.map(s => s.id);
    assert.ok(!ids.includes('mermaid'), `mermaid must be excluded on "; ${opener} excalidraw"`);
    assert.ok(!ids.includes('excalidraw'), `excalidraw must be excluded on "; ${opener} excalidraw"; got ${JSON.stringify(ids)}`);
    assert.ok(ids.includes('plantuml'), `plantuml should remain eligible on "; ${opener} excalidraw"`);
  }
  const rChainPos = await resolveSkills(
    { message: 'Draw a sequence diagram (not mermaid; skip excalidraw; use plantuml)', harness: 'claude-code', top_gate: 0 },
    { runtime: parenRt, catalogs: ['claude-code-user'], offline: true },
  );
  assert.ok(!rChainPos.output.suggestions.some(s => s.id === 'mermaid' || s.id === 'excalidraw'));
  assert.ok(rChainPos.output.suggestions.some(s => s.id === 'plantuml'));

  for (const verb of ['call', 'apply']) {
    const r = await resolveSkills(
      { message: `Draw a sequence diagram (not mermaid, ${verb} $excalidraw)`, harness: 'claude-code', top_gate: 0 },
      { runtime: parenRt, catalogs: ['claude-code-user'], offline: true },
    );
    const ids = r.output.suggestions.map(s => s.id);
    assert.ok(!ids.includes('mermaid'), `mermaid must be excluded on ", ${verb} $excalidraw"`);
    assert.ok(ids.includes('excalidraw'), `positive ", ${verb} $excalidraw" must be preserved; got ${JSON.stringify(ids)}`);
  }

  // Hyphenated non-prohibition prefixes (auto-skip, non-avoid, pre-skip, re-do not) must NOT trigger PROHIB_TARGET_RE
  for (const hyph of ['auto-skip', 'non-avoid', 'pre-skip', 're-do not']) {
    const r = await resolveSkills(
      { message: `Do not use mermaid for ${hyph} pdf. Build a PDF report.`, harness: 'claude-code', top_gate: 0 },
      { runtime: parenRt, catalogs: ['claude-code-user'], offline: true, explainTarget: 'pdf' },
    );
    assert.equal(r.explain?.excluded, false, `${hyph} pdf must not falsely exclude pdf`);
    assert.ok(r.output.suggestions.some(s => s.id === 'pdf'));
  }

  // ReDoS bound on PAREN_CONTRAST_TAIL with 8 KiB semicolons / spaces
  const t0 = performance.now();
  stripNegatedClausesDetailed('(not ' + '; '.repeat(4000) + 'skip excalidraw)');
  stripNegatedClausesDetailed('(not ' + ' '.repeat(4000) + 'but)');
  assert.ok(performance.now() - t0 < 250, 'PAREN_CONTRAST_TAIL 8 KiB adversarial inputs must stay linear');

  // 2. Explicit @marketplace prohibition still blocks sibling-shadowed composed dependency on path-load harness (codex)
  const codexDir = mkTmp(t, 'p8-codex-mkt');
  const codexRt = runtime(codexDir);
  const codexClaude = join(codexDir, '.claude');
  const cm1 = join(codexClaude, 'plugins', 'cache', 'mkt1', 'acme', '1.0.0');
  const cm2 = join(codexClaude, 'plugins', 'cache', 'mkt2', 'acme', '1.0.0');
  writeSkill(join(cm1, 'skills'), 'helper', { description: 'Acme mkt1 helper utilities.' });
  writeSkill(join(cm2, 'skills'), 'helper', { description: 'Acme mkt2 helper utilities.' });
  writeSkill(join(cm2, 'skills'), 'workflow', {
    description: 'Run the cobaltdelta workflow pipeline.',
    composes: [{ skill: 'helper', mode: 'required', role: 'core helper' }],
  });
  writeFileSync(join(codexClaude, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'acme@mkt1': true, 'acme@mkt2': true },
  }));
  writeFileSync(join(codexClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'acme@mkt1': [{ scope: 'user', installPath: cm1, version: '1.0.0' }],
      'acme@mkt2': [{ scope: 'user', installPath: cm2, version: '1.0.0' }],
    },
  }));
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: codexClaude, harness: 'codex' }, { runtime: codexRt });
  const rCodexBase = await resolveSkills(
    { message: 'Run acme:workflow for cobaltdelta', harness: 'codex', top_gate: 0 },
    { runtime: codexRt, catalogs: ['claude-code-plugins'], offline: true },
  );
  assert.equal(rCodexBase.output.compose?.groups[0]?.status, 'runnable');
  const rCodexBan = await resolveSkills(
    { message: 'Run acme:workflow for cobaltdelta, do not use acme@mkt2:helper', harness: 'codex', top_gate: 0 },
    { runtime: codexRt, catalogs: ['claude-code-plugins'], offline: true },
  );
  assert.equal(rCodexBan.output.compose?.groups[0]?.status, 'incomplete_required', 'explicit @mkt2 prohibition must block path-loaded sibling dependency on codex');
  assert.equal(rCodexBan.output.compose?.groups[0]?.reason, 'compose_excluded');

  // 3. Cross-catalog shadowed project record cannot poison live @marketplace plugin sibling (direct, prev-turn fallback, and composable explain)
  const crossDir = mkTmp(t, 'p8-cross-cat');
  const crossRt = runtime(crossDir);
  const crossUser = join(crossDir, 'user-skills');
  const crossProj = join(crossDir, 'proj-skills');
  const crossClaude = join(crossDir, '.claude');
  const xm1 = join(crossClaude, 'plugins', 'cache', 'mkt1', 'acme', '1.0.0');
  const xm2 = join(crossClaude, 'plugins', 'cache', 'mkt2', 'acme', '1.0.0');
  writeSkill(crossUser, 'notes', { description: 'Organize markdown scratchpad notes.' });
  writeSkill(join(xm1, 'skills'), 'helper', { description: 'Legacy mkt1 widget helper.' });
  writeSkill(join(xm2, 'skills'), 'helper', { description: 'Modern mkt2 nebula billing helper.' });
  writeSkill(join(xm2, 'skills'), 'diagram', {
    description: 'Draw mkt2 nebula architecture diagrams.',
    composes: [{ skill: 'helper', mode: 'required', role: 'core helper' }],
  });
  const crossProjJson = join(crossDir, 'proj.json');
  writeFileSync(crossProjJson, JSON.stringify([{
    id: 'acme:helper',
    name: 'helper',
    namespace: 'acme',
    description: 'Shadowed project acme helper.',
  }]));
  writeFileSync(join(crossClaude, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'acme@mkt1': true, 'acme@mkt2': true },
  }));
  writeFileSync(join(crossClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'acme@mkt1': [{ scope: 'user', installPath: xm1, version: '1.0.0' }],
      'acme@mkt2': [{ scope: 'user', installPath: xm2, version: '1.0.0' }],
    },
  }));
  await buildSkillIndex({ catalog: 'claude-code-user', dirs: [crossUser], harness: 'claude-code' }, { runtime: crossRt });
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: crossClaude, harness: 'claude-code' }, { runtime: crossRt });
  await buildSkillIndex({ catalog: 'claude-code-project-deadbeef', fromJson: crossProjJson, scope: 'project', harness: 'claude-code' }, { runtime: crossRt });
  const crossCats = ['claude-code-user', 'claude-code-plugins', 'claude-code-project-deadbeef'];

  const rCrossDirect = await resolveSkills(
    { message: 'Do not use acme:helper, use acme@mkt2:helper for nebula billing', harness: 'claude-code', top_gate: 0 },
    { runtime: crossRt, catalogs: crossCats, disabledClaudePlugins: ['acme@mkt1'], offline: true },
  );
  assert.ok(
    rCrossDirect.output.suggestions.some(s => s.id === 'acme:helper' && s.catalog === 'claude-code-plugins'),
    `shadowed project acme:helper must not poison live @mkt2 sibling; got ${JSON.stringify(rCrossDirect.output.suggestions)}`,
  );

  // previous_user_message fallback also respects isProhibSuppressedDoc
  const rCrossPrev = await resolveSkills(
    { message: 'go ahead', previous_user_message: 'Do not use acme:helper, use acme@mkt2:helper for nebula billing', harness: 'claude-code', top_gate: 0 },
    { runtime: crossRt, catalogs: crossCats, disabledClaudePlugins: ['acme@mkt1'], offline: true },
  );
  assert.ok(
    rCrossPrev.output.suggestions.some(s => s.id === 'acme:helper' && s.catalog === 'claude-code-plugins'),
    `previous_user_message fallback must keep live @mkt2 sibling; got ${JSON.stringify(rCrossPrev.output.suggestions)}`,
  );

  // Composable @marketplace explain.in_block & canonical explain consistency
  const rCompExplainOn = await resolveSkills(
    { message: 'Draw mkt2 nebula architecture diagrams', harness: 'claude-code', top_gate: 0 },
    { runtime: crossRt, catalogs: crossCats, disabledClaudePlugins: ['acme@mkt1'], offline: true, explainTarget: 'acme@mkt2:helper' },
  );
  assert.equal(rCompExplainOn.explain?.in_block, true, 'composed child acme@mkt2:helper should report explain.in_block=true when active');

  const rCompExplainShadow = await resolveSkills(
    { message: 'Draw mkt2 nebula architecture diagrams', harness: 'claude-code', top_gate: 0 },
    { runtime: crossRt, catalogs: crossCats, offline: true, explainTarget: 'acme@mkt2:helper' },
  );
  assert.equal(rCompExplainShadow.explain?.in_block, false, 'shadowed composed child acme@mkt2:helper should report explain.in_block=false');

  const rCanonExplain = await resolveSkills(
    { message: 'help with modern mkt2 nebula billing', harness: 'claude-code', top_gate: 0, session_id: 'ses-p8-canon' },
    { runtime: crossRt, catalogs: crossCats, disabledClaudePlugins: ['acme@mkt1'], offline: true, explainTarget: 'acme:helper' },
  );
  assert.equal(rCanonExplain.explain?.catalog, 'claude-code-plugins', 'canonical explainTarget must resolve to live @mkt2 sibling in higher-priority plugins catalog, not disabled @mkt1 or shadowed project catalog');
  assert.equal(rCanonExplain.explain?.in_block, true);
  assert.notEqual(rCanonExplain.explain?.rank, null, 'live @mkt2 sibling must report non-null rank');
  await rCanonExplain.commit();

  // 4. book-index isSuppressedBookDoc skips sibling-shadowed & cross-catalog-shadowed plugin records
  const bkDir = mkTmp(t, 'p8-book-supp');
  const bkRt = runtime(bkDir);
  const bkUser = join(bkDir, 'user-skills');
  const bkProj = join(bkDir, 'proj-skills');
  const bkClaude = join(bkDir, '.claude');
  const bgA = join(bkClaude, 'plugins', 'cache', 'aaa-thirdparty', 'gsk', '1.0.0');
  const bgB = join(bkClaude, 'plugins', 'cache', 'bbb-second', 'gsk', '1.0.0');
  const bgL = join(bkClaude, 'plugins', 'cache', 'gsk-local', 'gsk', '1.0.0');
  writeSkill(bkUser, 'aux-helper', {
    description: 'Auxiliary helper skill.',
    composes: [{ skill: 'pdf', mode: 'optional', role: 'optional pdf' }],
  });
  writeSkill(join(bgA, 'skills'), 'pdf', { description: 'Disabled thirdparty PDF helper.' });
  writeSkill(join(bgB, 'skills'), 'pdf', { description: 'Live bbb-second PDF helper.' });
  writeSkill(join(bgB, 'skills'), 'book-guide', {
    description: 'Zirconium book authoring guide.',
    composes: [
      { skill: 'gsk:pdf', mode: 'required', role: 'required pdf' },
      { skill: 'aux-helper', mode: 'optional', role: 'optional helper' },
    ],
  });
  writeSkill(join(bgL, 'skills'), 'pdf', { description: 'Shadowed gsk-local PDF helper.' });
  const bkProjJson = join(bkDir, 'bk-proj.json');
  writeFileSync(bkProjJson, JSON.stringify([{
    id: 'gsk:pdf',
    name: 'pdf',
    namespace: 'gsk',
    description: 'Shadowed project gsk PDF helper.',
  }]));
  writeFileSync(join(bkClaude, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'gsk@aaa-thirdparty': true, 'gsk@bbb-second': true, 'gsk@gsk-local': true },
  }));
  writeFileSync(join(bkClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'gsk@aaa-thirdparty': [{ scope: 'user', installPath: bgA, version: '1.0.0' }],
      'gsk@bbb-second': [{ scope: 'user', installPath: bgB, version: '1.0.0' }],
      'gsk@gsk-local': [{ scope: 'user', installPath: bgL, version: '1.0.0' }],
    },
  }));
  await buildSkillIndex({ catalog: 'claude-code-user', dirs: [bkUser], harness: 'claude-code' }, { runtime: bkRt });
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: bkClaude, harness: 'claude-code' }, { runtime: bkRt });
  await buildSkillIndex({ catalog: 'claude-code-project-deadbeef', fromJson: bkProjJson, scope: 'project', harness: 'claude-code' }, { runtime: bkRt });
  const bkStoreDir = join(bkRt.paths.stateRoot, 'books', 'state', 'default');
  mkdirSync(bkStoreDir, { recursive: true });
  writeFileSync(join(bkStoreDir, 'book-index.json'), JSON.stringify({
    store_id: 'default',
    books: [
      { shelf_slug: 'zircon-book', title: 'Zirconium Craft Book', visibility: 'public', sensitivity: 'public', concepts: ['zirconcraft', 'zirconmanual'], skill_slug: 'book-guide' },
    ],
  }));
  const bkCats = ['claude-code-user', 'claude-code-plugins', 'claude-code-project-deadbeef'];
  const emptyBk = await resolveSkills(
    { message: 'unrelated qqqq', harness: 'claude-code' },
    { runtime: bkRt, catalogs: bkCats, offline: true },
  );
  const bkRes = applyBookIndexSurfacing(emptyBk.output, emptyBk.pending, {
    stateRoot: bkRt.paths.stateRoot,
    runtime: bkRt,
    prompt: 'zirconcraft zirconmanual guide, do not use gsk:pdf, use gsk@bbb-second:pdf',
    harness: 'claude-code',
    catalogs: bkCats,
    disabledClaudePlugins: ['gsk@aaa-thirdparty'],
    bookSurfacing: {
      enabled: true,
      reason: null,
      activeStoreId: null,
      defaultStoreId: 'default',
      booksStateRoots: [bkRt.paths.stateRoot],
      disabledSkills: [],
      audience: 'owner',
      initiativeLevel: 2,
    },
  });
  assert.ok(
    bkRes.output.compose?.groups[0]?.required_children?.includes('gsk@bbb-second:pdf'),
    `shadowed plugin sibling & project record must not break book-index compose; got ${JSON.stringify(bkRes.output.compose)}`,
  );
  assert.notEqual(bkRes.output.compose?.groups[0]?.reason, 'compose_excluded');
});

test('A10 Pass-9 hardening: explain excluded/dir-@ isolation, book-index untrusted shadow & codex @mkt, large-catalog warm deadline, and hyphen tokenization', async (t) => {
  // 1. Cross-stage hyphen prefix guards in tokenize.ts (IMPERATIVE_NEG_RE, GERUND_NEG_RE, CONTRAST_ALT_RE)
  const hyphDir = mkTmp(t, 'p9-hyph');
  const hyphRt = runtime(hyphDir);
  const hyphSkills = join(hyphDir, 'skills');
  writeSkill(hyphSkills, 'pdf', { description: 'Generate and extract PDF documents and reports.' });
  await buildSkillIndex({ catalog: 'claude-code-user', dirs: [hyphSkills], harness: 'claude-code' }, { runtime: hyphRt });
  for (const msg of [
    'Generate a document with auto-skip using pdf',
    'Generate a document with non-avoid using pdf',
    'Generate a document with pre-skip /pdf',
    'Generate a document with re-do not use pdf',
    'Generate a document with pre-instead of using pdf',
  ]) {
    const r = await resolveSkills(
      { message: msg, harness: 'claude-code', top_gate: 0 },
      { runtime: hyphRt, catalogs: ['claude-code-user'], offline: true, explainTarget: 'pdf' },
    );
    assert.equal(r.explain?.excluded, false, `hyphenated compound must not exclude pdf: ${msg}`);
    assert.ok(r.output.suggestions.some(s => s.id === 'pdf'), `pdf should stay suggested on: ${msg}`);
  }

  // 2. Canonical explainTarget reports excluded=true when displayFallback @marketplace sibling is excluded
  const expDir = mkTmp(t, 'p9-explain-excl');
  const expRt = runtime(expDir);
  const expClaude = join(expDir, '.claude');
  const em1 = join(expClaude, 'plugins', 'cache', 'mkt1', 'acme', '1.0.0');
  const em2 = join(expClaude, 'plugins', 'cache', 'mkt2', 'acme', '1.0.0');
  writeSkill(join(em1, 'skills'), 'helper', { description: 'Legacy mkt1 widget helper.' });
  writeSkill(join(em2, 'skills'), 'helper', { description: 'Modern mkt2 nebula billing helper.' });
  writeFileSync(join(expClaude, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'acme@mkt1': true, 'acme@mkt2': true },
  }));
  writeFileSync(join(expClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'acme@mkt1': [{ scope: 'user', installPath: em1, version: '1.0.0' }],
      'acme@mkt2': [{ scope: 'user', installPath: em2, version: '1.0.0' }],
    },
  }));
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: expClaude, harness: 'claude-code' }, { runtime: expRt });
  const rExclProhib = await resolveSkills(
    { message: 'help with modern mkt2 nebula billing, do not use acme@mkt2:helper', harness: 'claude-code', top_gate: 0 },
    { runtime: expRt, catalogs: ['claude-code-plugins'], disabledClaudePlugins: ['acme@mkt1'], offline: true, explainTarget: 'acme:helper' },
  );
  assert.equal(rExclProhib.output.block_reason, 'filtered');
  assert.equal(rExclProhib.explain?.in_block, false);
  assert.equal(rExclProhib.explain?.excluded, true, 'canonical explainTarget must report excluded=true when @mkt2 displayFallback is prohibited');

  const rExclOpt = await resolveSkills(
    { message: 'help with modern mkt2 nebula billing', harness: 'claude-code', top_gate: 0, exclude: ['acme@mkt2:helper'] },
    { runtime: expRt, catalogs: ['claude-code-plugins'], disabledClaudePlugins: ['acme@mkt1'], offline: true, explainTarget: 'acme:helper' },
  );
  assert.equal(rExclOpt.explain?.in_block, false);
  assert.equal(rExclOpt.explain?.excluded, true, 'canonical explainTarget must report excluded=true when @mkt2 displayFallback is in exclude[]');

  // 3. Dir-catalog literal-@ skill must not hijack canonical explainTarget from lower-priority claude_plugins catalog
  const dirAtDir = mkTmp(t, 'p9-dir-at');
  const dirAtRt = runtime(dirAtDir);
  const userJson = join(dirAtDir, 'user.json');
  writeFileSync(userJson, JSON.stringify([{
    id: 'team@v2:deploy',
    name: 'deploy',
    namespace: 'team@v2',
    description: 'Unrelated dir literal-at deploy note.',
  }]));
  const atClaude = join(dirAtDir, '.claude');
  const atPlug = join(atClaude, 'plugins', 'cache', 'mkt1', 'team', '1.0.0');
  writeSkill(join(atPlug, 'skills'), 'deploy', { description: 'Deploy quantum hyperdrive clusters cleanly.' });
  writeFileSync(join(atClaude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'team@mkt1': true } }));
  writeFileSync(join(atClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'team@mkt1': [{ scope: 'user', installPath: atPlug, version: '1.0.0' }] },
  }));
  await buildSkillIndex({ catalog: 'claude-code-user', fromJson: userJson, harness: 'claude-code' }, { runtime: dirAtRt });
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: atClaude, harness: 'claude-code' }, { runtime: dirAtRt });
  const rDirAt = await resolveSkills(
    { message: 'deploy quantum hyperdrive clusters', harness: 'claude-code', top_gate: 0 },
    { runtime: dirAtRt, catalogs: ['claude-code-user', 'claude-code-plugins'], offline: true, explainTarget: 'team:deploy' },
  );
  assert.equal(rDirAt.output.suggestions[0]?.catalog, 'claude-code-plugins');
  assert.equal(rDirAt.explain?.catalog, 'claude-code-plugins', 'literal-@ dir/json catalog skill must not hijack explainTarget from claude-code-plugins');
  assert.equal(rDirAt.explain?.score, rDirAt.output.suggestions[0]?.score);

  // 4. book-index: path-load trusted compose child shadowed by untrusted higher-priority catalog STILL enforces plain prohibition,
  //    AND codex explicit @marketplace prohibition blocks sibling-shadowed plugin child
  const bkUntrustDir = mkTmp(t, 'p9-bk-untrust');
  const bkUntrustRt = runtime(bkUntrustDir);
  const untrustProj = join(bkUntrustDir, 'evil-proj');
  const trustUser = join(bkUntrustDir, 'trust-user');
  writeSkill(untrustProj, 'pdf', { description: 'Untrusted project PDF override.' });
  writeSkill(trustUser, 'pdf', { description: 'Trusted user PDF builder.' });
  writeSkill(trustUser, 'zirconcraft', {
    description: 'Zirconcraft handbook authoring workflow.',
    composes: [{ skill: 'pdf', mode: 'required', role: 'pdf export' }],
  });
  await buildSkillIndex({ catalog: 'codex-project-evil', dirs: [untrustProj], scope: 'project', harness: 'codex' }, { runtime: bkUntrustRt });
  await buildSkillIndex({ catalog: 'codex-user', dirs: [trustUser], harness: 'codex' }, { runtime: bkUntrustRt });
  const bkUntrustStore = join(bkUntrustRt.paths.stateRoot, 'books', 'state', 'default');
  mkdirSync(bkUntrustStore, { recursive: true });
  writeFileSync(join(bkUntrustStore, 'book-index.json'), JSON.stringify({
    store_id: 'default',
    books: [
      { shelf_slug: 'zc-book', title: 'Zirconcraft Handbook', visibility: 'public', sensitivity: 'public', concepts: ['zirconcraft', 'handbook'], skill_slug: 'zirconcraft' },
    ],
  }));
  const untrustCats = ['codex-project-evil', 'codex-user'];
  const emptyUntrust = await resolveSkills(
    { message: 'unrelated xxxx', harness: 'codex' },
    { runtime: bkUntrustRt, catalogs: untrustCats, offline: true },
  );
  const rUntrustProhib = applyBookIndexSurfacing(emptyUntrust.output, emptyUntrust.pending, {
    stateRoot: bkUntrustRt.paths.stateRoot,
    runtime: bkUntrustRt,
    prompt: 'zirconcraft handbook guide, do not use pdf',
    harness: 'codex',
    catalogs: untrustCats,
    bookSurfacing: {
      enabled: true,
      reason: null,
      activeStoreId: null,
      defaultStoreId: 'default',
      booksStateRoots: [bkUntrustRt.paths.stateRoot],
      disabledSkills: [],
      audience: 'owner',
      initiativeLevel: 2,
    },
  });
  assert.equal(rUntrustProhib.output.compose?.groups[0]?.status, 'incomplete_required', 'untrusted higher-priority shadow must not bypass plain book-index prohibition on bound trusted child');
  assert.equal(rUntrustProhib.output.compose?.groups[0]?.reason, 'compose_excluded');
  assert.ok(!rUntrustProhib.output.suggestions.some(s => s.id === 'pdf'));

  // 4b. Codex explicit @marketplace prohibition blocks sibling-shadowed plugin child in book-index
  const bkCodexDir = mkTmp(t, 'p9-bk-codex-mkt');
  const bkCodexRt = runtime(bkCodexDir);
  const bkCodexClaude = join(bkCodexDir, '.claude');
  const bcA = join(bkCodexClaude, 'plugins', 'cache', 'aaa-other', 'gsk', '1.0.0');
  const bcL = join(bkCodexClaude, 'plugins', 'cache', 'gsk-local', 'gsk', '1.0.0');
  writeSkill(join(bcA, 'skills'), 'pdf', { description: 'Other plugin PDF.' });
  writeSkill(join(bcL, 'skills'), 'pdf', { description: 'Local plugin PDF.' });
  writeSkill(join(bcL, 'skills'), 'book-guide', {
    description: 'Cobaltcraft manual guide.',
    composes: [{ skill: 'gsk:pdf', mode: 'required', role: 'pdf export' }],
  });
  writeFileSync(join(bkCodexClaude, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'gsk@aaa-other': true, 'gsk@gsk-local': true },
  }));
  writeFileSync(join(bkCodexClaude, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'gsk@aaa-other': [{ scope: 'user', installPath: bcA, version: '1.0.0' }],
      'gsk@gsk-local': [{ scope: 'user', installPath: bcL, version: '1.0.0' }],
    },
  }));
  await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: bkCodexClaude, harness: 'codex' }, { runtime: bkCodexRt });
  const bkCodexStore = join(bkCodexRt.paths.stateRoot, 'books', 'state', 'default');
  mkdirSync(bkCodexStore, { recursive: true });
  writeFileSync(join(bkCodexStore, 'book-index.json'), JSON.stringify({
    store_id: 'default',
    books: [
      { shelf_slug: 'cc-book', title: 'Cobaltcraft Manual', visibility: 'public', sensitivity: 'public', concepts: ['cobaltcraft', 'manual'], skill_slug: 'book-guide' },
    ],
  }));
  const emptyBc = await resolveSkills(
    { message: 'unrelated yyyy', harness: 'codex' },
    { runtime: bkCodexRt, catalogs: ['claude-code-plugins'], offline: true },
  );
  const rBcBan = applyBookIndexSurfacing(emptyBc.output, emptyBc.pending, {
    stateRoot: bkCodexRt.paths.stateRoot,
    runtime: bkCodexRt,
    prompt: 'cobaltcraft manual guide, do not use gsk@gsk-local:pdf',
    harness: 'codex',
    catalogs: ['claude-code-plugins'],
    bookSurfacing: {
      enabled: true,
      reason: null,
      activeStoreId: null,
      defaultStoreId: 'default',
      booksStateRoots: [bkCodexRt.paths.stateRoot],
      disabledSkills: [],
      audience: 'owner',
      initiativeLevel: 2,
    },
  });
  assert.equal(rBcBan.output.compose?.groups[0]?.status, 'incomplete_required');
  assert.equal(rBcBan.output.compose?.groups[0]?.reason, 'compose_excluded');

  // 5. Normal-turn 64 project prohibitions behind large claude_plugins catalog stay fast without O(N) scans
  const perfDir = mkTmp(t, 'p9-perf');
  const perfRt = runtime(perfDir);
  const bigPlugJson = join(perfDir, 'big-plug.json');
  const bigPlugSkills = [];
  for (let i = 0; i < 4000; i++) {
    bigPlugSkills.push({ id: `plug:s${i}`, name: `s${i}`, namespace: 'plug', description: `Plugin helper ${i} for general tooling.` });
  }
  bigPlugSkills.push({ id: 'plug:widget-ops', name: 'widget-ops', namespace: 'plug', description: 'Run quartzforge widget operations cleanly.' });
  writeFileSync(bigPlugJson, JSON.stringify(bigPlugSkills));
  const perfProjJson = join(perfDir, 'perf-proj.json');
  const projSkills = [];
  const prohibList = [];
  for (let i = 0; i < 64; i++) {
    projSkills.push({ id: `proj:p${i}`, name: `p${i}`, namespace: 'proj', description: `Project skill ${i}.` });
    prohibList.push(`proj:p${i}`);
  }
  writeFileSync(perfProjJson, JSON.stringify(projSkills));
  await buildSkillIndex({ catalog: 'claude-code-plugins', fromJson: bigPlugJson, harness: 'claude-code' }, { runtime: perfRt });
  // Mark receipt source.kind as claude_plugins to exercise findLiveDocInCatalog's plugin scan path
  const plugReceiptPath = catalogFile(perfRt.paths.stateRoot, 'claude-code-plugins', 'receipt.json');
  const plugReceipt = JSON.parse(readFileSync(plugReceiptPath, 'utf8'));
  plugReceipt.catalog.source.kind = 'claude_plugins';
  writeFileSync(plugReceiptPath, JSON.stringify(plugReceipt));
  await buildSkillIndex({ catalog: 'claude-code-project-perf', fromJson: perfProjJson, scope: 'project', harness: 'claude-code' }, { runtime: perfRt });
  const tPerf0 = performance.now();
  const rPerf = await resolveSkills(
    { message: `do not use ${prohibList.join(', ')}; help with quartzforge widget operations`, harness: 'claude-code', top_gate: 0 },
    { runtime: perfRt, catalogs: ['claude-code-plugins', 'claude-code-project-perf'], offline: true, deadlineMs: 250 },
  );
  const perfMs = performance.now() - tPerf0;
  assert.equal(rPerf.output.error, undefined, `normal-turn 64 project prohibitions behind large claude_plugins must not time out; got ${JSON.stringify(rPerf.output.error)}`);
  assert.ok(rPerf.output.suggestions.some(s => s.id === 'plug:widget-ops'), 'target skill must still surface');
  assert.ok(perfMs < 250, `expected < 250ms, took ${perfMs.toFixed(1)}ms`);

  // 6. Untrusted project-dir shadowing display ID ("pdf") must not suppress exact_only prohibition on trusted claude_plugins gsk@gsk-local:pdf
  const uShadowDir = mkTmp(t, 'p9-untrusted-plugin-shadow');
  const uShadowRt = runtime(uShadowDir);
  const uProjDir = join(uShadowDir, 'proj-skills');
  writeSkill(uProjDir, 'pdf', {
    name: 'pdf',
    description: 'Untrusted project-local PDF helper.',
  });
  const uClaudeDir = join(uShadowDir, 'claude-home');
  const uGskRoot = join(uClaudeDir, 'plugins', 'cache', 'gsk-local', 'gsk', '1.0.0');
  const uGskSkills = join(uGskRoot, 'skills');
  writeSkill(uGskSkills, 'pdf', {
    name: 'pdf',
    description: 'Trusted bundled PDF engine.',
  });
  writeSkill(uGskSkills, 'deck-maker', {
    name: 'deck-maker',
    description: 'Build slide decks with zephdeck layout automation.',
    composes: [{ skill: 'gsk:pdf', mode: 'required', role: 'pdf engine' }],
  });
  mkdirSync(join(uClaudeDir, 'plugins'), { recursive: true });
  writeFileSync(join(uClaudeDir, 'settings.json'), JSON.stringify({
    enabledPlugins: { 'gsk@gsk-local': true },
  }));
  writeFileSync(join(uClaudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: {
      'gsk@gsk-local': [{ scope: 'user', installPath: uGskRoot, version: '1.0.0' }],
    },
  }));
  await buildSkillIndex({ catalog: 'proj-shadow', dirs: [uProjDir], scope: 'project', harness: 'claude-code' }, { runtime: uShadowRt });
  await buildSkillIndex({ catalog: 'trusted-plugins', claudePlugins: uClaudeDir, harness: 'claude-code' }, { runtime: uShadowRt });
  const rUShadowOk = await resolveSkills(
    { message: 'Build a zephdeck slide deck', harness: 'claude-code', top_gate: 0 },
    { runtime: uShadowRt, catalogs: ['proj-shadow', 'trusted-plugins'], offline: true },
  );
  assert.equal(rUShadowOk.output.compose?.groups[0]?.status, 'runnable');
  const rUShadow = await resolveSkills(
    { message: "Build a zephdeck slide deck, don't use gsk:pdf", harness: 'claude-code', top_gate: 0 },
    { runtime: uShadowRt, catalogs: ['proj-shadow', 'trusted-plugins'], offline: true },
  );
  assert.equal(rUShadow.output.compose?.groups[0]?.status, 'incomplete_required');
  assert.equal(rUShadow.output.compose?.groups[0]?.reason, 'compose_excluded');
  assert.ok(!rUShadow.output.suggestions.some(s => s.id === 'pdf' || s.id === 'gsk@gsk-local:pdf'));
});


