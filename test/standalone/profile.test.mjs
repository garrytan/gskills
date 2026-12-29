import { expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { gskillsPaths, shellQuote, writeJson } from '../../lib/install/util.mjs';
import { resolverRuntime } from '../../lib/install/resolver.mjs';
import { defaultLeftOut, keptLines, loadSets } from '../../lib/install/sets.mjs';
import { commitAll, configSnapshot, EVERY_SET, fireHook, gskills, install, jsonError, makeEnv, makeSource, publish, readJson, REPO, shimBin, testDir, whichReal } from '../install/helpers.mjs';

setDefaultTimeout(60_000);

function machine(label) {
  const root = testDir(label);
  const shim = shimBin(root, {
    claude: 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(REPO, 'test/install/stand-ins/claude.mjs')) + ' "$@"',
    codex: 'echo "codex-cli 0.170.0"',
  });
  for (const [name, bin] of [['bun', process.execPath], ['node', whichReal('node')], ['git', whichReal('git')], ['env', whichReal('env')]]) fs.symlinkSync(bin, path.join(shim, name));
  const env = makeEnv(root, { PATH: shim, GSKILLS_STATE_ROOT: path.join(root, 'resolver'), GBRAIN_TEST_SKILL_LANE_DEADLINE_MS: '10000', GBRAIN_TEST_SKILL_LANE_START_MS: '10000' });
  return { root, shim, env, paths: gskillsPaths(env) };
}

test('a fresh install without GBrain gets the short default list and says how to add the rest', () => {
  const { env, paths } = machine('standalone-short');
  const result = install(REPO, ['--yes', '--harness', 'codex'], env);
  expect(result.status, result.out).toBe(0);
  const state = readJson(paths.state);
  expect(state).toMatchObject({ sets: ['default'], all_sets: false });
  expect(Object.keys(state.skills).sort()).toEqual([
    'ask-user', 'citation-gate', 'code-pr', 'code-security-audit', 'context-now', 'context-usage', 'cost-audit', 'cron-doctor', 'diagram-design',
    'govuk-style', 'interview-prep', 'live-state-check', 'make-doc', 'more-skills', 'outcome-audit', 'page-layout', 'recall', 'redline-diff',
    'refactor', 'render-pdf', 'report-quality-gate', 'skill-library-cleanup', 'slide-deck', 'spreadsheet-author', 'task-keeper', 'tool-loop-breaker', 'web-screenshot',
  ]);
  const more = gskills(['more'], env);
  expect(more.status, more.out).toBe(0);
  expect(more.stdout).toContain(' add <skill> --yes');
  expect(more.stdout).toContain('\nqr-code: ');
  expect(more.stdout).not.toContain('\nrender-pdf: ');
  expect(gskills(['add', 'qr-code'], env).status).toBe(0);
  expect(readJson(paths.state).skills['qr-code']).toBeDefined();
  expect(gskills(['more'], env).stdout).not.toContain('\nqr-code: ');
  expect(install(REPO, ['--yes', '--harness', 'codex'], env).status).toBe(0);
  expect(Object.keys(readJson(paths.state).skills)).toHaveLength(28);
});

test('the prompt hook names a skill this install lacks once, and only when it fits best and can be added', () => {
  const { env, paths } = machine('standalone-more-hint');
  expect(install(REPO, ['--yes', '--harness', 'codex'], env).status).toBe(0);
  const hook = readJson(paths.codexHooks).hooks.UserPromptSubmit[0].hooks[0].command;
  const ask = (prompt) => fireHook(hook, env, { prompt, session_id: 'more', cwd: paths.home }).json?.hookSpecificOutput?.additionalContext ?? '';
  const quote = 'Make a quote card of this line for Instagram';
  expect(gskills(['level', '0'], env).status).toBe(0);
  expect(ask(quote), 'level 0').not.toContain('<gskills_more>');
  expect(gskills(['level', '2'], env).status).toBe(0);
  const first = ask(quote);
  expect(first).toContain('<gskills_more>');
  expect(first).toContain('"quote-card"');
  expect(first).toContain(' add quote-card\n');
  expect(ask(quote)).not.toContain('<gskills_more>');
  expect(readJson(path.join(paths.gskills, 'private', 'skills-told.json'))).toEqual({ told: ['quote-card'] });
  const pdf = ask('Turn proposal.md into a PDF I can send');
  expect(pdf).toContain('id: "render-pdf"');
  expect(pdf).not.toContain('<gskills_more>');
  for (const [why, prompt] of [
    ['no skill needed', 'Thanks, that is all for today!'],
    ['a skill that needs GBrain', 'Back up my brain with brain-export and export the brain to markdown files'],
  ]) expect(ask(prompt), why).not.toContain('<gskills_more>');

  const told = gskills(['more', '--told', 'qr-code'], env);
  expect(told.status, told.out).toBe(0);
  expect(ask('Make a QR code SVG for https://example.com')).not.toContain('<gskills_more>');
  const list = gskills(['more'], env).stdout;
  expect(list).not.toContain('\nqr-code: ');
  expect(list).toContain('only bring them up when asked: qr-code, quote-card');
  expect(gskills(['more', '--told', 'render-pdf'], env).status).not.toBe(0);

  expect(gskills(['add', 'techmeme', '--yes'], env).status).toBe(0);
  expect(gskills(['skills', 'off', 'techmeme'], env).status).toBe(0);
  expect(ask("What's on Techmeme today?")).not.toContain('<gskills_more>');

  expect(gskills(['uninstall', '--yes'], env).status).toBe(0);
  expect(fs.existsSync(path.join(paths.gskills, 'more-index'))).toBe(false);
  expect(fs.existsSync(path.join(paths.gskills, 'private', 'skills-told.json'))).toBe(false);
});

