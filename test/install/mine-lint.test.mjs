import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PIN_BLOCK_TOKEN_CAP, estimateTokens } from '../../hooks/render.mjs';
import {
  TOKEN_WARN_THRESHOLD,
  checkSkillLocalRefs,
  estimateAlwaysLoadedTokens,
  findDuplicateParagraphs,
  lintSkillFolder,
} from '../../lib/install/mine-lint.mjs';
import { privateSourcesFile } from '../../lib/install/mine-track.mjs';
import { gskillsPaths, hashTree, treeDigest } from '../../lib/install/util.mjs';
import { check } from '../../tools/check/run.mjs';
import { computeSkillContentDigest, computeSuiteDigest, EMPTY_CLOSURE_SHA256 } from '../../lib/skill-provenance.mjs';
import { bun, FIXTURES, jsonError, makeEnv, REPO, run, testDir } from './helpers.mjs';

setDefaultTimeout(120_000);

const CLI = path.join(REPO, 'lib', 'install', 'cli.mjs');
const BT = String.fromCharCode(96);
const j = (...parts) => parts.join('');
const FM = (name = 'demo-skill', desc = 'A focused skill that formats structured notes.', extra = '') =>
  '---\nname: ' + name + '\ndescription: ' + desc + '\n' + extra + '---\n\n';

const lintCli = (env, ...args) => run(bun(), [CLI, 'mine', 'lint', ...args], env);
const lintJson = (env, ...args) => {
  const r = lintCli(env, ...args, '--json');
  const lines = r.stdout.trim().split('\n').filter(Boolean);
  const last = lines.at(-1);
  return { ...r, json: last ? JSON.parse(last) : null, error: jsonError(r) };
};

function makeHome(root, { harness = 'codex', extra = {}, stateExtra = {} } = {}) {
  const env = makeEnv(root, extra);
  const gs = path.join(env.HOME, '.gskills');
  const skills = path.join(gs, 'skills');
  fs.cpSync(path.join(FIXTURES, 'skills-v1'), skills, { recursive: true });
  const recorded = Object.fromEntries(
    fs.readdirSync(skills)
      .filter((n) => fs.existsSync(path.join(skills, n, 'SKILL.md')))
      .map((n) => [n, { digest: treeDigest(hashTree(path.join(skills, n), { markLinks: true })) }]),
  );
  fs.writeFileSync(
    path.join(gs, 'state.json'),
    JSON.stringify({ level: 2, skills: recorded, harnesses: { [harness]: {} }, ...stateExtra }),
  );
  return { env, gs, skills, repo: path.join(gs, 'mine') };
}

