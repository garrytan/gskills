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