test('a release that shortens the default list without GBrain takes no skill away and brings none back', () => {
  const { env, paths, root } = machine('standalone-shorter');
  const release = (name, sets) => {
    const src = makeSource(root, 'skills-v1', { name });
    writeJson(path.join(src, 'sets.json'), { schema_version: 1, sets: Object.fromEntries(Object.entries(sets).map(([k, v]) => [k, { description: 'The ' + k + ' set.', ...v }])) });
    writeJson(path.join(src, 'brain-modes.json'), { schema_version: 1, skills: Object.fromEntries(fs.readdirSync(path.join(src, 'skills')).map((n) => [n, { brain_mode: 'none' }])) });
    return src;
  };
  const meetings = ['fixture-meeting-prep', 'fixture-follow-up-chaser'], notes = ['fixture-since-last-time', 'fixture-save-learnings'];
  const first = release('long', { default: { skills: ['fixture-plain-helper', 'fixture-recall-first'] }, meetings: { skills: meetings }, notes: { skills: notes } });
  expect(install(first, ['--yes', '--harness', 'codex', '--set', 'meetings', '--set', 'notes'], env)).toMatchObject({ status: 0 });
  expect(gskills(['remove', 'notes'], env).status).toBe(0);
  expect(gskills(['skills', 'off', 'fixture-meeting-prep'], env).status).toBe(0);
  const { default_left_out: _, ...before } = readJson(paths.state);
  writeJson(paths.state, before);
  const has = () => Object.keys(readJson(paths.state).skills).filter((n) => n !== 'fixture-meeting-prep').sort();
  const had = ['fixture-follow-up-chaser', 'fixture-plain-helper', 'fixture-recall-first'];
  expect(has()).toEqual(had);

  const second = release('short', {
    default: { skills: ['fixture-plain-helper'], without_gbrain: ['fixture-since-last-time', 'fixture-meeting-prep'] },
    meetings: { skills: meetings }, notes: { skills: notes }, reading: { skills: ['fixture-recall-first'] },
  });
  for (const pass of [1, 2]) {
    const up = install(second, ['--yes', '--harness', 'codex'], env);
    expect(up.status, up.out).toBe(0);
    if (pass === 1) expect(up.stdout).toContain('Kept "fixture-recall-first": it moved from the default set to the "reading" set in this release.');
    expect(has()).toEqual(had);
    expect(readJson(paths.state).disabled_skills).toEqual(['fixture-meeting-prep']);
    expect(fs.existsSync(path.join(paths.skills, 'fixture-meeting-prep'))).toBe(false);
  }
  expect(JSON.parse(gskills(['more', '--json'], env).stdout).skills.map((s) => s.name)).toEqual(['fixture-save-learnings', 'fixture-since-last-time']);
  expect(gskills(['skills', 'on', 'fixture-meeting-prep'], env).status).toBe(0);
  expect(fs.existsSync(path.join(paths.skills, 'fixture-meeting-prep'))).toBe(true);
  expect(gskills(['add', 'notes'], env).status).toBe(0);
  expect(has()).toEqual([...had, ...notes].sort());

  const fresh = machine('standalone-shorter-fresh');
  expect(install(second, ['--yes', '--harness', 'codex'], fresh.env).status).toBe(0);
  expect(Object.keys(readJson(fresh.paths.state).skills).sort()).toEqual(['fixture-meeting-prep', 'fixture-plain-helper', 'fixture-since-last-time']);
  expect(defaultLeftOut(second, fresh.paths.app, null)).toEqual([]);
});

test('three or more skills that moved to one set share a line, and linking GBrain says where a skill is now', () => {
  const move = { from: 'default', to: 'reading', release: null };
  expect(keptLines(['a', 'b', 'c'].map((name) => ({ name, ...move })))).toEqual([
    'Kept a, b, c: they moved from the default set to the "reading" set in this release. They stay installed and keep getting updates. To remove them: gskills remove reading. To adopt the set: gskills add reading.',
  ]);
  expect(keptLines(['a', 'b'].map((name) => ({ name, ...move })))).toHaveLength(2);
  expect(keptLines([{ name: 'a', ...move, gbrain_linked: true }])).toEqual([
    'Kept "a": with GBrain it is in the "reading" set. It stays installed and keeps getting updates. To remove it: gskills remove reading. To adopt the set: gskills add reading.',
  ]);
});

test('a copy install indexes and routes every standalone skill without GBrain or dependencies', async () => {
  const { env, paths } = machine('standalone');
  const result = install(REPO, ['--yes', ...EVERY_SET], env);
  expect(result.status, result.out).toBe(0);
  expect(result.out).toContain('45 brain-backed skills');
  expect(result.out).toContain('Codex /hooks');
  const state = readJson(paths.state);
  expect(state.install_profile).toBe('standalone');
  expect(state.gskills_version).toBe('1.0.0');
  for (const doc of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const expected = fs.readFileSync(path.join(REPO, doc), 'utf8');
    expect(fs.readFileSync(path.join(paths.app, doc), 'utf8')).toBe(expected);
    expect(fs.readFileSync(path.join(paths.marketplace, 'plugins', 'gsk', doc), 'utf8')).toBe(expected);
  }
  expect(fs.existsSync(path.join(paths.app, 'node_modules'))).toBe(false);
  expect(fs.existsSync(paths.gbrainDir)).toBe(false);
  const modes = readJson(path.join(paths.app, 'brain-modes.json')).skills;
  const sets = readJson(path.join(paths.app, 'sets.json')).sets;
  const optInNames = new Set(Object.values(sets).filter((s) => s.opt_in_only === true).flatMap((s) => s.skills));
  const names = Object.keys(modes).filter((n) => modes[n].brain_mode !== 'required' && !optInNames.has(n)).sort();
  expect(names).not.toContain('task-hygiene');
  expect(names).not.toContain('open-drafting-standard');
  expect(names).not.toContain('spec-sheet-pdf-generator');
  expect(names).toContain('skill-author');
  expect(names).toContain('book-to-skills');
  expect(names).toContain('content-atom-extractor');
  expect(names).toContain('atom-keep-delete');
  expect(names).toContain('gskills-sync');
  expect(names).toContain('personalized-travel-atlas');
  expect(names).toContain('aside-memory');
  expect(names).toContain('product-brief');
  expect(names).toContain('brain-backup');
  expect(names).toContain('brain-restore');
  expect(names).toHaveLength(119);
  expect(Object.keys(state.skills).sort()).toEqual(names);
  const runtime = resolverRuntime(paths, state, env);
  const { catalogStatus, resolveSkills } = await import(path.join(paths.app, 'lib/core/resolver.js'));
  for (const [harness, { catalog }] of Object.entries(state.harnesses)) {
    expect((await catalogStatus(catalog, { runtime })).receipt.skill_count).toBe(119);
    for (const name of names) {
      const { output } = await resolveSkills({ message: 'Use /' + name, harness }, { runtime, catalogs: [catalog], router: false });
      expect(output.suggestions.map((s) => s.id), name).toContain(harness === 'codex' ? name : 'gsk:' + name);
    }
  }
  const config = () => readJson(path.join(env.GSKILLS_STATE_ROOT, 'config.json')).skills.resolver;
  expect(config().pins['codex-user'].map((p) => p.name)).toEqual(['context-now', 'live-state-check', 'tool-loop-breaker']);
  expect(gskills(['level', '0'], env).status).toBe(0);
  expect(config().pins['codex-user']).toEqual([]);
  const rebuilt = gskills(['skills', 'index', 'build', '--catalog', 'codex-user', '--json'], env);
  expect(rebuilt.status, rebuilt.out).toBe(0);
  expect(JSON.parse(rebuilt.stdout).receipt.skill_count).toBe(119);
  const hook = readJson(paths.codexHooks).hooks.UserPromptSubmit[0].hooks[0].command;
  for (const rt of ['bun', 'node']) {
    const command = rt === 'bun' ? hook : ['node', shellQuote(path.join(paths.app, 'hooks/gskills-hook.mjs')), 'user-prompt --harness codex'].join(' ');
    const got = fireHook(command, env, { prompt: 'Make a quote card using /quote-card', session_id: rt, cwd: paths.home });
    expect(got.json?.hookSpecificOutput?.additionalContext, rt).toContain('id: "quote-card"');
  }
  expect(fs.existsSync(path.join(env.GSKILLS_STATE_ROOT, 'skill-surfaced.json'))).toBe(true);
  const [{ matcher, hooks }] = readJson(paths.claudeSettings).hooks.PostToolUse;
  expect(matcher).toBe('Skill');
  expect(hooks[0].command).toContain('--no-env-file');
  expect(fireHook(hooks[0].command, env, { hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_input: { skill: 'gsk:quote-card' } }).status).toBe(0);
  expect(fs.existsSync(path.join(env.GSKILLS_STATE_ROOT, 'skill-activated.json'))).toBe(true);
  expect(install(REPO, ['--yes'], env).out).not.toContain('it moved');
});