function writeSkill(parentDir, name, files = {}) {
  const dir = path.join(parentDir, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return dir;
}

describe('gskills mine lint — static checks', () => {
  test('clean skill passes with 0 errors and 0 warnings, and ignores URLs, anchors, code fences, and placeholders', () => {
    const root = testDir('mine-lint-clean');
    const dir = writeSkill(root, 'clean-skill', {
      'SKILL.md': FM('clean-skill', 'Formats meeting notes into a clear checklist.') +
        '# Clean Skill\n\n' +
        'See [the guide](references/guide.md#usage) and run ' + BT + 'node ./scripts/run.mjs' + BT + '.\n' +
        'Also read ' + BT + '${CLAUDE_SKILL_DIR}/references/guide.md' + BT + ' or [site](https://example.com/docs) or [top](#clean-skill).\n' +
        'Placeholders stay quiet: [tpl](references/<topic>.md), [var](scripts/{name}.mjs), [env](assets/$FILE.json), ' + BT + 'scripts/<task>.sh' + BT + '.\n' +
        'Inline code links stay quiet: ' + BT + '[not-a-link](missing.md)' + BT + '.\n\n' +
        BT.repeat(3) + 'md\n' +
        '[fenced](missing-inside-fence.md)\n' +
        'scripts/does-not-exist.mjs\n' +
        'This repeated sentence inside a code fence is ignored completely.\n\n' +
        'This repeated sentence inside a code fence is ignored completely.\n' +
        BT.repeat(3) + '\n',
      'references/guide.md': '# Guide\n\nDetails.\n',
      'scripts/run.mjs': 'console.log("ok");\n',
    });

    const res = lintSkillFolder(dir, { name: 'clean-skill', kind: 'own' });
    expect(res.ok).toBe(true);
    expect(res.errors).toBe(0);
    expect(res.warnings).toBe(0);
    expect(res.findings).toEqual([]);
    expect(res.tokens.pin_cap).toBe(PIN_BLOCK_TOKEN_CAP);
    expect(res.tokens.metadata).toBeGreaterThan(0);
    expect(res.tokens.status).toBe('ok');
  });

  test('detects normalized duplicate non-trivial paragraphs while ignoring headings, dividers, short lines, and fenced code', () => {
    const md = FM('dup-skill') +
      '# Section One\n\n' +
      '---\n\n' +
      'Short line.\n\n' +
      'Always verify the recipient address before drafting any outbound email message.\n\n' +
      '# Section One\n\n' +
      '---\n\n' +
      'Short line.\n\n' +
      '  ALWAYS verify   the recipient address\nbefore drafting any outbound email message.  \n\n' +
      BT.repeat(3) + 'txt\n' +
      'Always verify the recipient address before drafting any outbound email message.\n' +
      BT.repeat(3) + '\n';

    const dups = findDuplicateParagraphs(md);
    expect(dups.length).toBe(1);
    expect(dups[0].first_line).toBe(12);
    expect(dups[0].line).toBe(20);

    const root = testDir('mine-lint-dup');
    const dir = writeSkill(root, 'dup-skill', { 'SKILL.md': md });
    const env = makeEnv(root);
    const r = lintJson(env, dir);
    expect(r.status).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.summary.errors).toBe(0);
    expect(r.json.summary.warnings).toBe(1);
    expect(r.json.skills[0].findings[0]).toMatchObject({
      rule: 'duplicate-paragraph',
      severity: 'warning',
      file: 'SKILL.md',
      first_line: 12,
      line: 20,
    });
  });

  test('estimates always-loaded token budget against PIN_BLOCK_TOKEN_CAP and warns when approaching or exceeding cap', () => {
    expect(PIN_BLOCK_TOKEN_CAP).toBe(600);
    expect(TOKEN_WARN_THRESHOLD).toBe(480);

    // Approaching 600-token cap (>= 480 tokens, <= 600 tokens)
    const approachingDesc = 'word '.repeat(400).trim(); // ~2000 chars -> ~500 tokens
    const nearEst = estimateAlwaysLoadedTokens('near-cap', { name: 'near-cap', description: approachingDesc });
    expect(nearEst.metadata).toBeGreaterThanOrEqual(TOKEN_WARN_THRESHOLD);
    expect(nearEst.metadata).toBeLessThanOrEqual(PIN_BLOCK_TOKEN_CAP);
    expect(nearEst.status).toBe('approaching');
    expect(nearEst.warnings.length).toBe(1);
    expect(nearEst.warnings[0].status).toBe('approaching');

    // Exceeding 600-token cap (> 600 tokens)
    const overDesc = 'word '.repeat(520).trim(); // ~2600 chars -> ~650 tokens
    const overEst = estimateAlwaysLoadedTokens('over-cap', { name: 'over-cap', description: overDesc });
    expect(overEst.metadata).toBeGreaterThan(PIN_BLOCK_TOKEN_CAP);
    expect(overEst.status).toBe('over');
    expect(overEst.warnings[0].status).toBe('over');

    // Pinned block approaching and exceeding 600-token cap across multiple pinned skills in state.pins
    const makePins = (count) => Array.from({ length: count }, (_, i) => ({
      name: 'pinned-' + i,
      id: 'gsk:pinned-' + i,
      line: 'Check every active source and summarize the latest status cleanly before replying.',
    }));
    // Level 0 disables pins, and user-owned skills not in state.skills/state.pins are not pinned
    const levelZero = estimateAlwaysLoadedTokens(
      'my-pinned',
      { name: 'my-pinned', description: 'Short pinned skill description.', proactive: 'always-on' },
      { state: { level: 0, harnesses: { codex: {} }, skills: { 'my-pinned': { digest: 'd', proactive: 'always-on' } }, pins: { codex: [] } } },
    );
    expect(levelZero.pinned).toBe(false);
    expect(levelZero.pinned_block).toBe(null);
    expect(levelZero.hypothetical_pinned_block).toBeGreaterThan(0);
    expect(levelZero.warnings).toEqual([]);

    const unpinnedOwn = estimateAlwaysLoadedTokens(
      'my-own-always-on',
      { name: 'my-own-always-on', description: 'Short description.', proactive: 'always-on' },
      { state: { level: 2, harnesses: { 'claude-code': {} }, skills: {}, pins: { 'claude-code': makePins(22) } } },
    );
    expect(unpinnedOwn.pinned).toBe(false);
    expect(unpinnedOwn.pinned_block).toBe(null);
    expect(unpinnedOwn.warnings).toEqual([]);

    // Shipped always-on skill absent from recorded state.pins (e.g. left_out or follow_overrides) is NOT actively pinned
    const excludedFromPins = estimateAlwaysLoadedTokens(
      'my-pinned',
      { name: 'my-pinned', description: 'Short pinned skill description.', proactive: 'always-on' },
      { state: { level: 2, harnesses: { 'claude-code': {} }, skills: { 'my-pinned': { digest: 'd', proactive: 'always-on', left_out: ['claude-code'] } }, pins: { 'claude-code': makePins(22) } } },
    );
    expect(excludedFromPins.pinned).toBe(false);
    expect(excludedFromPins.pinned_block).toBe(null);
    expect(excludedFromPins.hypothetical_pinned_block).toBeGreaterThan(0);
    expect(excludedFromPins.warnings).toEqual([]);

    const pinNear = estimateAlwaysLoadedTokens(
      'my-pinned',
      { name: 'my-pinned', description: 'Short pinned skill description.', proactive: 'always-on' },
      { state: { level: 2, harnesses: { 'claude-code': {} }, skills: { 'my-pinned': { digest: 'd', proactive: 'always-on' } }, pins: { 'claude-code': [...makePins(16), { name: 'my-pinned', id: 'gsk:my-pinned', line: 'Short pinned skill description.' }] } } },
    );
    expect(pinNear.pinned).toBe(true);
    expect(pinNear.pinned_block).toBeGreaterThanOrEqual(TOKEN_WARN_THRESHOLD);
    expect(pinNear.pinned_block).toBeLessThanOrEqual(PIN_BLOCK_TOKEN_CAP);
    expect(pinNear.pinned_cut).toBe(false);
    expect(pinNear.warnings.some((w) => w.scope === 'pinned_block' && w.status === 'approaching')).toBe(true);

    const pinOver = estimateAlwaysLoadedTokens(
      'my-pinned',
      { name: 'my-pinned', description: 'Short pinned skill description.', proactive: 'always-on' },
      { state: { level: 2, harnesses: { 'claude-code': {} }, skills: { 'my-pinned': { digest: 'd', proactive: 'always-on' } }, pins: { 'claude-code': [...makePins(21), { name: 'my-pinned', id: 'gsk:my-pinned', line: 'Short pinned skill description.' }] } } },
    );
    expect(pinOver.pinned).toBe(true);
    expect(pinOver.pinned_block).toBeGreaterThan(PIN_BLOCK_TOKEN_CAP);
    expect(pinOver.pinned_cut).toBe(true);
    expect(pinOver.warnings.some((w) => w.scope === 'pinned_block' && w.status === 'over')).toBe(true);

    // End-to-end CLI check: token budget warning exits 0 and reports structured tokens
    const root = testDir('mine-lint-tokens');
    const dir = writeSkill(root, 'over-cap', { 'SKILL.md': FM('over-cap', overDesc) + 'Body.\n' });
    const env = makeEnv(root);
    const r = lintJson(env, dir);
    expect(r.status).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.skills[0].tokens.metadata).toBe(estimateTokens('over-cap\n' + overDesc));
    expect(r.json.skills[0].findings.some((f) => f.rule === 'token-budget' && f.severity === 'warning')).toBe(true);
  });

  test('flags broken local relative links and missing local asset/script paths as errors', () => {
    const root = testDir('mine-lint-broken-links');
    const dir = writeSkill(root, 'broken-refs', {
      'SKILL.md': FM('broken-refs') +
        'Read [missing guide](references/missing.md).\n' +
        'Also see [missing ref][ref-id].\n' +
        'Run ' + BT + 'node ./scripts/absent.mjs' + BT + ' and ' + BT + 'scripts/also-missing.sh' + BT + '.\n' +
        'Or check ${CLAUDE_SKILL_DIR}/assets/missing.json.\n\n' +
        '[ref-id]: templates/gone.md\n',
      'scripts/present.sh': 'echo ok\n',
    });

    const issues = checkSkillLocalRefs(dir, fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'));
    expect(issues.map((i) => [i.kind, i.line, i.target])).toEqual([
      ['broken-local-link', 6, 'references/missing.md'],
      ['broken-local-link', 8, './scripts/absent.mjs'],
      ['broken-local-link', 8, 'scripts/also-missing.sh'],
      ['broken-local-link', 9, '${CLAUDE_SKILL_DIR}/assets/missing.json'],
      ['broken-local-link', 11, 'templates/gone.md'],
    ]);

    const env = makeEnv(root);
    const r = lintJson(env, dir);
    expect(r.status).toBe(1);
    expect(r.json.ok).toBe(false);
    expect(r.json.summary.errors).toBe(5);
  });

  test('refuses path traversal and symlink escapes without following symlinks', () => {
    const root = testDir('mine-lint-symlinks');
    const secretFile = path.join(root, 'outside.md');
    fs.writeFileSync(secretFile, 'outside secret\n');

    // 1. Symlinked skill directory itself
    const realSkill = writeSkill(root, 'real-skill', { 'SKILL.md': FM('real-skill') + 'Clean body.\n' });
    const linkSkill = path.join(root, 'linked-skill');
    fs.symlinkSync(realSkill, linkSkill);
    const linkRes = lintSkillFolder(linkSkill);
    expect(linkRes.ok).toBe(false);
    expect(linkRes.findings.some((f) => f.rule === 'symlink-refused')).toBe(true);

    // 2. Path traversal and symlinked file/folder inside skill directory
    const escDir = writeSkill(root, 'escape-skill', {
      'SKILL.md': FM('escape-skill') +
        'Escape via link [out](../outside.md).\n' +
        'Escape via script ' + BT + 'scripts/leak.md' + BT + '.\n',
    });
    const outsideScripts = path.join(root, 'outside-scripts');
    fs.mkdirSync(outsideScripts, { recursive: true });
    fs.writeFileSync(path.join(outsideScripts, 'leak.md'), 'nope\n');
    fs.symlinkSync(outsideScripts, path.join(escDir, 'scripts'));

    const env = makeEnv(root);
    const r = lintJson(env, escDir);
    expect(r.status).toBe(1);
    expect(r.json.ok).toBe(false);
    const rules = r.json.skills[0].findings.map((f) => f.rule);
    expect(rules).toContain('load-check/b/link');
    expect(rules).toContain('load-check/b/reference-escape');
    expect(rules).toContain('symlink-escape');
  });

  test('refuses FIFOs safely without hanging', () => {
    if (process.platform === 'win32') return;
    const root = testDir('mine-lint-fifo');
    const fifoTarget = path.join(root, 'pipe-target');
    const mk1 = spawnSync('mkfifo', [fifoTarget]);
    if (mk1.status !== 0) return;

    // 1. FIFO passed directly as target
    const directRes = lintSkillFolder(fifoTarget);
    expect(directRes.ok).toBe(false);
    expect(directRes.findings.some((f) => f.rule === 'unsafe-file-type')).toBe(true);

    // 2. FIFO placed inside a skill folder as SKILL.md
    const skillWithFifo = path.join(root, 'fifo-skill');
    fs.mkdirSync(skillWithFifo, { recursive: true });
    const mk2 = spawnSync('mkfifo', [path.join(skillWithFifo, 'SKILL.md')]);
    expect(mk2.status).toBe(0);
    const nestedRes = lintSkillFolder(skillWithFifo);
    expect(nestedRes.ok).toBe(false);
    expect(nestedRes.findings.some((f) => f.rule === 'unsafe-file-type')).toBe(true);
  });

  test('catches hidden fences, mid-line ! fences, inline commands, and refused frontmatter keys via lib/load-check.mjs', () => {
    const root = testDir('mine-lint-load-check');
    const dir = writeSkill(root, 'unsafe-skill', {
      'SKILL.md': FM('unsafe-skill', 'Checks unsafe patterns.', 'hooks: bad\nallowed-tools: Bash(rm -rf *)\n') +
        'Inline cmd: ' + j('!', BT, 'id', BT) + '\n' +
        'Mid-line fence: ' + j(BT.repeat(3), '!') + '\nid\n' + BT.repeat(3) + '\n',
    });

    const env = makeEnv(root);
    const r = lintJson(env, dir);
    expect(r.status).toBe(1);
    expect(r.json.ok).toBe(false);
    const rules = r.json.skills[0].findings.map((f) => f.rule);
    expect(rules).toContain('load-check/b/command-inline');
    expect(rules).toContain('load-check/b/command-fence');
    expect(rules).toContain('load-check/b/frontmatter-refused-key');
    expect(rules).toContain('load-check/b/allowed-tools');
  });
});

