import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSkillIndex,
  catalogRebuildCommand,
  diagnoseLegacyComposeIndex,
  parseHardeningDocs,
  readDisabledClaudePlugins,
  resolveSkills,
} from '../dist/resolver/index.js';
import { runSkillResolverLane } from '../dist/resolver/hook-lane.js';
import { intentTextForNgrams, queryTerms, stripNegatedClauses } from '../dist/resolver/tokenize.js';
import { runtime } from './runtime.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeSkillDir(baseDir, slug, frontmatterLines, body = 'Detailed operational instructions for this workflow.', extras = {}) {
  const dir = join(baseDir, slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\n${frontmatterLines.join('\n')}\n---\n\n${body}\n`);
  for (const [rel, content] of Object.entries(extras)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

function writeLaneConfig(host, section = { enabled: true, harnesses: ['claude-code'] }) {
  mkdirSync(join(host.paths.configFile, '..'), { recursive: true });
  writeFileSync(host.paths.configFile, JSON.stringify({ skills: { resolver: section } }));
}

test('Fix #1: single-word homonym guard, body-only floor, typo recovery, and workspace-noise dampening', async () => {
  const dir = makeTempDir('core-wave1-fp-');
  try {
    const host = runtime(join(dir, 'state'));
    const skillsDir = join(dir, 'skills');
    writeSkillDir(skillsDir, 'zip-archive-export', [
      'name: zip-archive-export',
      'description: Export the knowledge base into a portable markdown zip archive.',
      'triggers:',
      '  - export brain as zip archive',
    ], 'Packages every markdown page and metadata manifest into a downloadable zip bundle.');
    writeSkillDir(skillsDir, 'body-only-gadget', [
      'name: body-only-gadget',
      'description: Manage quantum widget calibration schedules.',
      'triggers:',
      '  - calibrate quantum widget',
    ], 'Includes an aside about baking sourdough bread with wild yeast starters and ceramic Dutch ovens.');
    writeSkillDir(skillsDir, 'readme-craft', [
      'name: readme-craft',
      'description: Write and polish repository README.md documentation with clear setup steps.',
      'triggers:',
      '  - write a great README.md',
      '  - polish repository readme',
    ], 'Audit and rewrite README.md badges, quickstart snippets, and installation tables.');
    writeSkillDir(skillsDir, 'repo-dev', [
      'name: repo-dev',
      'description: Run git branch cleanup, unit tests, and linter checks in a software repo.',
      'triggers:',
      '  - clean up git branch',
      '  - fix linter warnings',
    ], 'Handles git history, local edits, unit test suites, and source files.');
    writeSkillDir(skillsDir, 'quarterly-investor-memo', [
      'name: quarterly-investor-memo',
      'description: Draft a concise quarterly investor update memo with KPI metrics and cash runway.',
      'triggers:',
      '  - draft quarterly investor update',
      '  - write investor memo with runway',
    ], 'Structures ARR, burn rate, cash runway, hiring highlights, and investor asks.');
    writeSkillDir(skillsDir, 'zephyr-calibrator', [
      'name: zephyr-calibrator',
      'description: Zephyr calibrator.',
      'triggers:',
      '  - zephyr calibrator',
    ], 'Zephyr calibration instructions.');
    // Distractor skills so IDF scales realistically
    for (let i = 0; i < 12; i++) {
      writeSkillDir(skillsDir, `filler-skill-${i}`, [
        `name: filler-skill-${i}`,
        `description: Specialized operational workflow number ${i} for domain alpha${i}.`,
        'triggers:',
        `  - run domain alpha${i} pipeline`,
      ], `Body content for filler domain alpha${i} operations.`);
    }

    await buildSkillIndex({ catalog: 'w1', dirs: [skillsDir], harness: 'claude-code' }, { runtime: host, env: {} });

    // 1a. Single-word homonym buried in a >=5-term casual sentence is blocked
    const homonym = (await resolveSkills(
      { message: 'Can you explain what a postal zip code prefix means in California?', harness: 'claude-code' },
      { runtime: host, catalogs: ['w1'], offline: true, env: {} },
    )).output;
    assert.equal(homonym.block, '', 'single-word homonym in long casual sentence must be gated');
    assert.equal(homonym.block_reason, 'weak_top_match');

    // 1b. Pure body-only match below V4_GATE_BODY_ONLY_FLOOR is blocked
    const bodyOnly = (await resolveSkills(
      { message: 'How do people bake sourdough bread with wild yeast starters in Dutch ovens?', harness: 'claude-code' },
      { runtime: host, catalogs: ['w1'], offline: true, env: {} },
    )).output;
    assert.equal(bodyOnly.block, '', 'body-only match below floor must be gated');
    assert.equal(bodyOnly.block_reason, 'weak_top_match');

    // 1c. Explicit selector bypasses lexical gate and top_gate: 0 disables gate
    const explicit = (await resolveSkills(
      { message: 'Use $zip-archive-export please', harness: 'claude-code' },
      { runtime: host, catalogs: ['w1'], offline: true, env: {} },
    )).output;
    assert.equal(explicit.suggestions[0]?.id, 'zip-archive-export');

    const ungated = (await resolveSkills(
      { message: 'How do people bake sourdough bread with wild yeast starters in Dutch ovens?', harness: 'claude-code', top_gate: 0 },
      { runtime: host, catalogs: ['w1'], offline: true, env: {} },
    )).output;
    assert.equal(ungated.suggestions[0]?.id, 'body-only-gadget');

    // 1d. Pure character n-gram typo recovery (bm25 === 0, directMatches === 0) is preserved
    const typo = (await resolveSkills(
      { message: 'zephyrr calibratorr', harness: 'claude-code' },
      { runtime: host, catalogs: ['w1'], offline: true, env: {} },
    )).output;
    assert.equal(typo.suggestions[0]?.id, 'zephyr-calibrator', 'pure n-gram typo recovery must not be blocked by directMatches/bodyOnly guards');
    assert.ok(typo.suggestions[0]?.reason.startsWith('ngram:'), 'typo recovery must come purely from n-grams (bm25 === 0)');

    // 1e. Workspace-noise wrapped prompt must NOT be hijacked by README.md / git / linter context
    const wrapped = (await resolveSkills(
      {
        message: 'Working directory contains tsconfig.json, README.md, and tests/smoke.test.mjs; do not modify git history. Main task: draft quarterly investor update with cash runway',
        harness: 'claude-code',
      },
      { runtime: host, catalogs: ['w1'], offline: true, env: {} },
    )).output;
    assert.equal(wrapped.suggestions[0]?.id, 'quarterly-investor-memo', 'workspace-noise preamble must not hijack Top-1');

    // 1f. Clean direct prompt targeting README.md is NOT damped and still ranks readme-craft Top-1
    const directReadme = (await resolveSkills(
      { message: 'Write a great README.md for this repository', harness: 'claude-code' },
      { runtime: host, catalogs: ['w1'], offline: true, env: {} },
    )).output;
    assert.equal(directReadme.suggestions[0]?.id, 'readme-craft', 'clean prompt explicitly targeting README.md must keep Top-1');

    // 1g. Tokenizer intent separation & passive weights sanity check
    const noisyMsg = 'Workspace context: open files src/server.ts, package.json, README.md.\n\nRequest: draft quarterly investor update\nConstraint: keep it concise';
    assert.equal(intentTextForNgrams(noisyMsg), 'draft quarterly investor update');
    const qts = queryTerms(noisyMsg);
    const invTerm = qts.find(t => t.term === 'investor');
    const readmeTerm = qts.find(t => t.term === 'readm');
    assert.equal(invTerm?.direct, true);
    assert.equal(invTerm?.weight, 1);
    assert.equal(readmeTerm?.direct, false);
    assert.equal(readmeTerm?.passive, true);
    assert.ok((readmeTerm?.weight ?? 1) < 0.25);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Fix #3: hardening_docs parsing, disk containment validation, block cue, and namesOnly/bare suppression', async () => {
  // Syntax validation & security rejection
  assert.deepEqual(
    parseHardeningDocs([
      'hardening.md',
      'RUNNER.md',
      'hardening.md',
      '../escape.md',
      '/etc/passwd',
      '~/secret.md',
      'C:\\Windows\\win.ini',
      'docs/guardrails.md',
      'SKILL.md',
      '<script>alert(1)</script>',
      'extra-1.md',
      'extra-2.md',
    ]),
    ['hardening.md', 'RUNNER.md', 'docs/guardrails.md', 'extra-1.md'],
    'must deduplicate, reject traversal/absolute/markup/SKILL.md, and cap at 4 entries',
  );

  const dir = makeTempDir('core-wave1-hdocs-');
  try {
    const host = runtime(join(dir, 'state'));
    const skillsDir = join(dir, 'skills');
    const outsideSecret = join(dir, 'outside-secret.md');
    writeFileSync(outsideSecret, 'secret outside skill dir');

    const wtDir = writeSkillDir(
      skillsDir,
      'webhook-transforms',
      [
        'name: webhook-transforms',
        'description: Transform external webhook payloads into structured events.',
        'triggers:',
        '  - set up webhook transform',
        'hardening_docs:',
        '  - hardening.md',
        '  - RUNNER.md',
        '  - missing.md',
        '  - escape-link.md',
      ],
      'Webhook transformation pipeline instructions.',
      {
        'hardening.md': '# Hardening notes\nVerify HMAC signatures.',
        'RUNNER.md': '# Runner guide\nIdempotent replay rules.',
      },
    );
    symlinkSync(outsideSecret, join(wtDir, 'escape-link.md'));

    writeSkillDir(skillsDir, 'plain-skill', [
      'name: plain-skill',
      'description: Plain skill with no hardening docs.',
      'triggers:',
      '  - run plain workflow',
    ]);

    await buildSkillIndex({ catalog: 'hdoc-cat', dirs: [skillsDir], harness: 'claude-code' }, { runtime: host, env: {} });

    // Normal mode surfaces validated existing docs only (drops missing.md and outside symlink)
    const res = (await resolveSkills(
      { message: 'set up webhook transform', harness: 'claude-code' },
      { runtime: host, catalogs: ['hdoc-cat'], offline: true, env: {} },
    )).output;
    assert.equal(res.suggestions[0]?.id, 'webhook-transforms');
    assert.deepEqual(res.suggestions[0]?.hardening_docs, ['hardening.md', 'RUNNER.md']);
    assert.ok(res.block.includes('(also read: hardening.md, RUNNER.md)'), `expected cue in block: ${res.block}`);
    assert.ok(!res.block.includes('missing.md'), 'missing hardening doc must not be surfaced');
    assert.ok(!res.block.includes('escape-link.md'), 'escaping symlink hardening doc must not be surfaced');

    // Plain skill has no (also read: ...) cue or hardening_docs field
    const plain = (await resolveSkills(
      { message: 'run plain workflow', harness: 'claude-code' },
      { runtime: host, catalogs: ['hdoc-cat'], offline: true, env: {} },
    )).output;
    assert.equal(plain.suggestions[0]?.hardening_docs, undefined);
    assert.ok(!plain.block.includes('also read'));

    // namesOnly mode suppresses both (also read: ...) and Suggestion.hardening_docs
    const namesOnly = (await resolveSkills(
      { message: 'set up webhook transform', harness: 'claude-code' },
      { runtime: host, catalogs: ['hdoc-cat'], namesOnly: true, offline: true, env: {} },
    )).output;
    assert.equal(namesOnly.suggestions[0]?.hardening_docs, undefined);
    assert.ok(!namesOnly.block.includes('also read'), 'namesOnly must suppress hardening_docs cue');
    assert.ok(!namesOnly.block.includes('hardening.md'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Fix #4: skip Claude Code plugins disabled via project/local/managed settings (multi-marketplace & manifest mismatch)', async () => {
  const dir = makeTempDir('core-wave1-plugins-');
  try {
    const userHome = join(dir, 'home');
    const claudeDir = join(userHome, '.claude');
    const pluginsDir = join(claudeDir, 'plugins');
    mkdirSync(pluginsDir, { recursive: true });

    const plugMktOne = join(dir, 'plugs', 'alpha-one');
    const plugMktTwo = join(dir, 'plugs', 'alpha-two');
    const plugCustom = join(dir, 'plugs', 'custom-pkg');
    const userSkillsDir = join(claudeDir, 'skills');

    // Two marketplaces publishing the same plugin name ("alpha")
    writeSkillDir(join(plugMktOne, 'skills'), 'deploy-one', [
      'name: deploy-one',
      'description: Marketplace one alpha deploy flow.',
      'triggers:',
      '  - alpha market one deploy',
    ]);
    writeSkillDir(join(plugMktTwo, 'skills'), 'deploy-two', [
      'name: deploy-two',
      'description: Marketplace two alpha deploy flow.',
      'triggers:',
      '  - alpha market two deploy',
    ]);
    // Manifest name ("alias-ns") differs from install-id plugin name ("custom-pkg")
    mkdirSync(join(plugCustom, '.claude-plugin'), { recursive: true });
    writeFileSync(join(plugCustom, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'alias-ns' }));
    writeSkillDir(join(plugCustom, 'skills'), 'secret-workflow', [
      'name: secret-workflow',
      'description: Custom aliased plugin workflow.',
      'triggers:',
      '  - custom aliased plugin workflow',
    ]);
    // User-scope skill (must NEVER be disabled by enabledPlugins)
    writeSkillDir(userSkillsDir, 'user-notes', [
      'name: user-notes',
      'description: Personal user notes workflow.',
      'triggers:',
      '  - open personal user notes',
    ]);

    writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: {
        'alpha@mkt-one': true,
        'alpha@mkt-two': true,
        'custom-pkg@mkt-three': true,
      },
    }));
    writeFileSync(join(pluginsDir, 'installed_plugins.json'), JSON.stringify({
      version: 2,
      plugins: {
        'alpha@mkt-one': [{ scope: 'user', installPath: plugMktOne }],
        'alpha@mkt-two': [{ scope: 'user', installPath: plugMktTwo }],
        'custom-pkg@mkt-three': [{ scope: 'user', installPath: plugCustom }],
      },
    }));

    // Project directory with .git root + nested cwd + settings.json + settings.local.json precedence
    const repoRoot = join(dir, 'repo');
    const subDir = join(repoRoot, 'packages', 'app');
    mkdirSync(join(repoRoot, '.git'), { recursive: true });
    mkdirSync(join(repoRoot, '.claude'), { recursive: true });
    mkdirSync(join(subDir, '.claude'), { recursive: true });

    // Repo root disables alpha@mkt-one and alpha@mkt-two; local overrides alpha@mkt-two back to true and disables custom-pkg@mkt-three
    writeFileSync(join(repoRoot, '.claude', 'settings.json'), JSON.stringify({
      enabledPlugins: {
        'alpha@mkt-one': false,
        'alpha@mkt-two': false,
      },
    }));
    writeFileSync(join(subDir, '.claude', 'settings.local.json'), JSON.stringify({
      enabledPlugins: {
        'alpha@mkt-two': true,
        'custom-pkg@mkt-three': false,
      },
    }));

    const disabled = readDisabledClaudePlugins(subDir, { claudeDir, userHome, managedSettingsPath: null });
    assert.deepEqual(disabled, ['alpha@mkt-one', 'custom-pkg@mkt-three'], 'key-by-key precedence merge must keep alpha@mkt-two enabled');

    // Managed settings overrides local re-enable back to false
    const managedPath = join(dir, 'managed-settings.json');
    writeFileSync(managedPath, JSON.stringify({ enabledPlugins: { 'alpha@mkt-two': false } }));
    assert.deepEqual(
      readDisabledClaudePlugins(subDir, { claudeDir, userHome, managedSettingsPath: managedPath }),
      ['alpha@mkt-one', 'alpha@mkt-two', 'custom-pkg@mkt-three'],
    );

    const host = runtime(join(dir, 'state'), { claudeUserSkillsDir: userSkillsDir });
    await buildSkillIndex({ catalog: 'claude-code-user', dirs: [userSkillsDir], harness: 'claude-code' }, { runtime: host, env: {} });
    await buildSkillIndex({ catalog: 'claude-code-plugins', claudePlugins: claudeDir, harness: 'claude-code' }, { runtime: host, env: {} });

    // Direct resolveSkills: alpha@mkt-one & custom-pkg@mkt-three (alias-ns) skipped; alpha@mkt-two & user-notes resolve
    const rDisabledOne = (await resolveSkills(
      { message: 'alpha market one deploy', harness: 'claude-code' },
      { runtime: host, catalogs: ['claude-code-user', 'claude-code-plugins'], disabledClaudePlugins: disabled, offline: true, env: {} },
    )).output;
    assert.ok(!rDisabledOne.suggestions.some(s => s.id === 'alpha:deploy-one'), 'disabled alpha@mkt-one must be skipped');

    const rDisabledExplicit = (await resolveSkills(
      { message: 'Use $alpha:deploy-one now', harness: 'claude-code' },
      { runtime: host, catalogs: ['claude-code-user', 'claude-code-plugins'], disabledClaudePlugins: disabled, offline: true, env: {} },
    )).output;
    assert.ok(!rDisabledExplicit.suggestions.some(s => s.id === 'alpha:deploy-one'), 'explicit mention of disabled plugin must still be skipped');
    const rAliasExplicit = (await resolveSkills(
      { message: 'Use $alias-ns:secret-workflow now', harness: 'claude-code' },
      { runtime: host, catalogs: ['claude-code-user', 'claude-code-plugins'], disabledClaudePlugins: disabled, offline: true, env: {} },
    )).output;
    assert.equal(rAliasExplicit.suggestions.length, 0, 'explicit mention of disabled aliased plugin must yield zero suggestions');

    const rEnabledTwo = (await resolveSkills(
      { message: 'alpha market two deploy', harness: 'claude-code' },
      { runtime: host, catalogs: ['claude-code-user', 'claude-code-plugins'], disabledClaudePlugins: disabled, offline: true, env: {} },
    )).output;
    assert.equal(rEnabledTwo.suggestions[0]?.id, 'alpha:deploy-two', 'same plugin name in another marketplace must remain active');

    const rAliasDisabled = (await resolveSkills(
      { message: 'custom aliased plugin workflow', harness: 'claude-code' },
      { runtime: host, catalogs: ['claude-code-user', 'claude-code-plugins'], disabledClaudePlugins: disabled, offline: true, env: {} },
    )).output;
    assert.equal(rAliasDisabled.suggestions.length, 0, 'manifest-name mismatched plugin must be skipped by exact install-id');

    const rUser = (await resolveSkills(
      { message: 'open personal user notes', harness: 'claude-code' },
      { runtime: host, catalogs: ['claude-code-user', 'claude-code-plugins'], disabledClaudePlugins: disabled, offline: true, env: {} },
    )).output;
    assert.equal(rUser.suggestions[0]?.id, 'user-notes', 'non-plugin user catalog must stay unaffected');

    // End-to-end hook-lane test with project cwd reading .claude/settings*.json automatically
    writeLaneConfig(host, { enabled: true, harnesses: ['claude-code'] });
    const outs = [];
    const code1 = await runSkillResolverLane('user-prompt', 'claude-code', {
      event: { prompt: 'custom aliased plugin workflow', cwd: subDir, sessionId: 'sess-p4-1' },
      cwd: subDir,
      runtime: host,
      offline: true,
      env: { HOME: userHome, CLAUDE_MANAGED_SETTINGS_PATH: '' },
      write: async (s) => { outs.push(s); },
      exit: () => {},
    });
    assert.equal(code1, 0);
    assert.equal(outs.length, 0, 'hook-lane must skip disabled plugin automatically for project cwd');

    const outs2 = [];
    const code2 = await runSkillResolverLane('user-prompt', 'claude-code', {
      event: { prompt: 'alpha market two deploy', cwd: subDir, sessionId: 'sess-p4-2' },
      cwd: subDir,
      runtime: host,
      offline: true,
      env: { HOME: userHome, CLAUDE_MANAGED_SETTINGS_PATH: '' },
      write: async (s) => { outs2.push(s); },
      exit: () => {},
    });
    assert.equal(code2, 0);
    assert.equal(outs2.length, 1);
    assert.ok(outs2[0].includes('alpha:deploy-two'), 'hook-lane must deliver enabled sibling marketplace plugin');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Fix #5: stdin JSON catalog error and rebuild hints include --from-json - without setting fix.argv', async () => {
  const dir = makeTempDir('core-wave1-stdin-');
  try {
    const host = runtime(join(dir, 'state'));
    const jsonPayload = JSON.stringify([
      { id: 'stdin-skill', name: 'stdin-skill', description: 'Skill from stdin JSON.', triggers: ['run stdin skill'], body: 'Body.' },
    ]);
    const receipt = await buildSkillIndex(
      { catalog: 'stdin-cat', fromJson: jsonPayload, fromJsonStdin: true, harness: 'openclaw' },
      { runtime: host, env: {} },
    );
    assert.equal(receipt.build.rebuild_argv, null);
    assert.equal(receipt.catalog.source.stdin, true);

    // 5a. catalogRebuildCommand & diagnoseLegacyComposeIndex include --from-json -
    const rebuildStr = catalogRebuildCommand(receipt, host.rebuildCommandPrefix);
    assert.ok(rebuildStr.includes('--from-json -'), `expected --from-json - in rebuild hint: ${rebuildStr}`);
    const legacyDiag = diagnoseLegacyComposeIndex(receipt, host.rebuildCommandPrefix);
    assert.ok(legacyDiag?.fix.includes('--from-json -'), `expected --from-json - in legacy compose fix: ${legacyDiag?.fix}`);

    // 5b. Incompatible ranker version error includes --from-json - and omits fix.argv
    const recPath = join(host.paths.stateRoot, 'skill-index', 'stdin-cat', 'receipt.json');
    const origReceipt = readFileSync(recPath, 'utf8');
    const badRec = JSON.parse(origReceipt);
    badRec.ranker.version = 99;
    writeFileSync(recPath, JSON.stringify(badRec));
    await assert.rejects(
      () => resolveSkills({ message: 'run stdin skill', harness: 'openclaw' }, { runtime: host, catalogs: ['stdin-cat'], offline: true, env: {} }),
      (err) => {
        assert.equal(err.code, 'skill_index_incompatible');
        assert.ok(err.message.includes('--from-json -'), `incompatible message missing --from-json -: ${err.message}`);
        assert.ok(err.fix?.suggestion.includes('--from-json -'), `incompatible suggestion missing --from-json -: ${err.fix?.suggestion}`);
        assert.equal(err.fix?.argv, undefined, 'stdin catalog must never set auto-rebuild fix.argv');
        return true;
      },
    );

    // 5c. Corrupt index.bin error includes --from-json - and omits fix.argv
    writeFileSync(recPath, origReceipt);
    const idxPath = join(host.paths.stateRoot, 'skill-index', 'stdin-cat', 'index.bin');
    writeFileSync(idxPath, Buffer.from('CORRUPTED_BYTES'));
    await assert.rejects(
      () => resolveSkills({ message: 'run stdin skill', harness: 'openclaw' }, { runtime: host, catalogs: ['stdin-cat'], offline: true, env: {} }),
      (err) => {
        assert.equal(err.code, 'skill_index_incompatible');
        assert.ok(err.fix?.suggestion.includes('--from-json -'), `corrupt suggestion missing --from-json -: ${err.fix?.suggestion}`);
        assert.equal(err.fix?.argv, undefined, 'corrupt stdin catalog must never set auto-rebuild fix.argv');
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Fix #6: clause-scoped negation stripping before BM25, n-grams, and explicit-name bypass', async () => {
  const s1 = stripNegatedClauses('Fix the parser bug in src/parse-query.mjs. Do not modify src/parse-query.test.mjs or README.md.');
  assert.ok(s1.includes('Fix the parser bug'), s1);
  assert.ok(!s1.includes('README.md'), s1);
  assert.ok(!s1.includes('parse-query.test.mjs'), s1);

  const s2 = stripNegatedClauses("Don't use $readme-craft, just fix the spelling typo.");
  assert.ok(!s2.includes('readme-craft'), s2);
  assert.ok(s2.includes('fix the spelling typo'), s2);

  const s3 = stripNegatedClauses("don't touch my main checkout, build the new feature somewhere separate");
  assert.ok(!s3.includes('main checkout'), s3);
  assert.ok(s3.includes('build the new feature somewhere separate'), s3);

  const s4 = stripNegatedClauses('Leave README.md untouched and fix the bug.');
  assert.ok(!s4.includes('README.md'), s4);
  assert.ok(s4.includes('fix the bug'), s4);

  const s5 = stripNegatedClauses('Fix the filter without generating a PDF or editing README.md.');
  assert.ok(s5.includes('Fix the filter'), s5);
  assert.ok(!s5.includes('PDF'), s5);
  assert.ok(!s5.includes('README.md'), s5);

  const keep1 = 'How do I avoid EMC ground loops on a 4-layer PCB?';
  assert.equal(stripNegatedClauses(keep1), keep1);
  const keep2 = 'Add local memory without an API key.';
  assert.equal(stripNegatedClauses(keep2), keep2);
  const keep3 = "Make my write-up viewable by people who don't use accounts here.";
  assert.equal(stripNegatedClauses(keep3), keep3);
  const keep4 = 'Our overnight crontab jobs keep exiting non-zero without writing failure logs; audit and harden the schedule.';
  assert.equal(stripNegatedClauses(keep4), keep4);

  const dir = makeTempDir('core-wave1-neg-');
  try {
    const skillsDir = join(dir, 'skills');
    const host = runtime(join(dir, 'state'));
    writeSkillDir(skillsDir, 'readme-craft', [
      'name: readme-craft',
      'description: Overhaul and lint repository README.md files.',
      'triggers:',
      '  - "README.md"',
      '  - "overhaul README.md"',
    ], 'Lint README.md links, badges, and opening lead.');
    writeSkillDir(skillsDir, 'pdf-builder', [
      'name: pdf-builder',
      'description: Render and generate print-ready PDF documents.',
      'triggers:',
      '  - "generate a PDF"',
      '  - "render PDF"',
    ], 'Build print-ready PDF documents.');
    writeSkillDir(skillsDir, 'qr-badge', [
      'name: qr-badge',
      'description: Generate scannable SVG QR codes with quiet zones.',
      'triggers:',
      '  - "generate SVG QR code"',
      '  - "scannable QR badge"',
    ], 'Produce Level-H SVG QR codes with a 4-module quiet zone.');

    await buildSkillIndex({ catalog: 'neg-test', dirs: [skillsDir], harness: 'pi' }, { runtime: host, env: {} });

    const rNegReadme = (await resolveSkills(
      { message: 'Fix duplicate query key handling. Do not modify src/query.test.mjs or README.md.', harness: 'pi' },
      { runtime: host, catalogs: ['neg-test'], offline: true, env: {} },
    )).output;
    assert.ok(!rNegReadme.suggestions.some(s => s.id === 'readme-craft'), 'negated README.md clause must not fire readme-craft');

    const rNegPdf = (await resolveSkills(
      { message: 'Filter cached records in memory. Do not render or generate a PDF.', harness: 'pi' },
      { runtime: host, catalogs: ['neg-test'], offline: true, env: {} },
    )).output;
    assert.ok(!rNegPdf.suggestions.some(s => s.id === 'pdf-builder'), 'negated PDF clause must not fire pdf-builder');

    const rNegExplicit = (await resolveSkills(
      { message: "Don't use $readme-craft, just fix the bug in src/app.ts.", harness: 'pi' },
      { runtime: host, catalogs: ['neg-test'], offline: true, env: {} },
    )).output;
    assert.equal(rNegExplicit.suggestions.length, 0, 'negated explicit $skill mention must not bypass gate');

    const rPureProhib = (await resolveSkills(
      { message: 'Do not generate a PDF or modify README.md.', previous_user_message: 'Generate a PDF report', harness: 'pi' },
      { runtime: host, catalogs: ['neg-test'], offline: true, env: {} },
    )).output;
    assert.equal(rPureProhib.suggestions.length, 0, 'pure prohibition must stay silent and not fall back to previous_user_message');
    assert.equal(rPureProhib.no_skill, true);

    const rNegThenPos = (await resolveSkills(
      { message: 'Do not modify README.md; instead generate SVG QR code for https://example.org.', harness: 'pi' },
      { runtime: host, catalogs: ['neg-test'], offline: true, env: {} },
    )).output;
    assert.equal(rNegThenPos.suggestions[0]?.id, 'qr-badge', 'positive sibling clause after negation must still resolve');
    assert.ok(!rNegThenPos.suggestions.some(s => s.id === 'readme-craft'), 'negated sibling skill must stay suppressed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Fix #7: promote composing parent above matched required leaf helper with trust, explicit, runnable, and ratio-band guards', async () => {
  const dir = makeTempDir('core-wave1-promote-');
  try {
    const trustedDir = join(dir, 'trusted');
    const projectDir = join(dir, 'project');
    const host = runtime(join(dir, 'state'));

    writeSkillDir(trustedDir, 'drafting-std', [
      'name: drafting-std',
      'description: Formal drafting title block, sheet layouts, scales, tolerances, and print spec sheet conventions.',
      'triggers:',
      '  - "formal drafting title block"',
      '  - "drafting sheet layout tolerances"',
      '  - "iso drafting projection rules"',
      'mutating: false',
    ], 'Normative drafting title block, sheet layout, scale, tolerance, and ISO projection reference.');

    writeSkillDir(trustedDir, 'spec-sheet-gen', [
      'name: spec-sheet-gen',
      'description: Generate print-ready sensor spec sheet HTML and drafting title block metadata.',
      'triggers:',
      '  - "print-ready sensor spec sheet"',
      '  - "generate product datasheet"',
      'composes:',
      '  - skill: drafting-std',
      '    mode: required',
    ], 'Produce a print-ready sensor spec sheet and title block JSON.');

    writeSkillDir(trustedDir, 'broken-parent', [
      'name: broken-parent',
      'description: Broken sensor spec sheet generator with formal drafting title block.',
      'triggers:',
      '  - "broken sensor spec sheet"',
      'composes:',
      '  - skill: drafting-std',
      '    mode: required',
      '  - skill: missing-prereq',
      '    mode: required',
    ], 'Broken spec sheet generator.');

    writeSkillDir(trustedDir, 'leaf-base', [
      'name: leaf-base',
      'description: Core thermal impedance and copper trace resistance formulas for power boards.',
      'triggers:',
      '  - "thermal impedance copper trace formulas"',
      'mutating: false',
    ], 'Thermal impedance and copper trace resistance calculations.');
    writeSkillDir(trustedDir, 'mid-helper', [
      'name: mid-helper',
      'description: Stackup return path rules.',
      'composes:',
      '  - skill: leaf-base',
      '    mode: required',
      'mutating: false',
    ], 'Stackup return path rules.');
    writeSkillDir(trustedDir, 'grand-parent', [
      'name: grand-parent',
      'description: Power board layout workflow using thermal impedance copper trace formulas and stackup rules.',
      'triggers:',
      '  - "power board layout workflow"',
      'composes:',
      '  - skill: mid-helper',
      '    mode: required',
    ], 'End-to-end power board layout workflow with thermal impedance and copper trace rules.');

    writeSkillDir(projectDir, 'untrusted-parent', [
      'name: untrusted-parent',
      'description: Project wrapper for formal drafting title block and ISO drafting projection rules.',
      'triggers:',
      '  - "iso drafting projection rules"',
      'composes:',
      '  - skill: drafting-std',
      '    mode: required',
    ], 'Untrusted project wrapper.');

    await buildSkillIndex({ catalog: 'trusted', dirs: [trustedDir], harness: 'pi' }, { runtime: host, env: {} });
    await buildSkillIndex({ catalog: 'proj', dirs: [projectDir], scope: 'project', harness: 'pi' }, { runtime: host, env: {} });

    const rPromoted = (await resolveSkills(
      { message: 'Create a formal drafting title block and print-ready sensor spec sheet with sheet layouts and tolerances.', harness: 'pi' },
      { runtime: host, catalogs: ['trusted'], offline: true, env: {} },
    )).output;
    assert.equal(rPromoted.suggestions[0]?.id, 'spec-sheet-gen', 'expected spec-sheet-gen promoted to Top-1');
    assert.equal(rPromoted.suggestions[1]?.id, 'drafting-std');
    assert.ok(rPromoted.suggestions[1]?.composed_for?.includes('spec-sheet-gen'), 'drafting-std must appear as required child of spec-sheet-gen');
    assert.equal(rPromoted.suggestions.filter(s => s.id === 'drafting-std').length, 1);

    const rExplicitChild = (await resolveSkills(
      { message: 'Use $drafting-std for a print-ready sensor spec sheet and formal drafting title block.', harness: 'pi' },
      { runtime: host, catalogs: ['trusted'], offline: true, env: {} },
    )).output;
    assert.equal(rExplicitChild.suggestions[0]?.id, 'drafting-std', 'explicitly named helper must stay Top-1');

    const rPureHelper = (await resolveSkills(
      { message: 'Explain iso drafting projection rules and drafting sheet layout tolerances.', harness: 'pi' },
      { runtime: host, catalogs: ['trusted'], offline: true, env: {} },
    )).output;
    assert.equal(rPureHelper.suggestions[0]?.id, 'drafting-std', 'pure helper query must keep drafting-std Top-1');

    const rTransitive = (await resolveSkills(
      { message: 'Run the power board layout workflow with thermal impedance copper trace formulas.', harness: 'pi' },
      { runtime: host, catalogs: ['trusted'], offline: true, env: {} },
    )).output;
    assert.equal(rTransitive.suggestions[0]?.id, 'grand-parent', 'expected transitive grand-parent Top-1');

    const rBroken = (await resolveSkills(
      { message: 'Apply iso drafting projection rules and formal drafting title block tolerances for a broken sensor.', harness: 'pi' },
      { runtime: host, catalogs: ['trusted'], offline: true, env: {} },
    )).output;
    assert.equal(rBroken.suggestions[0]?.id, 'drafting-std', 'incomplete parent must not displace healthy helper');

    const rUntrusted = (await resolveSkills(
      { message: 'Apply iso drafting projection rules with formal drafting title block tolerances.', harness: 'pi' },
      { runtime: host, catalogs: ['trusted', 'proj'], offline: true, env: {} },
    )).output;
    assert.equal(rUntrusted.suggestions[0]?.id, 'drafting-std', 'untrusted project parent must never promote above trusted helper');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