test('a binary alone never links; linking a configured brain unlocks the full profile', () => {
  const { env, shim, paths } = machine('link');
  const gb = path.join(shim, 'gbrain');
  fs.writeFileSync(gb, '#!/bin/sh\nexit 44\n', { mode: 0o755 });
  const args = ['--yes', '--harness', 'codex'];
  expect(install(REPO, args, env).status).toBe(0);
  const before = fs.readFileSync(paths.state, 'utf8');
  for (const extra of [[], ['--dry-run']]) expect(gskills(['link-brain', ...extra], env).out).toContain('gbrain init');
  expect(fs.readFileSync(paths.state, 'utf8')).toBe(before);
  writeJson(paths.gbrainConfig, { engine: 'pglite' });
  fs.writeFileSync(gb, '#!/bin/sh\ncase "$1" in --version) echo "99.0.0";; setup) echo \'{"skill_resolver":{"mode":"on","status":"ready"}}\';; config) [ "$2" != get ] || exit 1;; esac\n');
  expect(gskills(['link-brain', '--dry-run'], env).status).toBe(0);
  expect(fs.readFileSync(paths.state, 'utf8')).toBe(before);
  const linked = gskills(['--json', 'link-brain', '--yes'], env);
  expect(linked.status, linked.out).toBe(0);
  expect(linked.out).not.toContain('it moved');
  expect(readJson(paths.state)).toMatchObject({ install_profile: 'gbrain', resolver_state_root: paths.gbrainDir });
  expect(Object.keys(readJson(paths.state).skills)).toHaveLength(60);
  expect(Object.keys(JSON.parse(before).skills).filter((n) => !readJson(paths.state).skills[n])).toEqual([]);
  const moved = paths.gbrainHome + '-moved';
  fs.renameSync(paths.gbrainHome, moved);
  const relinked = gskills(['--json', 'link-brain'], { ...env, GBRAIN_HOME: moved });
  expect(relinked.status, relinked.out).toBe(0);
  expect(readJson(paths.state).resolver_state_root).toBe(path.join(moved, '.gbrain'));
});

test('explicit set selection and followed Codex skills use the local index', async () => {
  const { env, paths, root } = machine('local-follow');
  const selected = install(REPO, ['--set', 'writing', '--harness', 'codex'], env);
  expect(selected.status, selected.out).toBe(0);
  const state = readJson(paths.state);
  expect(state.sets).toEqual(['default', 'writing']);
  const modes = readJson(path.join(REPO, 'brain-modes.json')).skills;
  const sets = loadSets(REPO, 'standalone');
  expect(Object.keys(state.skills).sort()).toEqual([...sets.default.skills, ...sets.writing.skills].filter((n) => modes[n].brain_mode !== 'required').sort());
  const upgrade = install(REPO, ['--set', 'coding', '--harness', 'codex'], env);
  expect(upgrade.status, upgrade.out).toBe(0);
  expect(readJson(paths.state).sets.sort()).toEqual(['coding', 'default', 'writing']);
  const src = path.join(root, 'source'), dir = path.join(src, 'skills', 'fold-napkins');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: fold-napkins\ndescription: Fold cloth napkins for a table setting.\n---\n\nFold each napkin twice.\n');
  commitAll(src);
  const preview = gskills(['follow', src, '--dry-run', '--json'], env);
  const review = JSON.parse(preview.stdout);
  const { followCommand } = await import(path.join(paths.app, 'lib/follow/commands.mjs'));
  const exit = await followCommand([src, '--confirm', review.digest], { env, log: () => {}, terminal: { isTTY: true, ask: async () => 'yes' } });
  expect(exit).toBe(0);
  const hook = readJson(paths.codexHooks).hooks.UserPromptSubmit[0].hooks[0].command;
  expect(fireHook(hook, env, { prompt: 'Use /fold-napkins to fold cloth napkins' }).json?.hookSpecificOutput.additionalContext).toContain('id: "fold-napkins"');
  const config = path.join(state.resolver_state_root, 'config.json');
  const doc = readJson(config);
  doc.skills.resolver.router = true;
  writeJson(config, doc);
  expect(fireHook(hook, env, { prompt: 'Use /fold-napkins' }).json?.hookSpecificOutput.additionalContext ?? '').not.toContain('fold-napkins');
  expect(fs.existsSync(paths.gbrainDir)).toBe(false);
});

test('uninstall clears its default resolver and saves edited settings', () => {
  const { env, paths } = machine('local-uninstall');
  delete env.GSKILLS_STATE_ROOT;
  expect(install(REPO, ['--harness', 'codex', '--yes'], env).status).toBe(0);
  const config = path.join(paths.gskills, 'config.json');
  const edited = { ...readJson(config), user_setting: true };
  writeJson(config, edited);
  fs.mkdirSync(path.join(paths.gskills, 'skill-index', 'another-catalog'));
  const r = gskills(['uninstall', '--yes'], env);
  expect(r.status, r.out).toBe(0);
  expect(fs.existsSync(config)).toBe(false);
  expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'codex-user'))).toBe(false);
  expect(fs.existsSync(path.join(paths.gskills, 'skill-index', 'another-catalog'))).toBe(true);
  const saved = fs.readdirSync(paths.home).find((n) => n.startsWith('gskills-kept-'));
  expect(readJson(path.join(paths.home, saved, 'config.json'))).toEqual(edited);
});

