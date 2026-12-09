import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  COMPOSE_CHECK_CODES,
  checkBodyDuplication,
  estimateBodyTokens,
  extractHeadings,
  loadSkillsFromDirs,
  matchesSectionAnchor,
  resolveTargetSlug,
  validateComposeDirs,
  validateComposeGraph,
} from '../../lib/compose-check.mjs';
import { testDir } from '../install/helpers.mjs';

const REPO = path.resolve(import.meta.dirname, '..', '..');
const FENCE = '```';

const makeSkill = (slug, fmExtra = '', body = '# ' + slug + '\n\nPerform the task cleanly.\n') => ({
  slug,
  path: 'skills/' + slug + '/SKILL.md',
  text: [
    '---',
    'name: ' + slug,
    'description: Synthetic skill ' + slug + ' for deterministic compose-check tests.',
    ...(fmExtra ? [fmExtra.trimEnd()] : []),
    '---',
    '',
    body,
  ].join('\n'),
});

describe('lib/compose-check.mjs — copyLib closure & fixtures', () => {
  test('has zero static imports from lib/install/*', () => {
    const src = fs.readFileSync(path.join(REPO, 'lib', 'compose-check.mjs'), 'utf8');
    expect(src).not.toMatch(/from\s+['"][^'"]*lib\/install|from\s+['"]\.\/install\//);
  });

  test('validates test/fixtures/composable/ pair cleanly and rejects malformed-parent', () => {
    const fxDir = path.join(REPO, 'test', 'fixtures', 'composable');
    const res = validateComposeDirs([fxDir], { rootDir: REPO });
    expect(res.ok).toBe(false);
    const parentFindings = res.findings.filter((f) => f.skill === 'spec-sheet-pdf-generator');
    expect(parentFindings).toEqual([]);
    const badFindings = res.findings.filter((f) => f.skill === 'malformed-parent');
    expect(badFindings.length).toBeGreaterThan(0);
    expect(badFindings.every((f) => f.code === 'composes/schema')).toBe(true);
    expect(res.graphs['spec-sheet-pdf-generator'].descendants.map((d) => d.slug)).toEqual(['open-drafting-standard']);
  });
});

describe('lib/compose-check.mjs — headings & section anchors', () => {
  test('matches §N, numeric, section-N, slug, and title anchors while ignoring fenced headings and §10 for §1', () => {
    const body = [
      '# Base Standard',
      '',
      '## §1 Projection Convention',
      'Always declare projection angle.',
      '',
      FENCE + 'markdown',
      '## §9 Fake Heading Inside Fence',
      FENCE,
      '',
      '## §10 Surface Finish',
      'Specify surface roughness.',
      '',
      '### 2. Scale and Units',
      'Use millimeters.',
      '',
    ].join('\n');
    const headings = extractHeadings(body);
    expect(headings.map((h) => h.text)).toEqual([
      'Base Standard',
      '§1 Projection Convention',
      '§10 Surface Finish',
      '2. Scale and Units',
    ]);
    expect(matchesSectionAnchor('§1', headings)).toBe(true);
    expect(matchesSectionAnchor('1', headings)).toBe(true);
    expect(matchesSectionAnchor('section-1', headings)).toBe(true);
    expect(matchesSectionAnchor('projection-convention', headings)).toBe(true);
    expect(matchesSectionAnchor('Projection Convention', headings)).toBe(true);
    expect(matchesSectionAnchor('§10', headings)).toBe(true);
    expect(matchesSectionAnchor('§2', headings)).toBe(true);
    expect(matchesSectionAnchor('scale-and-units', headings)).toBe(true);
    expect(matchesSectionAnchor('§9', headings)).toBe(false);
    expect(matchesSectionAnchor('§3', headings)).toBe(false);

    const onlyTen = extractHeadings('## §10 Surface Finish\n');
    expect(matchesSectionAnchor('§1', onlyTen)).toBe(false);
    expect(matchesSectionAnchor('§10', onlyTen)).toBe(true);
  });

  test('emits composes/section-missing when a declared section does not exist in target SKILL.md', () => {
    const base = makeSkill('base-std', 'mutating: false', '# Base\n\n## §1 Units\nUse mm.\n');
    const parent = makeSkill(
      'parent-wf',
      'mutating: false\ncomposes:\n  - skill: base-std\n    mode: required\n    sections:\n      - "§1"\n      - "§4"',
    );
    const res = validateComposeGraph([base, parent]);
    expect(res.ok).toBe(false);
    expect(res.findings.map((f) => f.code)).toEqual(['composes/section-missing']);
    expect(res.findings[0]).toMatchObject({ skill: 'parent-wf', child: 'base-std', section: '§4' });
  });
});

describe('lib/compose-check.mjs — DAG cycles, diamonds, and shortest-path requiredness', () => {
  test('catches self-loops, 2-cycles, reachable cycles under targetSlugs, and cross-edge cycles without false positives on diamonds', () => {
    const selfRes = validateComposeGraph([makeSkill('self-a', 'composes:\n  - self-a')]);
    expect(selfRes.findings.some((f) => f.code === 'composes/cycle' && f.actual === 'self-a -> self-a')).toBe(true);

    const twoRes = validateComposeGraph([
      makeSkill('a', 'composes:\n  - b'),
      makeSkill('b', 'composes:\n  - a'),
    ]);
    expect(twoRes.findings.some((f) => f.code === 'composes/cycle')).toBe(true);

    // Cross-edge cycle: A->B, A->C, B->D, D->C, C->B
    const crossRes = validateComposeGraph([
      makeSkill('a', 'composes:\n  - b\n  - c'),
      makeSkill('b', 'composes:\n  - d'),
      makeSkill('c', 'composes:\n  - b'),
      makeSkill('d', 'composes:\n  - c'),
    ]);
    expect(crossRes.findings.some((f) => f.code === 'composes/cycle')).toBe(true);

    // Reachable cycle when linting only root A: A -> B -> C -> B
    const reachRes = validateComposeGraph(
      [
        makeSkill('a', 'composes:\n  - b'),
        makeSkill('b', 'composes:\n  - c'),
        makeSkill('c', 'composes:\n  - b'),
      ],
      { targetSlugs: ['a'] },
    );
    expect(reachRes.findings.some((f) => f.code === 'composes/cycle' && f.skill === 'a')).toBe(true);

    // Diamond: A -> {B (optional), C (required)}, B -> D (optional, §1), C -> D (required, §4)
    for (const order of [['b', 'c'], ['c', 'b']]) {
      const a = makeSkill(
        'a',
        'composes:\n' + order.map((x) => '  - skill: ' + x + '\n    mode: ' + (x === 'b' ? 'optional' : 'required')).join('\n'),
      );
      const b = makeSkill('b', 'composes:\n  - skill: d\n    mode: optional\n    sections:\n      - "§1"');
      const c = makeSkill('c', 'composes:\n  - skill: d\n    mode: required\n    sections:\n      - "§4"');
      const d = makeSkill('d', '', '# D\n\n## §1 First\nText.\n\n## §4 Fourth\nText.\n');
      const diamond = validateComposeGraph([a, b, c, d]);
      expect(diamond.ok).toBe(true);
      expect(diamond.findings).toEqual([]);
      const dDesc = diamond.graphs.a.descendants.find((x) => x.slug === 'd');
      expect(dDesc.depth).toBe(2);
      expect(dDesc.effectiveMode).toBe('required');
      expect(dDesc.sections.sort()).toEqual(['§1', '§4']);
    }
  });
});

describe('lib/compose-check.mjs — schema, alias, dangling, deprecated, limits, and budgets', () => {
  test('handles uses: alias as warning by default and error in strict mode, with exact repair text', () => {
    const base = makeSkill('base');
    const parent = makeSkill('parent', 'uses:\n  - base');
    const warnRes = validateComposeGraph([base, parent], { aliasMode: 'warn' });
    expect(warnRes.ok).toBe(true);
    expect(warnRes.warnings).toHaveLength(1);
    expect(warnRes.warnings[0]).toMatchObject({ code: 'composes/alias-uses', fix: 'rename uses: to composes:' });

    const errRes = validateComposeGraph([base, parent], { aliasMode: 'error' });
    expect(errRes.ok).toBe(false);
    expect(errRes.errors[0]).toMatchObject({ code: 'composes/alias-uses', fix: 'rename uses: to composes:' });
  });

  test('detects duplicate targets (raw and gsk: alias), dangling, deprecated, depth, children, and token budgets', () => {
    const base = makeSkill('base');
    const depOld = makeSkill('old-base', 'deprecated: true\nreplaced_by: base');
    const dup = makeSkill('dup-parent', 'composes:\n  - base\n  - gsk:base');
    const dang = makeSkill('dang-parent', 'composes:\n  - missing-target');
    const depParent = makeSkill('dep-parent', 'composes:\n  - old-base');

    const res = validateComposeGraph([base, depOld, dup, dang, depParent]);
    expect(res.findings.some((f) => f.skill === 'dup-parent' && f.code === 'composes/duplicate')).toBe(true);
    expect(res.findings.some((f) => f.skill === 'dang-parent' && f.code === 'composes/dangling' && f.child === 'missing-target')).toBe(true);
    expect(res.findings.some((f) => f.skill === 'dep-parent' && f.code === 'composes/deprecated' && f.fix.includes('base'))).toBe(true);

    const deep = validateComposeGraph([
      makeSkill('d0', 'composes:\n  - d1'),
      makeSkill('d1', 'composes:\n  - d2'),
      makeSkill('d2', 'composes:\n  - d3'),
      makeSkill('d3'),
    ]);
    expect(deep.findings.some((f) => f.skill === 'd0' && f.code === 'composes/depth')).toBe(true);

    const kids = Array.from({ length: 7 }, (_, i) => makeSkill('k' + i));
    const wide = validateComposeGraph([
      makeSkill('wide', 'composes:\n' + kids.map((k) => '  - ' + k.slug).join('\n')),
      ...kids,
    ]);
    expect(wide.findings.some((f) => f.skill === 'wide' && f.code === 'composes/children')).toBe(true);

    const bigBody = '# Big\n\n' + 'precision tolerance datum specification '.repeat(650) + '\n';
    expect(estimateBodyTokens(bigBody).tokens).toBeGreaterThan(6000);
    const overReq = validateComposeGraph([
      makeSkill('big-base', '', bigBody),
      makeSkill('req-parent', 'composes:\n  - skill: big-base\n    mode: required'),
      makeSkill('opt-parent', 'composes:\n  - skill: big-base\n    mode: optional'),
    ], { checkDuplication: false });
    expect(overReq.findings.some((f) => f.skill === 'req-parent' && f.code === 'composes/tokens')).toBe(true);
    expect(overReq.findings.some((f) => f.skill === 'opt-parent' && f.code === 'composes/tokens')).toBe(false);
  });
});

describe('lib/compose-check.mjs — set, brain-mode, audience, trust, duplication, and prose-drift', () => {
  test('enforces set-closure, brain-mode-closure, audience-closure, trust-boundary, duplication, and prose-drift', () => {
    const sets = {
      default: { description: 'Default.', skills: ['def-parent', 'def-base'] },
      optA: { description: 'Opt A.', skills: ['opt-a-parent', 'opt-a-base'] },
      optB: { description: 'Opt B.', skills: ['opt-b-base'] },
    };
    const brainModes = {
      'def-parent': { brain_mode: 'none' },
      'def-base': { brain_mode: 'required' },
      'opt-a-parent': { brain_mode: 'none' },
      'opt-a-base': { brain_mode: 'none' },
      'opt-b-base': { brain_mode: 'none' },
    };
    const sharedNormative = [
      '# Standard Rules',
      '',
      'Every drawing must declare projection angle explicitly in the title block.',
      'Never omit the primary, secondary, and tertiary datum reference frames.',
      'All linear dimensions shall specify tolerance to two decimal places in mm.',
    ].join('\n');

    const res = validateComposeGraph(
      [
        makeSkill('def-base', 'audience: owner\nmutating: true', sharedNormative),
        makeSkill('opt-a-base', 'mutating: false', sharedNormative),
        makeSkill('opt-b-base', 'mutating: false'),
        makeSkill(
          'def-parent',
          'mutating: false\ncomposes:\n  - skill: opt-a-base\n    mode: required\n  - skill: def-base\n    mode: required\n  - skill: opt-b-base\n    mode: optional',
          sharedNormative + '\n\n## Composed Skills\n\n- def-base\n',
        ),
        makeSkill(
          'opt-a-parent',
          'mutating: false\ncomposes:\n  - skill: opt-b-base\n    mode: required\n  - skill: opt-a-base\n    mode: required',
        ),
      ],
      { sets, brainModes },
    );

    const codes = (slug) => res.findings.filter((f) => f.skill === slug).map((f) => f.code);
    expect(codes('def-parent')).toContain('composes/set-closure');
    expect(codes('def-parent')).toContain('composes/brain-mode-closure');
    expect(codes('def-parent')).toContain('composes/audience-closure');
    expect(codes('def-parent')).toContain('composes/trust-boundary');
    expect(codes('def-parent')).toContain('composes/duplication');
    expect(codes('def-parent')).toContain('composes/prose-drift');
    expect(res.findings.some((f) => f.skill === 'def-parent' && f.code === 'composes/set-closure' && f.child === 'opt-b-base')).toBe(false);
    expect(res.findings.some((f) => f.skill === 'opt-a-parent' && f.code === 'composes/set-closure' && f.child === 'opt-b-base')).toBe(true);
    expect(res.findings.some((f) => f.skill === 'opt-a-parent' && f.code === 'composes/set-closure' && f.child === 'opt-a-base')).toBe(false);
    expect(Object.keys(COMPOSE_CHECK_CODES).length).toBeGreaterThanOrEqual(16);
    expect(checkBodyDuplication('# Clean\nFollow the composed base standard.\n', sharedNormative).duplicated).toBe(false);
  });

  test('regression hardening: §1 heading boundaries, namespace-first binding, symmetric trust, mode tagging, bounded recursive load', () => {
    // Fix #14a: §1 / 1 must not match ## 1.2 Details
    const subHeadings = extractHeadings('## 1.2 Details\n\nBody text.\n');
    expect(matchesSectionAnchor('§1', subHeadings)).toBe(false);
    expect(matchesSectionAnchor('1', subHeadings)).toBe(false);
    expect(matchesSectionAnchor('§1.2', subHeadings)).toBe(true);
    const exactHeadings = extractHeadings('## 1. Overview\n\nBody text.\n');
    expect(matchesSectionAnchor('§1', exactHeadings)).toBe(true);
    expect(matchesSectionAnchor('1', exactHeadings)).toBe(true);

    // Fix #9: resolveTargetSlug prefers parentNamespace:ref before bare ref
    const bySlug = new Map([
      ['shared-child', { slug: 'shared-child' }],
      ['team:shared-child', { slug: 'team:shared-child' }],
    ]);
    expect(resolveTargetSlug('shared-child', bySlug, 'team').resolvedSlug).toBe('team:shared-child');
    expect(resolveTargetSlug('shared-child', bySlug, null).resolvedSlug).toBe('shared-child');

    // Fix #4: symmetric trusted parent -> untrusted mutating or owner-only child
    const trustRes = validateComposeGraph([
      { ...makeSkill('trusted-parent', 'composes:\n  - untrusted-mut\n  - untrusted-owner'), trusted: true, source: 'bundled:gsk' },
      { ...makeSkill('untrusted-mut', 'mutating: true'), trusted: false, source: 'followed:ext' },
      { ...makeSkill('untrusted-owner', 'audience: owner'), trusted: false, source: 'followed:ext' },
    ]);
    expect(trustRes.findings.filter((f) => f.code === 'composes/trust-boundary')).toHaveLength(2);

    // Fix #11 & #13: composes/dangling carries mode; optional-only children cap overflow tags mode: optional
    const optKids = Array.from({ length: 7 }, (_, i) => makeSkill('opt-k' + i));
    const modeRes = validateComposeGraph([
      ...optKids,
      makeSkill(
        'opt-root',
        'composes:\n' +
          optKids.map((k) => '  - skill: ' + k.slug + '\n    mode: optional').join('\n') +
          '\n  - skill: missing-opt\n    mode: optional',
      ),
    ]);
    const danglingOpt = modeRes.findings.find((f) => f.code === 'composes/dangling' && f.child === 'missing-opt');
    expect(danglingOpt?.mode).toBe('optional');
    const childrenOpt = modeRes.findings.find((f) => f.code === 'composes/children' && f.skill === 'opt-root');
    expect(childrenOpt?.mode).toBe('optional');

    // Fix #2 & #14b: bounded fd-safe loadSkillsFromDirs skips oversized/symlink files, honors maxBytes, supports recursive + declared name
    const tmp = testDir('compose-load-bounded');
    fs.mkdirSync(path.join(tmp, 'group', 'folder-name'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'huge-skill'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'sym-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'group', 'folder-name', 'SKILL.md'),
      '---\nname: declared-slug\ndescription: Nested skill with custom frontmatter name.\n---\n\n# Nested\n',
    );
    fs.writeFileSync(path.join(tmp, 'huge-skill', 'SKILL.md'), '---\nname: huge-skill\n---\n' + 'x'.repeat(1100 * 1024));
    const externalTarget = path.join(tmp, 'outside.md');
    fs.writeFileSync(externalTarget, '---\nname: sym-skill\n---\n# External\n');
    fs.symlinkSync(externalTarget, path.join(tmp, 'sym-skill', 'SKILL.md'));

    // >64 KiB valid SKILL.md (<= 1 MiB) + nested child under a parent folder with SKILL.md
    fs.writeFileSync(
      path.join(tmp, 'group', 'SKILL.md'),
      '---\nname: large-parent\ndescription: Valid 80 KiB skill.\n---\n\n' + 'a'.repeat(80 * 1024),
    );
    const loaded = loadSkillsFromDirs([tmp], { recursive: true, preferFrontmatterName: true });
    expect(loaded.map((r) => r.slug).sort()).toEqual(['declared-slug', 'large-parent']);

    const capped = loadSkillsFromDirs([tmp], { recursive: true, preferFrontmatterName: true, maxBytes: 10 });
    expect(capped).toEqual([]);
  });

  test('PR 3 polish: §1. dot-heading anchor, targetSlugs graph bounding, indexer eligibility mirroring, full-file token accounting, and cross-source untrusted read-only downgrade', () => {
    // 1. Dot-heading anchor (§1. Title matches §1, while §1.2 and §10 still do not)
    const dotHeadings = extractHeadings('# Doc\n\n## §1. Sheet Layout\n\n## §1.2 Margins\n\n## §10 Notes\n');
    expect(matchesSectionAnchor('§1', dotHeadings)).toBe(true);
    expect(matchesSectionAnchor('§1.2', dotHeadings)).toBe(true);
    expect(matchesSectionAnchor('§10', dotHeadings)).toBe(true);
    expect(matchesSectionAnchor('§2', dotHeadings)).toBe(false);
    const subOnlyHeadings = extractHeadings('# Doc\n\n## §1.2 Margins\n\n## §10 Notes\n');
    expect(matchesSectionAnchor('§1', subOnlyHeadings)).toBe(false);

    // 2. targetSlugs bounds graph materialization strictly to requested roots
    const chain = [];
    for (let i = 0; i < 40; i++) {
      chain.push(makeSkill('node-' + i, i < 39 ? 'composes:\n  - node-' + (i + 1) : ''));
    }
    const scoped = validateComposeGraph(chain, { targetSlugs: ['node-38'] });
    expect(Object.keys(scoped.graphs)).toEqual(['node-38']);
    expect(scoped.graphs['node-38'].descendants.map((d) => d.slug)).toEqual(['node-39']);

    // 3. mirrorIndexerEligibility flags disable-model-invocation, eligible: false, and malformed composes targets
    const eligParent = makeSkill('elig-parent', 'composes:\n  - no-model-child\n  - inelig-child\n  - bad-comp-child');
    const noModelChild = makeSkill('no-model-child', 'disable-model-invocation: true');
    const ineligChild = makeSkill('inelig-child', 'eligible: false');
    const badCompChild = makeSkill('bad-comp-child', 'composes: "not-a-list"');
    const eligRes = validateComposeGraph([eligParent, noModelChild, ineligChild, badCompChild], {
      targetSlugs: ['elig-parent'],
      mirrorIndexerEligibility: true,
    });
    expect(eligRes.ok).toBe(false);
    const skippedTargets = eligRes.findings.filter((f) => f.code === 'composes/dangling').map((f) => f.child).sort();
    expect(skippedTargets).toEqual(['bad-comp-child', 'inelig-child', 'no-model-child']);

    // 4. Full-file token accounting counts large frontmatter trigger lists alongside body
    const bigTriggers = Array.from({ length: 60 }, (_, i) => '  - "trigger phrase number ' + i + ' with detailed engineering keywords"').join('\n');
    const triggerHeavy = makeSkill('trigger-heavy', 'triggers:\n' + bigTriggers, '# Short\n\nTiny body.\n');
    const triggerLight = makeSkill('trigger-light', '', '# Short\n\nTiny body.\n');
    const tokRes = validateComposeGraph([triggerHeavy, triggerLight]);
    expect(tokRes.graphs['trigger-heavy'].ownTokens).toBeGreaterThan(tokRes.graphs['trigger-light'].ownTokens + 200);

    // 5. Cross-source untrusted -> read-only target downgrades required -> optional during static propagation
    const roLeaf = { ...makeSkill('ro-leaf', 'mutating: false'), trusted: true, source: 'gskills' };
    const roMid = { ...makeSkill('ro-mid', 'mutating: false\ncomposes:\n  - ro-leaf'), trusted: true, source: 'gskills' };
    const untrustedCaller = { ...makeSkill('untrusted-caller', 'composes:\n  - ro-mid'), trusted: false, source: 'followed:ext' };
    const dgRes = validateComposeGraph([untrustedCaller, roMid, roLeaf], { targetSlugs: ['untrusted-caller'] });
    expect(dgRes.ok).toBe(true);
    expect(dgRes.graphs['untrusted-caller'].descendants.map((d) => [d.slug, d.effectiveMode])).toEqual([
      ['ro-mid', 'optional'],
      ['ro-leaf', 'optional'],
    ]);

    // 6. Cross-source trusted -> untrusted read-only target downgrades required -> optional (mirrors core resolver)
    const untrustedRoLeaf = { ...makeSkill('untrusted-ro-leaf', 'mutating: false'), trusted: false, source: 'followed:ext' };
    const trustedCaller = { ...makeSkill('trusted-caller', 'composes:\n  - untrusted-ro-leaf'), trusted: true, source: 'gskills' };
    const revDgRes = validateComposeGraph([trustedCaller, untrustedRoLeaf], { targetSlugs: ['trusted-caller'] });
    expect(revDgRes.ok).toBe(true);
    expect(revDgRes.graphs['trusted-caller'].descendants.map((d) => [d.slug, d.effectiveMode])).toEqual([
      ['untrusted-ro-leaf', 'optional'],
    ]);

    // 7. loadSkillsFromDirs reports skipped oversized SKILL.md entries when skipped[] is provided
    const tmp = testDir('compose-check-skipped');
    try {
      fs.mkdirSync(path.join(tmp, 'huge-skill'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'huge-skill', 'SKILL.md'), '---\nname: huge-skill\ndescription: big\n---\n' + 'x'.repeat(1100 * 1024));
      const skipped = [];
      const loaded = loadSkillsFromDirs([tmp], { skipped });
      expect(loaded.length).toBe(0);
      expect(skipped.length).toBe(1);
      expect(skipped[0].reason).toMatch(/exceeds/i);
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const lockedDir = path.join(tmp, 'locked-skill');
        fs.mkdirSync(lockedDir, { recursive: true });
        fs.writeFileSync(path.join(lockedDir, 'SKILL.md'), '---\nname: locked-skill\ndescription: locked\n---\n# Locked\n');
        fs.chmodSync(lockedDir, 0o600);
        try {
          const skip2 = [];
          const loaded2 = loadSkillsFromDirs([tmp], { skipped: skip2 });
          expect(loaded2.length).toBe(0);
          expect(skip2.some((s) => s.path.includes('locked-skill') && /EACCES/i.test(s.reason))).toBe(true);
        } finally {
          fs.chmodSync(lockedDir, 0o755);
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