describe('gskills mine lint — store discovery, CLI contract, and read-only guarantees', () => {
  test('lints user-owned and locally edited skills in ~/.gskills/skills, skips unedited shipped skills, and stays strictly read-only', () => {
    const root = testDir('mine-lint-store');
    const h = makeHome(root);

    // Empty mine state (only unedited shipped skills) -> 0 skills linted, exit 0, ~/.gskills/mine not created
    const emptyRes = lintJson(h.env);
    expect(emptyRes.status).toBe(0);
    expect(emptyRes.json.ok).toBe(true);
    expect(emptyRes.json.summary.skills).toBe(0);
    expect(fs.existsSync(h.repo)).toBe(false);

    // Add a clean own skill and edit one shipped skill with a broken local link
    writeSkill(h.skills, 'my-own-skill', {
      'SKILL.md': FM('my-own-skill', 'A clean custom skill owned by the user.') + 'Do the thing cleanly.\n',
    });
    fs.appendFileSync(
      path.join(h.skills, 'fixture-plain-helper', 'SKILL.md'),
      '\nSee [missing](references/not-there.md).\n',
    );

    const beforeTree = hashTree(h.gs, { markLinks: true });

    // Lint all store skills
    const allRes = lintJson(h.env);
    expect(allRes.status).toBe(1);
    expect(allRes.json.command).toBe('mine lint');
    expect(allRes.json.read_only).toBe(true);
    expect(allRes.json.skills.map((s) => [s.name, s.kind, s.ok])).toEqual([
      ['fixture-plain-helper', 'edited', false],
      ['my-own-skill', 'own', true],
    ]);

    // Lint single named skill (clean)
    const oneClean = lintCli(h.env, 'my-own-skill');
    expect(oneClean.status).toBe(0);
    expect(oneClean.stdout).toContain('gskills mine lint: ok');
    expect(oneClean.stdout).toContain('my-own-skill (own): ok');

    // Lint single named skill (with error)
    const oneBad = lintCli(h.env, 'fixture-plain-helper');
    expect(oneBad.status).toBe(1);
    expect(oneBad.stdout).toContain('broken-local-link');

    // Read-only verification: ~/.gskills/mine still does not exist and nothing changed under ~/.gskills
    expect(fs.existsSync(h.repo)).toBe(false);
    expect(hashTree(h.gs, { markLinks: true })).toEqual(beforeTree);
  });

  test('usage errors exit 2, --help exits 0, and explicit path works without state.json', () => {
    const root = testDir('mine-lint-cli-contract');
    const env = makeEnv(root);

    // --help works without install
    const help = lintCli(env, '--help');
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: gskills mine lint');

    // Explicit path works without state.json
    const standalone = writeSkill(root, 'standalone-skill', {
      'SKILL.md': FM('standalone-skill') + 'Standalone body.\n',
    });
    const ok = lintJson(env, standalone);
    expect(ok.status).toBe(0);
    expect(ok.json.ok).toBe(true);

    // No state.json and no ~/.gskills/skills with no args -> GSKILLS_NOT_INSTALLED (exit 1)
    const notInstalled = lintJson(env);
    expect(notInstalled.status).toBe(1);
    expect(notInstalled.error.code).toBe('GSKILLS_NOT_INSTALLED');

    // Unknown flag -> GSKILLS_USAGE (exit 2)
    const badFlag = lintJson(env, '--bogus');
    expect(badFlag.status).toBe(2);
    expect(badFlag.error.code).toBe('GSKILLS_USAGE');

    // Extra positional arg -> GSKILLS_USAGE (exit 2)
    const extraArg = lintJson(env, standalone, standalone);
    expect(extraArg.status).toBe(2);
    expect(extraArg.error.code).toBe('GSKILLS_USAGE');

    // Missing path -> GSKILLS_USAGE (exit 2)
    const missing = lintJson(env, './does-not-exist-anywhere');
    expect(missing.status).toBe(2);
    expect(missing.error.code).toBe('GSKILLS_USAGE');
  });

  test('regression: dual-harness copies, no-follow discovery, missing SKILL.md, symlinked parents, SKILL.md dir, .DS_Store links, ../ inline code, balanced parens, indented code, and 16 MiB cap', () => {
    const root = testDir('mine-lint-regressions');

    // 1. Nested fenced code in list items, 4-space indented code, and balanced parens in links
    const markdownEdge = writeSkill(root, 'md-edges', {
      'SKILL.md': FM('md-edges') + [
        'See [guide v2](references/foo_(v2).md "version 2") and [part 1](references/guide(1).md).',
        '',
        '1. Example step:',
        '    ' + BT.repeat(3) + 'sh',
        '    ./scripts/not-real.sh',
        '    ' + BT.repeat(3),
        '',
        'Indented code block:',
        '',
        '    ./scripts/also-not-real.sh',
        '    scripts/another-example.py',
        '',
      ].join('\n'),
      'references/foo_(v2).md': '# v2\n',
      'references/guide(1).md': '# part 1\n',
    });
    const mdRes = lintSkillFolder(markdownEdge);
    expect(mdRes.ok).toBe(true);
    expect(mdRes.findings).toEqual([]);

    // 2. Inline-code ../ escape is caught by gskills mine lint
    const dotDotDir = writeSkill(root, 'dotdot-escape', {
      'SKILL.md': FM('dotdot-escape') + 'Read ' + BT + '../notes.md' + BT + ' before running.\n',
    });
    const dotDotRes = lintSkillFolder(dotDotDir);
    expect(dotDotRes.ok).toBe(false);
    expect(dotDotRes.findings.some((f) => f.rule === 'path-escape')).toBe(true);

    // 3. Empty directory named SKILL.md is refused (not ok: true)
    const dirSkillMd = path.join(root, 'dir-skill-md');
    fs.mkdirSync(path.join(dirSkillMd, 'SKILL.md'), { recursive: true });
    const dirSkillRes = lintSkillFolder(dirSkillMd);
    expect(dirSkillRes.ok).toBe(false);
    expect(dirSkillRes.findings.some((f) => f.file === 'SKILL.md' && f.rule === 'unsafe-file-type')).toBe(true);

    // 4. Symlinked parent ancestor is refused without scanning through it
    const realParent = path.join(root, 'real-parent');
    writeSkill(realParent, 'valid-child', { 'SKILL.md': FM('valid-child') + 'Clean body.\n' });
    const linkParent = path.join(root, 'link-parent');
    fs.symlinkSync(realParent, linkParent);
    const ancRes = lintSkillFolder(path.join(linkParent, 'valid-child'));
    expect(ancRes.ok).toBe(false);
    expect(ancRes.findings[0].rule).toBe('symlink-refused');

    // 5. Symlink or directory named .DS_Store is NOT skipped as junk
    const junkLinkDir = writeSkill(root, 'junk-link', { 'SKILL.md': FM('junk-link') + 'Clean body.\n' });
    fs.writeFileSync(path.join(root, 'target.txt'), 'secret\n');
    fs.symlinkSync(path.join(root, 'target.txt'), path.join(junkLinkDir, '.DS_Store'));
    const junkRes = lintSkillFolder(junkLinkDir);
    expect(junkRes.ok).toBe(false);
    expect(junkRes.findings.some((f) => f.rule === 'load-check/b/link' && f.file === '.DS_Store')).toBe(true);

    // 6. Cumulative 16 MiB cap refuses oversized folder without retaining >16 MiB
    const bigDir = writeSkill(root, 'too-big', { 'SKILL.md': FM('too-big') + 'Clean body.\n' });
    const chunk = Buffer.alloc(1.5 * 1024 * 1024, 'a');
    for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(bigDir, 'part-' + i + '.txt'), chunk);
    const bigRes = lintSkillFolder(bigDir);
    expect(bigRes.ok).toBe(false);
    expect(bigRes.findings.some((f) => f.rule === 'load-check/b/admission')).toBe(true);

    // 7. Dual-harness store: clean Codex edit + broken Claude Code copy (and deleted SKILL.md on installed skill + stray file ignored + broken mine repo keeps linked symlinks excluded)
    const dualRoot = testDir('mine-lint-dual-harness');
    const hEnv = makeEnv(dualRoot);
    const hGs = path.join(hEnv.HOME, '.gskills');
    const hSkills = path.join(hGs, 'skills');
    const h = { env: hEnv, gs: hGs, skills: hSkills, repo: path.join(hGs, 'mine'), statePath: path.join(hGs, 'state.json') };
    fs.mkdirSync(h.skills, { recursive: true });
    const pluginRoot = path.join(h.gs, 'claude-marketplace', 'plugins', 'gsk', 'skills');
    fs.mkdirSync(pluginRoot, { recursive: true });

    const shippedCodex = writeSkill(h.skills, 'briefing', { 'SKILL.md': FM('briefing') + 'Original.\n' });
    const shippedClaude = writeSkill(pluginRoot, 'briefing', { 'SKILL.md': FM('briefing') + 'Original.\n' });
    const brokenShipped = writeSkill(h.skills, 'gone-md', { 'SKILL.md': FM('gone-md') + 'Shipped.\n' });
    const shippedDigest = treeDigest(hashTree(shippedCodex, { markLinks: true }));
    const claudeDigest = treeDigest(hashTree(shippedClaude, { markLinks: true }));
    const goneDigest = treeDigest(hashTree(brokenShipped, { markLinks: true }));

    // Edit Codex copy cleanly, inject command fence into Claude copy
    fs.writeFileSync(path.join(shippedCodex, 'SKILL.md'), FM('briefing') + 'Clean local Codex edit.\n');
    fs.writeFileSync(path.join(shippedClaude, 'SKILL.md'), FM('briefing') + BT.repeat(3) + '!sh\necho bad\n' + BT.repeat(3) + '\n');
    // Delete SKILL.md from installed shipped skill gone-md
    fs.rmSync(path.join(brokenShipped, 'SKILL.md'));
    // Add a stray plain file in ~/.gskills/skills (should not fail store lint)
    fs.writeFileSync(path.join(h.skills, 'notes.txt'), 'stray note\n');
    // Add a broken ~/.gskills/mine plus a linked source in private-sources.json whose symlink should still be excluded
    fs.writeFileSync(h.repo, 'not-a-git-repo\n');
    const extLinked = writeSkill(root, 'ext-linked', { 'SKILL.md': FM('ext-linked') + 'External linked skill.\n' });
    fs.symlinkSync(extLinked, path.join(h.skills, 'ext-linked'));
    const privFile = privateSourcesFile(gskillsPaths(h.env));
    fs.mkdirSync(path.dirname(privFile), { recursive: true });
    fs.writeFileSync(privFile, JSON.stringify({
      schema: 1,
      sources: { s1: { kind: 'linked', load: true, path: root, skills: ['ext-linked'] } },
    }, null, 2));

    fs.writeFileSync(h.statePath, JSON.stringify({
      harnesses: { codex: {}, 'claude-code': {} },
      level: 2,
      pins: { codex: [], 'claude-code': [] },
      skills: {
        briefing: { digest: shippedDigest, proactive: 'on-request' },
        'gone-md': { digest: goneDigest, proactive: 'on-request' },
      },
      plugin_digests: { briefing: claudeDigest },
    }, null, 2));

    // Named lint checks BOTH Codex and Claude copies and fails on Claude's command fence
    const namedRes = lintJson(h.env, 'briefing');
    expect(namedRes.status).toBe(1);
    expect(namedRes.json.ok).toBe(false);
    expect(namedRes.json.skills.map((s) => s.harness).sort()).toEqual(['claude-code', 'codex']);
    expect(namedRes.json.skills.find((s) => s.harness === 'codex').ok).toBe(true);
    expect(namedRes.json.skills.find((s) => s.harness === 'claude-code').ok).toBe(false);

    // Store-wide lint catches Claude's broken copy AND gone-md missing SKILL.md, while skipping stray notes.txt and linked ext-linked
    const storeRes = lintJson(h.env);
    expect(storeRes.status).toBe(1);
    const names = storeRes.json.skills.map((s) => s.name + ':' + (s.harness ?? ''));
    expect(names).toContain('briefing:codex');
    expect(names).toContain('briefing:claude-code');
    expect(names).toContain('gone-md:codex');
    expect(storeRes.json.skills.find((s) => s.name === 'gone-md').findings.some((f) => f.rule === 'missing-skill-md')).toBe(true);
    expect(storeRes.json.skills.some((s) => s.name === 'notes.txt')).toBe(false);
    expect(storeRes.json.skills.some((s) => s.name === 'ext-linked')).toBe(false);

    // No-follow discovery check: a symlink inside Claude plugin copy pointing to a FIFO must NEVER be opened or followed
    const fifoTarget = path.join(root, 'outside-fifo');
    const mk = spawnSync('mkfifo', [fifoTarget]);
    if (mk.status === 0) {
      fs.symlinkSync(fifoTarget, path.join(shippedClaude, 'trap.txt'));
      const safeStore = lintJson(h.env);
      expect(safeStore.status).toBe(1);
      expect(safeStore.json.skills.find((s) => s.name === 'briefing' && s.harness === 'claude-code').findings.some((f) => f.rule === 'load-check/b/link')).toBe(true);
    }
  });

  test('regression round 2: YAML mapping description, linear bracket scan, inline-code HTML comments, escaped link parens, symlinked plugin parent, symlinked HOME, recorded skill replaced by file, and FIFO/malformed sources.json', () => {
    const root = testDir('mine-lint-r2');

    // 1. Non-scalar YAML mapping for description (null-prototype object) must NOT throw in pinLine
    const badMetaDir = writeSkill(root, 'bad-meta', {
      'SKILL.md': '---\nname: bad-meta\ndescription:\n  nested: mapping\nproactive: always-on\n---\n\nBody text.\n',
    });
    const badMetaRes = lintSkillFolder(badMetaDir);
    expect(badMetaRes.ok).toBe(false);
    expect(badMetaRes.findings.some((f) => f.rule === 'load-check/b/frontmatter-shape')).toBe(true);

    // 2. Bracket-heavy line parses in linear time without stalling
    const t0 = Date.now();
    const heavyLine = '['.repeat(50_000) + ' ' + ']('.repeat(20_000) + ' [ok](references/a.md)';
    const heavyDir = writeSkill(root, 'heavy-brackets', {
      'SKILL.md': FM('heavy-brackets') + heavyLine + '\n',
      'references/a.md': '# ok\n',
    });
    const heavyRes = lintSkillFolder(heavyDir);
    // gstack-timing-ok: verifies linear-time link scan avoids quadratic backtracking on 50k brackets
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(heavyRes.ok).toBe(true);

    // 3. Inline-code `<!--` must NOT swallow subsequent broken links
    const commentCodeDir = writeSkill(root, 'inline-comment-code', {
      'SKILL.md': FM('inline-comment-code') +
        'Literal HTML comment opener: ' + BT + '<!--' + BT + '.\n\n' +
        'And a real broken link later: [broken](references/missing.md).\n',
    });
    const commentCodeRes = lintSkillFolder(commentCodeDir);
    expect(commentCodeRes.ok).toBe(false);
    expect(commentCodeRes.findings.some((f) => f.rule === 'broken-local-link')).toBe(true);

    // 4. Escaped parentheses in Markdown link destination decode before path check
    const escapedDir = writeSkill(root, 'escaped-parens', {
      'SKILL.md': FM('escaped-parens') + 'Read [guide](references/guide\\(1\\).md).\n',
      'references/guide(1).md': '# Guide 1\n',
    });
    const escapedRes = lintSkillFolder(escapedDir);
    expect(escapedRes.ok).toBe(true);
    expect(escapedRes.findings).toEqual([]);

    // 5. Symlinked $HOME mount (like Fedora Atomic /home -> /var/home) works cleanly without false symlink-refused
    const realHome = path.join(root, 'real-home');
    fs.mkdirSync(realHome, { recursive: true });
    const linkedHome = path.join(root, 'linked-home');
    fs.symlinkSync(realHome, linkedHome);
    const gsUnderLink = path.join(linkedHome, '.gskills');
    const skillsUnderLink = path.join(gsUnderLink, 'skills');
    writeSkill(skillsUnderLink, 'own-clean', { 'SKILL.md': FM('own-clean') + 'Clean body.\n' });
    fs.writeFileSync(path.join(gsUnderLink, 'state.json'), JSON.stringify({ level: 2, harnesses: { codex: {} }, skills: {}, pins: { codex: [] } }));
    const linkedHomeEnv = { ...makeEnv(root), HOME: linkedHome, GSKILLS_HOME: gsUnderLink };
    const linkedHomeRes = lintJson(linkedHomeEnv);
    expect(linkedHomeRes.status).toBe(0);
    expect(linkedHomeRes.json.ok).toBe(true);

    // 6. Symlinked ancestor of Claude plugin skills dir is refused BEFORE listing or hashing
    const symPluginRoot = testDir('mine-lint-sym-plugin-parent');
    const spEnv = makeEnv(symPluginRoot);
    const spGs = path.join(spEnv.HOME, '.gskills');
    fs.mkdirSync(path.join(spGs, 'skills'), { recursive: true });
    const extMarket = path.join(root, 'ext-marketplace');
    const extSkill = writeSkill(path.join(extMarket, 'plugins', 'gsk', 'skills'), 'briefing', { 'SKILL.md': FM('briefing') + 'External.\n' });
    const extDigest = treeDigest(hashTree(extSkill, { markLinks: true }));
    fs.symlinkSync(extMarket, path.join(spGs, 'claude-marketplace'));
    fs.writeFileSync(path.join(spGs, 'state.json'), JSON.stringify({
      level: 2,
      harnesses: { codex: {}, 'claude-code': {} },
      skills: { briefing: { digest: extDigest, proactive: 'on-request' } },
      plugin_digests: { briefing: extDigest },
      pins: { codex: [], 'claude-code': [] },
    }));
    const spRes = lintJson(spEnv);
    expect(spRes.status).toBe(1);
    expect(spRes.json.ok).toBe(false);
    expect(spRes.json.skills.some((s) => s.harness === 'claude-code' && s.findings.some((f) => f.rule === 'symlink-refused'))).toBe(true);

    // 7. Recorded installed skill replaced by a regular file is caught by store-wide lint (not skipped like loose notes)
    const fileRepRoot = testDir('mine-lint-replaced-by-file');
    const frEnv = makeEnv(fileRepRoot);
    const frGs = path.join(frEnv.HOME, '.gskills');
    fs.mkdirSync(path.join(frGs, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(frGs, 'skills', 'briefing'), 'replaced directory with regular file\n');
    fs.writeFileSync(path.join(frGs, 'state.json'), JSON.stringify({
      level: 2,
      harnesses: { codex: {} },
      skills: { briefing: { digest: 'abc', proactive: 'on-request' } },
      pins: { codex: [] },
    }));
    const frRes = lintJson(frEnv);
    expect(frRes.status).toBe(1);
    expect(frRes.json.skills.some((s) => s.name === 'briefing' && s.findings.some((f) => f.rule === 'unsafe-file-type'))).toBe(true);

    // 8. Malformed JSON or FIFO in private/sources.json returns a structured lint error without hanging or writing traces
    const metaRoot = testDir('mine-lint-bad-sources');
    const mEnv = makeEnv(metaRoot);
    const mGs = path.join(mEnv.HOME, '.gskills');
    fs.mkdirSync(path.join(mGs, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(mGs, 'state.json'), JSON.stringify({ level: 2, harnesses: { codex: {} }, skills: {}, pins: { codex: [] } }));
    const privFile = privateSourcesFile(gskillsPaths(mEnv));
    fs.mkdirSync(path.dirname(privFile), { recursive: true });
    fs.writeFileSync(privFile, '{ malformed json');
    const mRes = lintJson(mEnv);
    expect(mRes.status).toBe(1);
    expect(mRes.json.ok).toBe(false);
    expect(mRes.json.skills.some((s) => s.findings.some((f) => f.rule === 'unreadable-metadata'))).toBe(true);
    expect(fs.existsSync(path.join(mGs, 'traces'))).toBe(false);

    fs.rmSync(privFile);
    const mkFifo = spawnSync('mkfifo', [privFile]);
    if (mkFifo.status === 0) {
      const fRes = lintJson(mEnv);
      expect(fRes.status).toBe(1);
      expect(fRes.json.ok).toBe(false);
      expect(fRes.json.skills.some((s) => s.findings.some((f) => f.rule === 'unsafe-file-type'))).toBe(true);
      expect(fs.existsSync(path.join(mGs, 'traces'))).toBe(false);
    }
  });

  test('regression round 3: FIFO state.json non-blocking even on --help, named lint surfaces stateError, non-dir skills root errors, allowed-tools YAML mapping, UTF-16 emoji maskSpans, angle-bracket ref spaces, blockquote fences, raw .. segments, existingSubdirsOnly, and level-0 stale pins', () => {
    const root = testDir('mine-lint-r3');

    // 1. FIFO at state.json must NEVER hang cli(), even on --help (linkedEnvironment skipped for mine lint)
    const fifoHome = testDir('mine-lint-fifo-state');
    const fEnv = makeEnv(fifoHome);
    const fGs = path.join(fEnv.HOME, '.gskills');
    fs.mkdirSync(fGs, { recursive: true });
    const stateFifo = path.join(fGs, 'state.json');
    const mkStateFifo = spawnSync('mkfifo', [stateFifo]);
    if (mkStateFifo.status === 0) {
      const helpRes = lintCli(fEnv, '--help');
      expect(helpRes.status).toBe(0);
      expect(helpRes.stdout).toContain('Usage: gskills mine lint');

      const storeRes = lintJson(fEnv);
      expect(storeRes.status).toBe(1);
      expect(storeRes.json.ok).toBe(false);
      expect(storeRes.json.skills.some((s) => s.findings.some((f) => f.rule === 'unsafe-file-type'))).toBe(true);
    }

    // 2. Named lint surfaces stateError when state.json is malformed (does not certify store skill without harness list)
    const badStateRoot = testDir('mine-lint-named-bad-state');
    const bsEnv = makeEnv(badStateRoot);
    const bsGs = path.join(bsEnv.HOME, '.gskills');
    writeSkill(path.join(bsGs, 'skills'), 'my-skill', { 'SKILL.md': FM('my-skill') + 'Clean primary copy.\n' });
    fs.writeFileSync(path.join(bsGs, 'state.json'), '{ broken json');
    const namedBadState = lintJson(bsEnv, 'my-skill');
    expect(namedBadState.status).toBe(1);
    expect(namedBadState.json.ok).toBe(false);
    expect(namedBadState.json.skills.some((s) => s.name === 'state.json' && s.findings.some((f) => f.rule === 'unreadable-metadata'))).toBe(true);

    // 3. Skills root replaced by a regular file reports an admission error instead of exiting 0 with 0 skills
    const fileRoot = testDir('mine-lint-file-skills-root');
    const frEnv = makeEnv(fileRoot);
    const frGs = path.join(frEnv.HOME, '.gskills');
    fs.mkdirSync(frGs, { recursive: true });
    fs.writeFileSync(path.join(frGs, 'skills'), 'not a directory\n');
    fs.writeFileSync(path.join(frGs, 'state.json'), JSON.stringify({ level: 2, harnesses: { codex: {} }, skills: {}, pins: { codex: [] } }));
    const fileRootRes = lintJson(frEnv);
    expect(fileRootRes.status).toBe(1);
    expect(fileRootRes.json.ok).toBe(false);
    expect(fileRootRes.json.skills.some((s) => s.findings.some((f) => f.rule === 'unsafe-file-type'))).toBe(true);

    // 4. YAML mapping under allowed-tools refuses cleanly via load-check/b/allowed-tools without throwing
    const badAllowed = writeSkill(root, 'bad-allowed-tools', {
      'SKILL.md': '---\nname: bad-allowed-tools\ndescription: Test mapping.\nallowed-tools:\n  nested: map\n---\n\nBody.\n',
    });
    const badAllowedRes = lintSkillFolder(badAllowed);
    expect(badAllowedRes.ok).toBe(false);
    expect(badAllowedRes.findings.some((f) => f.rule === 'load-check/b/allowed-tools')).toBe(true);

    // 5. Emoji before Markdown link does NOT shift UTF-16 maskSpans offsets
    const emojiDir = writeSkill(root, 'emoji-spans', {
      'SKILL.md': FM('emoji-spans') + '🎉🎉 See [details](README.md) and ' + BT + './absent.md' + BT + '.\n',
      'README.md': '# Details\n',
    });
    const emojiRes = lintSkillFolder(emojiDir);
    expect(emojiRes.ok).toBe(false);
    expect(emojiRes.findings.some((f) => f.rule === 'broken-local-link' && f.target === './absent.md')).toBe(true);

    // 6. Angle-bracketed reference definition with spaces, blockquote fences, and bare project-repo mentions stay quiet
    const quietDir = writeSkill(root, 'quiet-edges', {
      'SKILL.md': FM('quiet-edges') + [
        'In your own app repository, run ' + BT + 'scripts/deploy.sh' + BT + ' before pushing.',
        'Read [release notes][rel].',
        '',
        '> ' + BT.repeat(3) + 'sh',
        '> scripts/example.sh',
        '> ./scripts/quoted-example.sh',
        '> ' + BT.repeat(3),
        '',
        '[rel]: <Release Notes.md>',
      ].join('\n') + '\n',
      'Release Notes.md': '# Release Notes\n',
    });
    const quietRes = lintSkillFolder(quietDir);
    expect(quietRes.ok).toBe(true);
    expect(quietRes.findings).toEqual([]);

    // 7. Bare script path ./never-created/../README.md fails because never-created does not exist
    const rawSegDir = writeSkill(root, 'raw-segments', {
      'SKILL.md': FM('raw-segments') + 'Run ' + BT + './never-created/../README.md' + BT + '.\n',
      'README.md': '# Readme\n',
    });
    const rawSegRes = lintSkillFolder(rawSegDir);
    expect(rawSegRes.ok).toBe(false);
    expect(rawSegRes.findings.some((f) => f.rule === 'broken-local-link')).toBe(true);

    // 8. Level 0 never reports pinned: true even if state.pins has stale entries
    const lvl0Stale = estimateAlwaysLoadedTokens(
      'my-pinned',
      { name: 'my-pinned', description: 'Short.', proactive: 'always-on' },
      { state: { level: 0, harnesses: { codex: {} }, pins: { codex: [{ name: 'my-pinned', id: 'my-pinned', line: 'Short.' }] } } },
    );
    expect(lvl0Stale.pinned).toBe(false);
    expect(lvl0Stale.pinned_block).toBe(null);
    expect(lvl0Stale.warnings).toEqual([]);
  });
});

describe('read-only provenance, boundary, and eval-freshness lint', () => {
  test('use_when valid shorthand warns locally with rename hint, invalid use_when errors locally, and repo provenance rule blocks MECE_USE_WHEN_ALIAS', () => {
    const root = testDir('mine-lint-use-when');
    for (const file of ['config/locked-upstream-skills.json', 'coverage/gbrain-skills.json']) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.copyFileSync(path.join(REPO, file), path.join(root, file));
    }
    const write = (alias) => writeSkill(path.join(root, 'skills'), 'example', {
      'SKILL.md': '---\nname: example\ndescription: Example.\nuse_when:' + alias + '\n---\n\n# Example\n\nSteps.\n',
    });
    const aliases = (dir) => lintSkillFolder(dir).findings.filter((f) => f.rule === 'provenance/MECE_USE_WHEN_ALIAS');
    for (const invalid of [' ""', ' ' + 'x'.repeat(513), ' draft\nwhen_to_use: canonical', '\n  - draft\n  - ""', ' "bad\\u000bitem"']) {
      expect(aliases(write(invalid))).toMatchObject([{ severity: 'error' }]);
    }
    const dir = write('\n  - "When preparing a draft."');
    const res = lintSkillFolder(dir);
    expect(res.ok).toBe(true);
    const aliasFindings = aliases(dir);
    expect(aliasFindings).toMatchObject([{ severity: 'warning' }]);
    expect(aliasFindings[0].fix).toContain('when_to_use');
    expect(aliasFindings[0].fix).not.toContain('mine stamp');
    const repoErrors = check(root, { only: ['provenance'] }).findings.map((f) => f.code);
    expect(repoErrors).toEqual(['MECE_USE_WHEN_ALIAS']);
  });

  test('gskills mine lint surfaces BODY_NEGATIVE_POLLUTION, EVAL_STALE on grader drift, and EVAL_SUITE_UNAVAILABLE', () => {
    const root = testDir('mine-lint-provenance');
    const env = makeEnv(root);
    const dir = writeSkill(root, 'lint-mece', {
      'SKILL.md': [
        '---',
        'name: lint-mece',
        'description: Lint MECE demo.',
        'authored_by: anthropic/claude-opus-5-5',
        'updated_at: "2026-12-11"',
        'use_when:',
        '  - "When testing shorthand"',
        '---',
        '',
        '# Lint MECE',
        '',
        '## When NOT to use',
        '',
        'Do not use this skill when editing YAML.',
        '',
      ].join('\n'),
    });
    const cliRes = lintCli(env, dir, '--json');
    expect(cliRes.status, cliRes.out).toBe(0);
    const combined = (cliRes.stdout || '') + '\n' + (cliRes.stderr || '');
    expect(combined).toContain('BODY_NEGATIVE_POLLUTION');
    expect(combined).toContain('MECE_USE_WHEN_ALIAS');

    // Grader drift -> EVAL_STALE; missing evals/ -> EVAL_SUITE_UNAVAILABLE
    const graded = writeSkill(root, 'graded-lint', {
      'SKILL.md': FM('graded-lint', 'Graded skill lint demo.') + '# Graded\n\nInstructions.\n',
      'evals/manifest.json': JSON.stringify({ schema_version: 1, skill: 'graded-lint', pass_threshold: 0.9, tasks: [{ id: 't1', file: 'tasks/t1.json' }] }) + '\n',
      'evals/tasks/t1.json': JSON.stringify({ id: 't1', prompt: 'Check graded lint demo.' }) + '\n',
      'evals/grader.mjs': 'export const ok = true;\n',
    });
    const skillSha = computeSkillContentDigest(graded);
    const suiteSha = computeSuiteDigest(graded).digest;
    const mdPath = path.join(graded, 'SKILL.md');
    fs.writeFileSync(
      mdPath,
      fs.readFileSync(mdPath, 'utf8').replace(
        '\n---\n',
        [
          '',
          'authored_by: anthropic/claude-opus-5-5',
          'updated_at: "2026-12-11"',
          'eval:',
          '  score: 0.95',
          '  panel:',
          '    - anthropic/claude-opus-5-5',
          '  date: "2026-12-11"',
          '  pass: true',
          '  skill_sha256: "' + skillSha + '"',
          '  closure_sha256: "' + EMPTY_CLOSURE_SHA256 + '"',
          '  suite_sha256: "' + suiteSha + '"',
          '  run_id: "run-lint-1"',
          '  source: "gskills-eval"',
          '---',
          '',
        ].join('\n'),
      ),
    );
    expect(lintSkillFolder(graded).findings.filter((f) => f.rule === 'provenance/EVAL_STALE')).toEqual([]);
    fs.writeFileSync(path.join(graded, 'evals', 'grader.mjs'), 'export const ok = false;\n');
    expect(lintSkillFolder(graded).findings.some((f) => f.rule === 'provenance/EVAL_STALE' && f.reason === 'suite_sha256_mismatch')).toBe(true);
    fs.rmSync(path.join(graded, 'evals'), { recursive: true, force: true });
    expect(lintSkillFolder(graded).findings.some((f) => f.rule === 'provenance/EVAL_SUITE_UNAVAILABLE')).toBe(true);
  });

  test('mine lint enforces strict UTF-8, manifest task freshness, exec-bit freshness, composes namespace isolation, and EACCES resilience', () => {
    const root = testDir('mine-lint-b1-b5-');
    const lockedDirs = [];
    try {
      // B1: invalid UTF-8 bytes in SKILL.md fail lintSkillFolder with provenance/PROVENANCE_UNREADABLE; valid UTF-8 passes
      const badUtf8 = path.join(root, 'bad-utf8');
      fs.mkdirSync(badUtf8, { recursive: true });
      fs.writeFileSync(
        path.join(badUtf8, 'SKILL.md'),
        Buffer.concat([
          Buffer.from('---\nname: bad-utf8\ndescription: Valid header.\n---\n\n# Body\n', 'utf8'),
          Buffer.from([0x96, 0x80, 0x0a]),
        ]),
      );
      const badRes = lintSkillFolder(badUtf8);
      expect(badRes.ok).toBe(false);
      expect(badRes.findings.some((f) => f.rule === 'provenance/PROVENANCE_UNREADABLE' && f.severity === 'error')).toBe(true);

      const goodUtf8 = writeSkill(root, 'good-utf8', {
        'SKILL.md': FM('good-utf8', 'Clean UTF-8 skill description.') + '# Clean\n\nValid UTF-8 — ok.\n',
      });
      const goodRes = lintSkillFolder(goodUtf8);
      expect(goodRes.ok).toBe(true);
      expect(goodRes.findings.some((f) => f.rule === 'provenance/PROVENANCE_UNREADABLE')).toBe(false);

      // B2 + B3 + B5 through lintSkillFolder
      const suiteSkill = writeSkill(root, 'suite-lint', {
        'SKILL.md': FM('suite-lint', 'Runs script with manifest tasks.') + '# Suite\n\nRun ./scripts/start.\n',
        'scripts/start': '#!/bin/sh\necho ok\n',
        'evals/manifest.json': JSON.stringify({ schema_version: 1, skill: 'suite-lint', pass_threshold: 0.9, tasks: [{ id: 't1', file: 'runs/task.json' }] }) + '\n',
        'evals/runs/task.json': JSON.stringify({ id: 't1', prompt: 'Base prompt' }) + '\n',
        'evals/runs/scratch.log': 'staged log\n',
        'evals/runs/helper.mjs': 'export const ok = true;\n',
        'evals/tasks/unreferenced.log': 'inert scratch\n',
      });
      const scriptFile = path.join(suiteSkill, 'scripts', 'start');
      fs.chmodSync(scriptFile, 0o755);
      const sSha = computeSkillContentDigest(suiteSkill);
      const eSha = computeSuiteDigest(suiteSkill).digest;
      fs.writeFileSync(
        path.join(suiteSkill, 'SKILL.md'),
        [
          '---',
          'name: suite-lint',
          'description: Runs script with manifest tasks.',
          'authored_by: anthropic/claude-opus-5-5',
          'updated_at: "2026-12-11"',
          'eval:',
          '  score: 0.95',
          '  panel:',
          '    - anthropic/claude-opus-5-5',
          '  date: "2026-12-11"',
          '  pass: true',
          '  skill_sha256: "' + sSha + '"',
          '  closure_sha256: "' + EMPTY_CLOSURE_SHA256 + '"',
          '  suite_sha256: "' + eSha + '"',
          '  run_id: "run-ml-1"',
          '  source: "gskills-eval"',
          '---',
          '',
          '# Suite',
          '',
          'Run ./scripts/start.',
          '',
        ].join('\n'),
      );
      // Unreferenced unstaged task scratch stays inert
      fs.writeFileSync(path.join(suiteSkill, 'evals', 'tasks', 'unreferenced.log'), 'updated inert scratch\n');
      expect(lintSkillFolder(suiteSkill).findings.filter((f) => f.rule === 'provenance/EVAL_STALE' || f.rule === 'provenance/EVAL_SUITE_UNAVAILABLE')).toEqual([]);

      // Editing staged evals/runs/helper.mjs or evals/runs/scratch.log triggers EVAL_STALE
      fs.writeFileSync(path.join(suiteSkill, 'evals', 'runs', 'helper.mjs'), 'export const ok = false;\n');
      expect(lintSkillFolder(suiteSkill).findings.some((f) => f.rule === 'provenance/EVAL_STALE' && f.reason === 'suite_sha256_mismatch')).toBe(true);
      fs.writeFileSync(path.join(suiteSkill, 'evals', 'runs', 'helper.mjs'), 'export const ok = true;\n');

      fs.writeFileSync(path.join(suiteSkill, 'evals', 'runs', 'scratch.log'), 'mutated staged log\n');
      expect(lintSkillFolder(suiteSkill).findings.some((f) => f.rule === 'provenance/EVAL_STALE' && f.reason === 'suite_sha256_mismatch')).toBe(true);
      fs.writeFileSync(path.join(suiteSkill, 'evals', 'runs', 'scratch.log'), 'staged log\n');

      // Editing manifest task under evals/runs/ triggers EVAL_STALE
      fs.writeFileSync(path.join(suiteSkill, 'evals', 'runs', 'task.json'), JSON.stringify({ id: 't1', prompt: 'Changed prompt' }) + '\n');
      expect(lintSkillFolder(suiteSkill).findings.some((f) => f.rule === 'provenance/EVAL_STALE' && f.reason === 'suite_sha256_mismatch')).toBe(true);
      fs.writeFileSync(path.join(suiteSkill, 'evals', 'runs', 'task.json'), JSON.stringify({ id: 't1', prompt: 'Base prompt' }) + '\n');

      // Dropping exec bit on scripts/start triggers EVAL_STALE
      fs.chmodSync(scriptFile, 0o644);
      expect(lintSkillFolder(suiteSkill).findings.some((f) => f.rule === 'provenance/EVAL_STALE' && f.reason === 'skill_sha256_mismatch')).toBe(true);
      fs.chmodSync(scriptFile, 0o755);

      // Unreadable evals/ subdir degrades cleanly to EVAL_SUITE_UNAVAILABLE without throwing
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const sub = path.join(suiteSkill, 'evals', 'no-read');
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(path.join(sub, 'a.json'), '{}\n');
        fs.chmodSync(sub, 0o000);
        lockedDirs.push(sub);
        const res = lintSkillFolder(suiteSkill);
        expect(res.findings.some((f) => f.rule === 'provenance/EVAL_SUITE_UNAVAILABLE')).toBe(true);
      }

      // B4: partner:helper required dep with only bare helper emits EVAL_STALE closure_unavailable
      writeSkill(root, 'helper', { 'SKILL.md': FM('helper', 'Bare helper.') + '# Helper\n' });
      const nsSkill = writeSkill(root, 'ns-parent', {
        'SKILL.md': [
          '---',
          'name: ns-parent',
          'description: Requires external namespaced helper.',
          'authored_by: anthropic/claude-opus-5-5',
          'updated_at: "2026-12-11"',
          'composes:',
          '  - skill: partner:helper',
          '    mode: required',
          'eval:',
          '  score: 0.95',
          '  panel:',
          '    - anthropic/claude-opus-5-5',
          '  date: "2026-12-11"',
          '  pass: true',
          '  skill_sha256: "' + 'a'.repeat(64) + '"',
          '  closure_sha256: "' + 'b'.repeat(64) + '"',
          '  suite_sha256: "' + 'c'.repeat(64) + '"',
          '  run_id: "run-ns-1"',
          '  source: "gskills-eval"',
          '---',
          '',
          '# NS Parent',
          '',
        ].join('\n'),
      });
      expect(lintSkillFolder(nsSkill).findings.some((f) => f.rule === 'provenance/EVAL_STALE' && f.reason === 'closure_unavailable')).toBe(true);
    } finally {
      for (const d of lockedDirs) {
        try { fs.chmodSync(d, 0o755); } catch {}
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('C3 legacy when_to_use admission: empty and 600-char scalars warn locally and pass isolated bin/gskills mine add --local-only, while repo lint blocks them and malformed/new-key rejections remain errors', () => {
    const root = testDir('mine-lint-c3-when-to-use');
    try {
      const { env, gs } = makeHome(root);
      const binPath = path.join(REPO, 'bin', 'gskills');
      const addEnv = {
        ...env,
        PATH: path.dirname(bun()) + ':' + (env.PATH ?? process.env.PATH ?? ''),
        GSKILLS_STATE_ROOT: path.join(root, 'resolver-state'),
      };
      const addLocal = (skillDir) => run(binPath, ['mine', 'add', skillDir, '--local-only', '--json'], addEnv);

      // Copy locked registry + coverage into a mini repo to prove repo lint still blocks legacy when_to_use
      const miniRepo = path.join(root, 'mini-repo');
      for (const file of ['config/locked-upstream-skills.json', 'coverage/gbrain-skills.json']) {
        fs.mkdirSync(path.dirname(path.join(miniRepo, file)), { recursive: true });
        fs.copyFileSync(path.join(REPO, file), path.join(miniRepo, file));
      }

      // 1. Legacy empty string, bare empty scalar, and 600-char string when_to_use:
      //    warning locally in lintSkillFolder, accepted by isolated bin/gskills mine add --local-only,
      //    and BLOCKED by repo tools/check provenance rule.
      const longWhen = 'Use when compiling repeatable release checklists. '.repeat(13).trim();
      expect(longWhen.length).toBeGreaterThan(590);
      const legacyCases = [
        ['legacy-empty-quoted', 'when_to_use: ""'],
        ['legacy-empty-bare', 'when_to_use:'],
        ['legacy-long-600', 'when_to_use: "' + longWhen + '"'],
      ];
      for (const [slug, whenLine] of legacyCases) {
        const md = '---\nname: ' + slug + '\ndescription: Legacy local skill admission check.\n' + whenLine + '\n---\n\n# ' + slug + '\n\nSteps.\n';
        const localDir = writeSkill(path.join(root, 'staging'), slug, { 'SKILL.md': md });
        const lintRes = lintSkillFolder(localDir);
        expect(lintRes.ok, slug + ' should pass mine lint locally').toBe(true);
        expect(lintRes.errors).toBe(0);
        const wFinding = lintRes.findings.find((f) => f.rule === 'provenance/MECE_WHEN_TO_USE_INVALID');
        expect(wFinding, slug + ' should emit MECE_WHEN_TO_USE_INVALID warning').toMatchObject({ severity: 'warning' });
        expect(wFinding.fix).toContain('when_to_use');

        const addRes = addLocal(localDir);
        expect(addRes.status, slug + ' bin/gskills mine add --local-only failed: ' + addRes.out).toBe(0);
        const payload = JSON.parse(addRes.stdout.trim().split('\n').filter(Boolean).at(-1));
        expect(payload.skill).toBe(slug);
        expect(payload.local_only).toBe(true);
        expect(fs.existsSync(path.join(gs, 'skills', slug, 'SKILL.md'))).toBe(true);

        writeSkill(path.join(miniRepo, 'skills'), slug, { 'SKILL.md': md });
      }

      const repoCheck = check(miniRepo, { only: ['provenance'] });
      for (const [slug] of legacyCases) {
        expect(
          repoCheck.findings.some((f) => f.path === 'skills/' + slug + '/SKILL.md' && f.code === 'MECE_WHEN_TO_USE_INVALID'),
          'repo check must still block ' + slug,
        ).toBe(true);
      }

      // 2. Prior malformed input rejections, structural checks, and newly introduced Wave-1 key validation STAY fail-closed!
      const rejectCases = [
        ['bad-when-array', 'when_to_use:\n  - item one', 'load-check/b/frontmatter-shape'],
        ['bad-when-control', 'when_to_use: "bad\\u0007bell"', 'load-check/b/control-chars'],
        ['bad-unquoted-date', 'authored_by: human/maintainer\nupdated_at: 2026-12-11', 'provenance/PROVENANCE_DATE_INVALID'],
        ['bad-author-key', 'authored_by: unknown-lab/model-9\nupdated_at: "2026-12-11"', 'provenance/PROVENANCE_AUTHOR_INVALID'],
        ['bad-do-not-use', 'do_not_use_when: []', 'provenance/MECE_DO_NOT_USE_INVALID'],
      ];
      for (const [slug, extraFm, expectedRule] of rejectCases) {
        const md = '---\nname: ' + slug + '\ndescription: Negative rejection check.\n' + extraFm + '\n---\n\n# ' + slug + '\n\nSteps.\n';
        const badDir = writeSkill(path.join(root, 'staging'), slug, { 'SKILL.md': md });
        const lintRes = lintSkillFolder(badDir);
        expect(lintRes.ok, slug + ' must fail mine lint').toBe(false);
        expect(lintRes.findings.some((f) => f.rule === expectedRule && f.severity === 'error'), slug + ' missing expected error ' + expectedRule).toBe(true);

        const addRes = addLocal(badDir);
        expect(addRes.status, slug + ' bin/gskills mine add --local-only must refuse').toBe(1);
        expect(jsonError(addRes)?.code).toBe('GSKILLS_MINE_ADMISSION');
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