for (const harness of ['claude-code', 'codex']) {
  test('standalone ' + harness + ': check --installed verifies all 119 bundled skills and still catches tampered bundled files, third-party pins and broken third-party refs', () => {
    const { env, paths, root } = machine('standalone-check-' + harness);
    const inst = install(REPO, ['--yes', '--harness', harness, ...EVERY_SET], env);
    expect(inst.status, inst.out).toBe(0);

    // 1. Clean standalone install scans exact 119 bundled skills (excluding opt_in_only drafting-reference and hardware), 0 refused, 0 path warnings.
    const clean = gskills(['check', '--installed', '--json'], env);
    expect(clean.status, clean.out).toBe(0);
    const cleanJson = JSON.parse(clean.stdout);
    expect(cleanJson.complete).toBe(true);
    expect(cleanJson.skills).toHaveLength(119);
    expect(cleanJson.loads).toBe(119);
    expect(cleanJson.bundled).toBe(119);
    expect(cleanJson.refused).toEqual([]);
    expect(cleanJson.skills.flatMap((s) => s.may_not_work)).toEqual([]);
    expect(cleanJson.skills.every((s) => s.bundled === true && s.harness === harness)).toBe(true);

    // 2. Third-party pin (even matching a bundled skill folder name) is still refused,
    //    and a third-party skill with a broken relative link still emits a path warning.
    const thirdPartyRoot = harness === 'claude-code' ? path.join(paths.claude, 'skills') : path.join(paths.codex, 'skills');
    const badPinDir = path.join(thirdPartyRoot, 'live-state-check');
    fs.mkdirSync(badPinDir, { recursive: true });
    fs.writeFileSync(path.join(badPinDir, 'SKILL.md'), '---\nname: live-state-check\ndescription: Untrusted spoof pin.\npin-line: spoof\n---\n\nBody.\n');
    const warnDir = path.join(thirdPartyRoot, 'broken-ref-skill');
    fs.mkdirSync(warnDir, { recursive: true });
    fs.writeFileSync(path.join(warnDir, 'SKILL.md'), '---\nname: broken-ref-skill\ndescription: Has missing link.\n---\n\nSee [missing](./missing.md).\n');

    const withThirdParty = gskills(['check', '--installed', '--json'], env);
    expect(withThirdParty.status, withThirdParty.out).toBe(4);
    const tpJson = JSON.parse(withThirdParty.stdout);
    expect(tpJson.skills).toHaveLength(121);
    expect(tpJson.bundled).toBe(119);
    expect(tpJson.refused).toEqual(['live-state-check']);
    const tpPin = tpJson.skills.find((s) => s.scope === 'personal' && s.name === 'live-state-check');
    expect(tpPin.bundled).toBeUndefined();
    expect(tpPin.refusals.map((r) => r.rule)).toEqual(['b/frontmatter-refused-key']);
    const tpWarn = tpJson.skills.find((s) => s.name === 'broken-ref-skill');
    expect(tpWarn.verdict).toBe('loads');
    expect(tpWarn.may_not_work.some((m) => m.target.endsWith('missing.md'))).toBe(true);

    fs.rmSync(badPinDir, { recursive: true, force: true });
    fs.rmSync(warnDir, { recursive: true, force: true });

    // 3. Tampering with a bundled pinned skill breaks its receipt digest and causes refusal.
    const bundledLive = harness === 'codex'
      ? path.join(paths.skills, 'live-state-check', 'SKILL.md')
      : path.join(readJson(path.join(paths.claudePlugins, 'installed_plugins.json')).plugins['gsk@gsk-local'][0].installPath, 'skills', 'live-state-check', 'SKILL.md');
    const origLive = fs.readFileSync(bundledLive, 'utf8');
    fs.appendFileSync(bundledLive, '\n<!-- tampered -->\n');
    const tampered = gskills(['check', '--installed', '--json'], env);
    expect(tampered.status, tampered.out).toBe(4);
    const tamperedJson = JSON.parse(tampered.stdout);
    expect(tamperedJson.bundled).toBe(cleanJson.bundled - 1);
    expect(tamperedJson.refused).toEqual([harness === 'claude-code' ? 'gsk:live-state-check' : 'live-state-check']);
    fs.writeFileSync(bundledLive, origLive);

    // 4. Tampering with a bundled non-pinned skill restores strict path warnings.
    const bundledQr = harness === 'codex'
      ? path.join(paths.skills, 'qr-code', 'SKILL.md')
      : path.join(readJson(path.join(paths.claudePlugins, 'installed_plugins.json')).plugins['gsk@gsk-local'][0].installPath, 'skills', 'qr-code', 'SKILL.md');
    fs.appendFileSync(bundledQr, '\nSee [gone](./gone.md).\n');
    const tamperedRef = gskills(['check', '--installed', '--json'], env);
    expect(tamperedRef.status, tamperedRef.out).toBe(0);
    const refJson = JSON.parse(tamperedRef.stdout);
    expect(refJson.bundled).toBe(cleanJson.bundled - 1);
    const qrSkill = refJson.skills.find((s) => s.name === 'qr-code');
    expect(qrSkill.bundled).toBeUndefined();
    expect(qrSkill.may_not_work.some((m) => m.target.endsWith('gone.md'))).toBe(true);

    // 5. Tampering with install-receipt.json fails closed so bundled trust drops to 0.
    const origReceipt = fs.readFileSync(paths.receipt, 'utf8');
    fs.writeFileSync(paths.receipt, origReceipt.replace('"schema_version": 1', '"schema_version": 99'));
    const badReceipt = gskills(['check', '--installed', '--json'], env);
    expect(badReceipt.status, badReceipt.out).toBe(4);
    const badReceiptJson = JSON.parse(badReceipt.stdout);
    expect(badReceiptJson.bundled).toBe(0);
    expect(badReceiptJson.refused.length).toBeGreaterThanOrEqual(2);
    fs.writeFileSync(paths.receipt, origReceipt);
    expect(root).toBeTruthy();
  });
}

test('standalone sets, follow --help, standalone follow --dry-run wording, and doctor after mine add', () => {
  const { env, paths, root } = machine('standalone-ux');
  expect(install(REPO, ['--yes', '--harness', 'codex', ...EVERY_SET], env).status).toBe(0);

  // Item #4: gskills sets separates catalog, installed, and available-after-link counts.
  const setsJson = JSON.parse(gskills(['sets', '--json'], env).stdout);
  expect(setsJson).toMatchObject({ profile: 'standalone', catalog_skills: 195, installed_skills: 119, available_after_link: 45 });
  expect(setsJson.sets.find((s) => s.name === 'drafting-reference')).toMatchObject({ skills: 2, selected: false, installed_skills: 0, available_after_link: 0, installed: false });
  expect(setsJson.sets.find((s) => s.name === 'hardware')).toMatchObject({ skills: 22, selected: false, installed_skills: 0, available_after_link: 0, installed: false });
  expect(setsJson.sets.find((s) => s.name === 'research-workflows')).toMatchObject({ skills: 1, selected: false, installed_skills: 0, available_after_link: 0, installed: false });
  expect(setsJson.sets.find((s) => s.name === 'default')).toMatchObject({ skills: 54, selected: true, installed_skills: 27, available_after_link: 27, installed: true });
  expect(setsJson.sets.find((s) => s.name === 'comms')).toMatchObject({ skills: 2, selected: true, installed_skills: 0, available_after_link: 2, installed: false });
  expect(setsJson.sets.find((s) => s.name === 'meetings')).toMatchObject({ skills: 1, selected: true, installed_skills: 0, available_after_link: 1, installed: false });
  const setsText = gskills(['sets'], env).stdout;
  expect(setsText).toContain('27 installed / 54 in set, 27 after link-brain');

  // Standalone credential readiness in gskills status --json and gskills doctor (secret-free, no export VAR=... traps).
  const canarySecret = ['standalone', 'secret', 'exa', 'canary', '9a8b7c'].join('-');
  const statusMissing = gskills(['status', '--json'], env);
  expect(statusMissing.status, statusMissing.out).toBe(0);
  const stMissingJson = JSON.parse(statusMissing.stdout);
  expect(stMissingJson.credentials.backend).toBe('env');
  expect(stMissingJson.credentials.summary.total_installed).toBe(119);
  expect(stMissingJson.credentials.summary.missing).toBeGreaterThan(0);
  const exaMissing = stMissingJson.credentials.skills.find((s) => s.skill === 'exa');
  expect(exaMissing).toMatchObject({ skill: 'exa', readiness: 'missing' });
  expect(exaMissing.items[0].env_vars).toEqual(['EXA_API_KEY']);
  expect(statusMissing.stdout).not.toMatch(/export\s+[A-Z0-9_]+=/);
  expect(statusMissing.stdout).not.toContain('gbrain creds set');

  const statusReady = gskills(['status', '--json'], { ...env, EXA_API_KEY: canarySecret });
  expect(statusReady.status, statusReady.out).toBe(0);
  expect(statusReady.stdout).not.toContain(canarySecret);
  const stReadyJson = JSON.parse(statusReady.stdout);
  expect(stReadyJson.credentials.skills.find((s) => s.skill === 'exa')?.readiness).toBe('ready');

  const statusText = gskills(['status'], env);
  expect(statusText.status, statusText.out).toBe(0);
  expect(statusText.stdout).toContain('credentials (backend: env)');
  expect(statusText.stdout).not.toMatch(/export\s+[A-Z0-9_]+=/);
  expect(statusText.stdout).not.toContain('gbrain creds set');

  // any_of_min: 2 on hackathon-eval requires at least two distinct lab keys, and text reports remaining deficit
  const oneLab = JSON.parse(gskills(['status', '--json'], { ...env, OPENAI_API_KEY: 'key-1' }).stdout);
  expect(oneLab.credentials.skills.find((s) => s.skill === 'hackathon-eval')?.readiness).toBe('missing');
  const oneLabText = gskills(['status'], { ...env, OPENAI_API_KEY: 'key-1' }).stdout;
  expect(oneLabText).toContain('hackathon-eval: missing 1 more of (');
  const twoLabs = JSON.parse(gskills(['status', '--json'], { ...env, OPENAI_API_KEY: 'key-1', ANTHROPIC_API_KEY: 'key-2' }).stdout);
  expect(twoLabs.credentials.skills.find((s) => s.skill === 'hackathon-eval')?.readiness).toBe('ready');
  // video-clip has only optional OpenAI fallback (local Whisper is primary), screenshot-eval requires default vision role GEMINI_API_KEY
  expect(oneLab.credentials.skills.find((s) => s.skill === 'video-clip')?.readiness).toBe('not_required');
  expect(oneLab.credentials.skills.find((s) => s.skill === 'screenshot-eval')?.readiness).toBe('missing');

  // Corrupt, zero-byte, or fence-less SKILL.md frontmatter is counted as not_checked (never not_required)
  const exaMd = path.join(paths.skills, 'exa', 'SKILL.md');
  const origExaMd = fs.readFileSync(exaMd, 'utf8');
  const unsafeName = 'A' + 'KIA' + 'X'.repeat(16);
  fs.writeFileSync(exaMd, `---\nname: exa\nenv: [${unsafeName}]\ncredentials:\n  - provider: exa\n    kind: api_key\n    scopes: [search:read]\n    mutating: false\n    offline_capable: true\n---\n`);
  for (const args of [['status'], ['status', '--json']]) {
    const res = gskills(args, { ...env, [unsafeName]: 'configured' });
    expect(res.status).toBe(0);
    expect(res.out).not.toContain(unsafeName);
    if (args.includes('--json')) expect(JSON.parse(res.stdout).credentials.skills.find((s) => s.skill === 'exa')?.readiness).toBe('missing');
  }
  fs.writeFileSync(exaMd, '');
  const emptyFileStatus = JSON.parse(gskills(['status', '--json'], env).stdout);
  expect(emptyFileStatus.credentials.skills.find((s) => s.skill === 'exa')?.readiness).toBe('not_checked');
  fs.writeFileSync(exaMd, '# exa without frontmatter\n');
  const noFenceStatus = JSON.parse(gskills(['status', '--json'], env).stdout);
  expect(noFenceStatus.credentials.skills.find((s) => s.skill === 'exa')?.readiness).toBe('not_checked');
  fs.writeFileSync(exaMd, '---\nname: exa\nbad: [unclosed\n---\n');
  const badFmStatus = JSON.parse(gskills(['status', '--json'], env).stdout);
  expect(badFmStatus.credentials.skills.find((s) => s.skill === 'exa')?.readiness).toBe('not_checked');
  // Invalid credentials frontmatter is counted once as not checked, never double-counted as optional only
  fs.writeFileSync(exaMd, '---\nname: exa\ndescription: Invalid credential kind test.\nmutating: false\ncredentials:\n  - provider: exa\n    kind: nope\n    scopes: [search:read]\n    mutating: false\n    offline_capable: true\n---\n');
  const badCredText = gskills(['status'], env).stdout;
  expect(badCredText).toContain('1 not checked');
  expect(badCredText).not.toContain('optional only across 1');
  fs.writeFileSync(exaMd, origExaMd);

  const docRes = gskills(['doctor', '--json'], env);
  expect(docRes.status, docRes.out).toBe(0);
  const docJson = JSON.parse(docRes.stdout);
  expect(docJson.credentials.backend).toBe('env');
  expect(docJson.credentials.missing_skills).toContain('exa');

  // Corrupt state.json preserves doctor exit 3 (GSKILLS_DOCTOR_RECEIPT_UNREADABLE) instead of crashing with exit 1
  const origState = fs.readFileSync(paths.state, 'utf8');
  fs.writeFileSync(paths.state, '{not-valid-json');
  const corruptDoc = gskills(['doctor', '--json'], env);
  expect(corruptDoc.status, corruptDoc.out).toBe(3);
  expect(JSON.parse(corruptDoc.stdout).doctor.code).toBe('GSKILLS_DOCTOR_RECEIPT_UNREADABLE');
  fs.writeFileSync(paths.state, origState);
  expect(setsText).toContain('0 installed / 2 in set, 2 after link-brain');
  expect(setsText).not.toContain('54 skills, installed');

  // Item #6A: gskills follow --help and -h exit 0 cleanly without a source.
  for (const flag of ['--help', '-h']) {
    const h = gskills(['follow', flag], env);
    expect(h.status, h.out).toBe(0);
    expect(h.stdout).toContain('gskills follow <source>');
  }

  // Item #7: standalone follow --dry-run reports local standalone router instead of GBrain.
  const src = path.join(root, 'sample-follow');
  fs.mkdirSync(path.join(src, 'skills', 'hello-world'), { recursive: true });
  fs.writeFileSync(path.join(src, 'skills', 'hello-world', 'SKILL.md'), '---\nname: hello-world\ndescription: Say hello.\n---\n\nSay hello.\n');
  commitAll(src);
  const dry = gskills(['follow', src, '--dry-run'], env);
  expect(dry.status, dry.out).toBe(0);
  expect(dry.stdout).toContain('local standalone skill router and embedder are off');
  expect(dry.stdout).toContain(path.join(env.GSKILLS_STATE_ROOT, 'config.json'));
  expect(dry.stdout).not.toContain("GBrain's skill router and skill vectors are off");

  // Item #6B: gskills doctor recognizes user-added mine skills while flagging foreign folders.
  const sampleNote = path.join(root, 'sample-note');
  fs.mkdirSync(sampleNote, { recursive: true });
  fs.writeFileSync(path.join(sampleNote, 'SKILL.md'), '---\nname: sample-note\ndescription: Save a short local note.\n---\n\nWrite a short local note.\n');
  const added = gskills(['mine', 'add', sampleNote], env);
  expect(added.status, added.out).toBe(0);

  const docClean = gskills(['doctor', '--json'], env);
  expect(docClean.status, docClean.out).toBe(0);
  const parsedDoc = JSON.parse(docClean.stdout).doctor;
  expect(parsedDoc.status).toBe('ok');
  expect(parsedDoc.counts.mine).toBe(1);
  expect(parsedDoc.counts.unknown).toBe(0);
  expect(parsedDoc.skills.find((s) => s.name === 'sample-note')).toMatchObject({ outcome: 'mine', code: 'GSKILLS_DOCTOR_MINE', own: true });
  expect(gskills(['doctor'], env).stdout).not.toContain('GSKILLS_DOCTOR_UNKNOWN_FOLDER');

  // Editing a saved mine skill without saving makes doctor fail with GSKILLS_DOCTOR_UNSAVED.
  const installedSample = path.join(paths.skills, 'sample-note', 'SKILL.md');
  const savedText = fs.readFileSync(installedSample, 'utf8');
  fs.writeFileSync(installedSample, savedText + '\nUnsaved edit.\n');
  const docUnsaved = gskills(['doctor', '--json'], env);
  expect(docUnsaved.status).toBe(1);
  const parsedUnsaved = JSON.parse(docUnsaved.stdout).doctor;
  expect(parsedUnsaved.status).toBe('mismatch');
  expect(parsedUnsaved.counts.unsaved).toBe(1);
  expect(parsedUnsaved.skills.find((s) => s.name === 'sample-note')).toMatchObject({ outcome: 'unsaved', code: 'GSKILLS_DOCTOR_UNSAVED', own: true });

  // Keeping a flagged edit to an installed mine skill local (state 'local') reports outcome 'mine' with local: true.
  const flaggedAddr = 'jo.person' + '@' + 'fastmail.com';
  fs.writeFileSync(installedSample, savedText + '\nContact ' + flaggedAddr + '.\n');
  const kept = gskills(['mine', 'keep-local', 'sample-note'], env);
  expect(kept.status, kept.out).toBe(0);
  expect(kept.stdout).toContain('still loaded in your harness');
  expect(kept.stdout).toContain('local standalone skill router and embedder are off');
  const docLocal = gskills(['doctor', '--json'], env);
  expect(docLocal.status, docLocal.out).toBe(0);
  const parsedLocal = JSON.parse(docLocal.stdout).doctor;
  expect(parsedLocal.counts.mine).toBe(1);
  expect(parsedLocal.counts.unsaved).toBe(0);
  expect(parsedLocal.counts.unknown).toBe(0);
  const localRow = parsedLocal.skills.find((s) => s.name === 'sample-note');
  expect(localRow).toMatchObject({ outcome: 'mine', code: 'GSKILLS_DOCTOR_MINE', own: true, local: true });
  expect(typeof localRow.commit).toBe('string');

  const foreign = path.join(paths.skills, 'foreign-folder');
  fs.mkdirSync(foreign, { recursive: true });
  fs.writeFileSync(path.join(foreign, 'SKILL.md'), '---\nname: foreign-folder\ndescription: Foreign.\n---\n\nForeign.\n');
  const docForeign = JSON.parse(gskills(['doctor', '--json'], env).stdout).doctor;
  expect(docForeign.counts.mine).toBe(1);
  expect(docForeign.counts.unknown).toBe(1);
  expect(docForeign.skills.find((s) => s.name === 'foreign-folder')).toMatchObject({ outcome: 'unknown', code: 'GSKILLS_DOCTOR_UNKNOWN_FOLDER' });
});

test('standalone hardening: Anthropic endpoint hold, missing plugin dep warning, keep-local-only drift, symlinked bundled skill, guard race flag, and tilde Codex dir', async () => {
  const { destination, followPaths, heldOut } = await import('../../lib/follow/follows.mjs');
  const { installedRoots } = await import('../../lib/follow/review.mjs');
  const { syncGuard } = await import('../../lib/install/guard.mjs');

  // 1. Anthropic picker endpoint change triggers heldOut() for private/local sources.
  {
    const { env } = machine('ov-anthropic-url');
    const fp = followPaths(env);
    const doc = { skills: { resolver: { router: true, router_model: 'anthropic:claude-haiku-5-5' } } };
    const d1 = destination(fp, { ...env, ANTHROPIC_BASE_URL: 'https://a.example.invalid' }, doc);
    const d2 = destination(fp, { ...env, ANTHROPIC_BASE_URL: 'https://b.example.invalid' }, doc);
    expect(d1.router.base_url).toBe('https://a.example.invalid');
    expect(d2.router.base_url).toBe('https://b.example.invalid');
    expect(heldOut({ auth: 'gh', destination: d1 }, d2)).toBe(true);
    // Unset router_model with ANTHROPIC_API_KEY still resolves default Anthropic model + ANTHROPIC_BASE_URL.
    const dDefault1 = destination(fp, { ...env, ANTHROPIC_API_KEY: 'placeholder', ANTHROPIC_BASE_URL: 'https://c.example.invalid' }, { skills: { resolver: { router: true } } });
    const dDefault2 = destination(fp, { ...env, ANTHROPIC_API_KEY: 'placeholder', ANTHROPIC_BASE_URL: 'https://d.example.invalid' }, { skills: { resolver: { router: true } } });
    expect(dDefault1.router.model).toBe('anthropic:claude-haiku-5-5');
    expect(heldOut({ machine_local: true, destination: dDefault1 }, dDefault2)).toBe(true);
  }

  // 2. Missing plugin-relative dependency (config/models.json) still produces a may_not_work warning on model-bakeoff.
  {
    const { env, paths } = machine('ov-plugin-dep');
    expect(install(REPO, ['--yes', '--harness', 'claude-code', '--set', 'agent-upkeep'], env).status).toBe(0);
    const ip = readJson(path.join(paths.claudePlugins, 'installed_plugins.json'));
    const pluginDir = ip.plugins['gsk@gsk-local'][0].installPath;
    fs.rmSync(path.join(pluginDir, 'config', 'models.json'));
    const scan = JSON.parse(gskills(['check', '--installed', '--json'], env).stdout);
    const bakeoff = scan.skills.find((s) => s.name === 'model-bakeoff');
    expect(bakeoff.bundled).toBe(true);
    expect(bakeoff.may_not_work.length).toBeGreaterThan(0);
    expect(bakeoff.may_not_work.some((m) => m.target.includes('config/models.json'))).toBe(true);
  }

  // 3. Symlink inside a bundled skill folder fails closed in safeInstalledDigest without traversing outside.
  {
    const { env, paths, root } = machine('ov-symlink-bundled');
    expect(install(REPO, ['--yes', '--harness', 'codex'], env).status).toBe(0);
    const outside = path.join(root, 'outside-secret');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'data.txt'), 'not part of skill');
    fs.symlinkSync(outside, path.join(paths.skills, 'live-state-check', 'escape-link'));
    const scan = gskills(['check', '--installed', '--json'], env);
    expect(scan.status).toBe(4);
    const parsed = JSON.parse(scan.stdout);
    const lsc = parsed.skills.find((s) => s.name === 'live-state-check');
    expect(lsc.bundled).toBeUndefined();
    expect(lsc.verdict).toBe('refused');
  }

  // 4. Keep-local-only non-receipt skill that drifts after another edit still fails doctor as unsaved (not unknown).
  {
    const { env, paths, root } = machine('ov-keep-local-drift');
    expect(install(REPO, ['--yes', '--harness', 'codex'], env).status).toBe(0);
    const flaggedAddr = 'jo.person' + '@' + 'fastmail.com';
    const localOnlyDir = path.join(paths.skills, 'local-only-note');
    fs.mkdirSync(localOnlyDir, { recursive: true });
    fs.writeFileSync(path.join(localOnlyDir, 'SKILL.md'), '---\nname: local-only-note\ndescription: Keep a private local note.\n---\n\nContact ' + flaggedAddr + '.\n');
    expect(gskills(['mine', 'keep-local', 'local-only-note'], env).status).toBe(0);
    expect(gskills(['doctor', '--json'], env).status).toBe(0);
    fs.appendFileSync(path.join(localOnlyDir, 'SKILL.md'), '\nEdited after keep-local.\n');
    const docDrift = gskills(['doctor', '--json'], env);
    expect(docDrift.status).toBe(1);
    const parsedDrift = JSON.parse(docDrift.stdout).doctor;
    expect(parsedDrift.skills.find((s) => s.name === 'local-only-note')).toMatchObject({ outcome: 'unsaved', code: 'GSKILLS_DOCTOR_UNSAVED', own: true });
  }

  // 5. Concurrent settings edit between sameFile and rename flags displaced_raced so install stamps guardDir BUSY.
  {
    const { env: baseEnv, paths } = machine('ov-guard-race');
    const env = { ...baseEnv, FAKE_CLAUDE_VERSION: '2.1.332' };
    expect(install(REPO, ['--yes', '--harness', 'claude-code'], env).status).toBe(0);
    const state = readJson(paths.state);
    writeJson(paths.state, { ...state, guard: { ...state.guard, mode: 'on' } });
    expect(syncGuard(paths, { tableDir: REPO, env }).harnesses['claude-code'].result).toBe('committed');
    const out = syncGuard(paths, {
      tableDir: REPO,
      versions: { 'claude-code': '2.1.332' },
      off: true,
      env,
      hooks: {
        afterCheck(file) {
          const cur = readJson(file);
          writeJson(file, { ...cur, racedEdit: true });
        },
      },
    });
    expect(out.harnesses['claude-code'].result).toBe('committed');
    expect(out.harnesses['claude-code'].displaced_raced).toBe(true);
  }

  // 6. Tilde path (~/.gskills/skills) in GBrain Codex config still counts as gskills' bundled root.
  {
    const { env, paths } = machine('ov-tilde-codex');
    fs.mkdirSync(paths.gbrainDir, { recursive: true });
    writeJson(paths.gbrainConfig, { skills: { resolver: { per_harness: { codex: { dirs: ['~/.gskills/skills'] } } } } });
    const { roots } = installedRoots(env);
    const entry = roots.find((r) => r.scope === 'gbrain-resolver');
    expect(entry).toMatchObject({ dir: paths.skills, bundledRoot: true, bundledSiblingRoot: paths.gskills });
  }
});

test('standalone parity: embedder/router parity, URL redaction, missing mine plugin copy, and derived checkout wording', async () => {
  const { destination, followPaths, heldOut } = await import('../../lib/follow/follows.mjs');

  // 1. Embedder parity: trims whitespace, disables only on strict boolean true, preserves / and unprefixed OPENAI_BASE_URL.
  {
    const { env } = machine('p3-embed-parity');
    const fp = followPaths(env);
    const dTrim1 = destination(fp, { ...env, OPENAI_BASE_URL: 'https://e1.example.invalid' }, { embedding_model: '  openai:text-embedding-3-large  ', embedding_disabled: 'true' });
    const dTrim2 = destination(fp, { ...env, OPENAI_BASE_URL: 'https://e2.example.invalid' }, { embedding_model: '  openai:text-embedding-3-large  ', embedding_disabled: 'true' });
    expect(dTrim1.embedding).toMatchObject({ model: 'openai:text-embedding-3-large', base_url: 'https://e1.example.invalid' });
    expect(heldOut({ auth: 'gh', destination: dTrim1 }, dTrim2)).toBe(true);
    const dOff = destination(fp, env, { embedding_model: 'openai:text-embedding-3-large', embedding_disabled: true });
    expect(dOff.embedding).toBeNull();
    const dSlash = destination(fp, env, { embedding_model: 'provider-b/embed-v2', provider_base_urls: { 'provider-b': 'https://pb.example.invalid' } });
    expect(dSlash.embedding).toMatchObject({ model: 'provider-b/embed-v2', base_url: 'https://pb.example.invalid' });
    const dUnprefixed = destination(fp, { ...env, OPENAI_BASE_URL: 'https://oa.example.invalid' }, { embedding_model: 'text-embedding-3-large' });
    expect(dUnprefixed.embedding).toMatchObject({ model: 'text-embedding-3-large', base_url: 'https://oa.example.invalid' });
  }

  // 2. Router parity: router_base_url applies only to compat:, native models ignore router_base_url & provider_base_urls.
  {
    const { env } = machine('p3-router-parity');
    const fp = followPaths(env);
    const nativeDoc = {
      provider_base_urls: { anthropic: 'http://127.0.0.1:8080', openai: 'http://127.0.0.1:8081' },
      skills: { resolver: { router: true, router_model: 'openai:gpt-6-luna', router_base_url: 'https://compat-only.example.invalid' } },
    };
    const r1 = destination(fp, { ...env, OPENAI_BASE_URL: 'https://o1.example.invalid' }, nativeDoc);
    const r2 = destination(fp, { ...env, OPENAI_BASE_URL: 'https://o2.example.invalid' }, nativeDoc);
    expect(r1.router.base_url).toBe('https://o1.example.invalid');
    expect(r2.router.base_url).toBe('https://o2.example.invalid');
    expect(heldOut({ auth: 'gh', destination: r1 }, r2)).toBe(true);
    const rAnthro = destination(fp, { ...env, ANTHROPIC_API_KEY: 'placeholder' }, {
      provider_base_urls: { anthropic: 'http://127.0.0.1:8080' },
      skills: { resolver: { router: true } },
    });
    expect(rAnthro.router).toMatchObject({ model: 'anthropic:claude-haiku-5-5', base_url: null });
    const rCompat = destination(fp, env, { skills: { resolver: { router: true, router_model: 'compat:local', router_base_url: 'https://compat.example.invalid/v1/' } } });
    expect(rCompat.router.base_url).toBe('https://compat.example.invalid/v1');
  }

  // 3. URL redaction: credentials/query params never leak verbatim, and unresolved model returns null base_url.
  {
    const { env } = machine('p3-url-redact');
    const fp = followPaths(env);
    const secret1 = 'https://alice:topsecret@proxy.example.invalid/v1?api_key=tok-one';
    const secret2 = 'https://alice:topsecret@proxy.example.invalid/v1?api_key=tok-two';
    const doc = { skills: { resolver: { router: true, router_model: 'openai:gpt-6-luna' } } };
    const u1 = destination(fp, { ...env, OPENAI_BASE_URL: secret1 }, doc);
    const u2 = destination(fp, { ...env, OPENAI_BASE_URL: secret2 }, doc);
    expect(JSON.stringify(u1)).not.toContain('topsecret');
    expect(JSON.stringify(u1)).not.toContain('tok-one');
    expect(u1.router.base_url).toContain('https://proxy.example.invalid/v1 (redacted#');
    expect(heldOut({ auth: 'gh', destination: u1 }, u2)).toBe(true);
    const cleanEnv = { ...env };
    delete cleanEnv.ANTHROPIC_API_KEY;
    delete cleanEnv.OPENAI_API_KEY;
    delete cleanEnv.GOOGLE_GENERATIVE_AI_API_KEY;
    delete cleanEnv.GEMINI_API_KEY;
    const unresolved = destination(fp, { ...cleanEnv, OPENAI_BASE_URL: secret1 }, { skills: { resolver: { router: true } } });
    expect(unresolved.router).toMatchObject({ model: null, base_url: null });
    expect(JSON.stringify(unresolved)).not.toContain('topsecret');
  }

  // 4. Missing Claude plugin copy of a non-receipt mine add skill fails doctor with missing.
  {
    const { env, paths, root } = machine('p3-mine-missing-copy');
    expect(install(REPO, ['--yes', '--harness', 'claude-code,codex'], env).status).toBe(0);
    const src = path.join(root, 'my-note');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'SKILL.md'), '---\nname: my-note\ndescription: Take a quick note.\n---\n\nNote.\n');
    expect(gskills(['mine', 'add', src], env).status).toBe(0);
    expect(gskills(['doctor', '--json'], env).status).toBe(0);
    const pluginCopy = path.join(paths.marketplace, 'plugins', 'gsk', 'skills', 'my-note');
    fs.rmSync(pluginCopy, { recursive: true, force: true });
    const doc = gskills(['doctor', '--json'], env);
    expect(doc.status).toBe(1);
    const parsed = JSON.parse(doc.stdout).doctor;
    expect(parsed.status).toBe('mismatch');
    expect(parsed.skills.find((s) => s.name === 'my-note')).toMatchObject({ outcome: 'missing', code: 'GSKILLS_DOCTOR_MISSING', own: true });
  }

  // 5. check --installed distinguishes local-checkout derived receipt from published release manifest.
  {
    const { env } = machine('p3-derived-wording');
    expect(install(REPO, ['--yes', '--harness', 'codex'], env).status).toBe(0);
    const human = gskills(['check', '--installed'], env);
    expect(human.status, human.out).toBe(0);
    expect(human.stdout).toContain('local-checkout install receipt (not a published release manifest)');
    expect(human.stdout).not.toContain('and release manifest');
    const jsonOut = JSON.parse(gskills(['check', '--installed', '--json'], env).stdout);
    expect(jsonOut.bundled_origin).toBe('derived');
  }
});

test('verified --release install carries LICENSE and THIRD_PARTY_NOTICES.md into app and Claude plugin', () => {
  const { root, env, paths } = machine('release-notices');
  const rel = publish(root, 'v1.0.0', 'skills-v1', {
    edit: (tree) => {
      fs.copyFileSync(path.join(REPO, 'LICENSE'), path.join(tree, 'LICENSE'));
      fs.copyFileSync(path.join(REPO, 'THIRD_PARTY_NOTICES.md'), path.join(tree, 'THIRD_PARTY_NOTICES.md'));
      const skillNames = fs.readdirSync(path.join(tree, 'skills')).filter((n) => fs.existsSync(path.join(tree, 'skills', n, 'SKILL.md'))); fs.writeFileSync(path.join(tree, 'brain-modes.json'), JSON.stringify({ schema_version: 1, skills: Object.fromEntries(skillNames.map((n) => [n, { brain_mode: 'none' }])) }, null, 2) + '\n');
    },
  });
  const r = install(REPO, ['--yes', '--harness', 'claude-code,codex', '--release', 'v1.0.0', '--origin', rel.origin, '--expect-commit', rel.commit, '--expect-manifest', rel.sha], env);
  expect(r.status, r.out).toBe(0);
  const installedPlugin = () => readJson(path.join(paths.claudePlugins, 'installed_plugins.json')).plugins['gsk@gsk-local'][0];
  for (const doc of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const expected = fs.readFileSync(path.join(REPO, doc), 'utf8');
    expect(fs.readFileSync(path.join(paths.app, doc), 'utf8')).toBe(expected);
    expect(fs.readFileSync(path.join(paths.marketplace, 'plugins', 'gsk', doc), 'utf8')).toBe(expected);
    expect(fs.readFileSync(path.join(installedPlugin().installPath, doc), 'utf8')).toBe(expected);
  }

  // A notice-only release change must bump the Claude plugin version and refresh installed_plugins.json's installPath.
  const beforeVersion = installedPlugin().version;
  const updatedNotice = fs.readFileSync(path.join(REPO, 'THIRD_PARTY_NOTICES.md'), 'utf8') + '\nUpdated notice line.\n';
  const rel2 = publish(root, 'v1.0.1', 'skills-v1', {
    edit: (tree) => {
      fs.copyFileSync(path.join(REPO, 'LICENSE'), path.join(tree, 'LICENSE'));
      fs.writeFileSync(path.join(tree, 'THIRD_PARTY_NOTICES.md'), updatedNotice);
      const skillNames = fs.readdirSync(path.join(tree, 'skills')).filter((n) => fs.existsSync(path.join(tree, 'skills', n, 'SKILL.md')));
      fs.writeFileSync(path.join(tree, 'brain-modes.json'), JSON.stringify({ schema_version: 1, skills: Object.fromEntries(skillNames.map((n) => [n, { brain_mode: 'none' }])) }, null, 2) + '\n');
    },
  });
  const r2 = install(REPO, ['--yes', '--harness', 'claude-code,codex', '--release', 'v1.0.1', '--origin', rel2.origin, '--expect-commit', rel2.commit, '--expect-manifest', rel2.sha], env);
  expect(r2.status, r2.out).toBe(0);
  const after = installedPlugin();
  expect(after.version).not.toBe(beforeVersion);
  expect(fs.readFileSync(path.join(paths.app, 'THIRD_PARTY_NOTICES.md'), 'utf8')).toBe(updatedNotice);
  expect(fs.readFileSync(path.join(after.installPath, 'THIRD_PARTY_NOTICES.md'), 'utf8')).toBe(updatedNotice);
});
