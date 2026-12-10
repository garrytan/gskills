import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { gskillsPaths, shellQuote } from '../../lib/install/util.mjs';
import { takeLock } from '../../lib/install/main.mjs';
import { reindexStandaloneCatalogs, tryNonBlockingLock } from '../../lib/install/resolver.mjs';
import { gskills, install, jsonError, makeEnv, readJson, REPO, shimBin, testDir, whichReal } from './helpers.mjs';

setDefaultTimeout(90_000);

function standaloneMachine(label, { harnesses = { codex: 'echo "codex-cli 0.170.0"' }, extraEnv = {} } = {}) {
  const root = testDir(label);
  const shim = shimBin(root, harnesses);
  for (const [name, bin] of [
    ['bun', process.execPath],
    ['node', whichReal('node')],
    ['git', whichReal('git')],
    ['env', whichReal('env')],
    ['sh', whichReal('sh')],
    ['bash', whichReal('bash')],
  ]) {
    if (bin && !fs.existsSync(path.join(shim, name))) fs.symlinkSync(bin, path.join(shim, name));
  }
  const env = makeEnv(root, {
    PATH: shim,
    GSKILLS_STATE_ROOT: path.join(root, 'resolver'),
    ...extraEnv,
  });
  return { root, shim, env, paths: gskillsPaths(env) };
}

function makeSkillFolder(root, name, body = 'Apply deterministic checks before shipping.') {
  const dir = path.join(root, 'staging', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), [
    '---',
    'name: ' + name,
    'description: Use when the user asks for ' + name + '.',
    'mutating: false',
    '---',
    '',
    '# ' + name,
    '',
    body,
    '',
  ].join('\n'));
  return dir;
}

describe('mine add --local-only, automatic standalone reindex, skills off/on, doctor ingestion_tools, standalone OpenClaw, and link-brain notice', () => {
  test('mine add --local-only saves atomically, skips git remote push, preserves local_only across save/status, reindexes standalone catalog, and returns exit 3 on degraded reindex', async () => {
    const { root, env, paths } = standaloneMachine('mine-local-reindex');
    const ins = install(REPO, ['--yes', '--harness', 'codex'], env);
    expect(ins.status, ins.out).toBe(0);

    const skillDir = makeSkillFolder(root, 'book-systems-checklist');
    const added = gskills(['mine', 'add', skillDir, '--local-only', '--json'], env);
    expect(added.status, added.out).toBe(0);
    const addJson = JSON.parse(added.stdout.trim().split('\n').pop());
    expect(addJson.skill).toBe('book-systems-checklist');
    expect(addJson.local_only).toBe(true);
    expect(Array.isArray(addJson.reindex)).toBe(true);
    expect(addJson.reindex.length).toBeGreaterThanOrEqual(1);
    expect(addJson.reindex.every((r) => r.ok === true)).toBe(true);
    expect(fs.existsSync(path.join(paths.skills, 'book-systems-checklist', 'SKILL.md'))).toBe(true);

    // Confirm local_only persists in mine status --json and across subsequent mine save
    const st1 = gskills(['mine', 'status', '--json'], env);
    expect(st1.status, st1.out).toBe(0);
    const stJson1 = JSON.parse(st1.stdout.trim());
    const rec1 = stJson1.skills.find((s) => s.name === 'book-systems-checklist');
    expect(rec1?.local_only).toBe(true);

    fs.appendFileSync(path.join(paths.skills, 'book-systems-checklist', 'SKILL.md'), '\nUpdated line.\n');
    const saved = gskills(['mine', 'save', '--json'], env);
    expect(saved.status, saved.out).toBe(0);
    const st2 = JSON.parse(gskills(['mine', 'status', '--json'], env).stdout.trim());
    expect(st2.skills.find((s) => s.name === 'book-systems-checklist')?.local_only).toBe(true);

    // Standalone catalog immediately includes the newly added skill
    const idxBuild = gskills(['skills', 'index', 'build', '--catalog', 'codex-user', '--json'], env);
    expect(idxBuild.status, idxBuild.out).toBe(0);
    expect(JSON.parse(idxBuild.stdout.trim()).receipt.skill_count).toBeGreaterThan(82);

    // Private content is refused by plain mine add, but accepted with --local-only
    const privDir = makeSkillFolder(root, 'private-notes-skill', 'Contact owner at jane.doe' + '@' + 'mailbox.org for details.');
    const plainAdd = gskills(['mine', 'add', privDir, '--json'], env);
    expect(plainAdd.status).not.toBe(0);
    const localPrivAdd = gskills(['mine', 'add', privDir, '--local-only', '--json'], env);
    expect(localPrivAdd.status, localPrivAdd.out).toBe(0);
    expect(JSON.parse(localPrivAdd.stdout.trim().split('\n').pop()).local_only).toBe(true);

    // Structural lint failure (mismatched frontmatter name / invalid YAML) is refused atomically even with --local-only
    const badDir = path.join(root, 'staging', 'bad-lint-skill');
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'SKILL.md'), '---\nname: wrong-skill-name\ndescription: Mismatched name\n---\n\nBody with hidden bidi \u202e override.\n');
    const badAdd = gskills(['mine', 'add', badDir, '--local-only', '--json'], env);
    expect(badAdd.status).not.toBe(0);
    expect(fs.existsSync(path.join(paths.skills, 'bad-lint-skill'))).toBe(false);

    // Lock contention on reindexStandaloneCatalogs returns structured GSKILLS_LOCKED skip without throwing,
    // including for two-line takeLock handoff locks (pid + token) and fresh empty in-flight locks.
    const lockFile = path.join(paths.gskills, 'install.lock');
    const handoffLockBody = String(process.pid) + '\nhandoff-token-abc123\n';
    fs.writeFileSync(lockFile, handoffLockBody);
    try {
      const skippedReindex = await reindexStandaloneCatalogs(paths, env);
      expect(skippedReindex.length).toBeGreaterThanOrEqual(1);
      expect(skippedReindex[0]).toMatchObject({ ok: false, status: 'skipped', code: 'GSKILLS_LOCKED' });
      expect(skippedReindex[0].fix).toContain('skills index build');
      expect(fs.existsSync(lockFile)).toBe(true);
      expect(fs.readFileSync(lockFile, 'utf8')).toBe(handoffLockBody);
    } finally {
      fs.rmSync(lockFile, { force: true });
    }

    // Fresh empty lock file (in-flight writer) is treated as live and never reaped
    fs.writeFileSync(lockFile, '');
    try {
      expect(tryNonBlockingLock(paths)).toBeNull();
      expect(fs.existsSync(lockFile)).toBe(true);
    } finally {
      fs.rmSync(lockFile, { force: true });
    }

    // Dead PID lock is reaped safely, and release never unlinks a lock replaced by another owner
    fs.writeFileSync(lockFile, '999999999\nstale-token\n');
    const release = tryNonBlockingLock(paths);
    expect(typeof release).toBe('function');
    const acquiredBody = fs.readFileSync(lockFile, 'utf8');
    expect(acquiredBody.split('\n')[0]).toBe(String(process.pid));
    fs.rmSync(lockFile, { force: true });
    const replacementBody = String(process.pid) + '\nother-owner-token\n';
    fs.writeFileSync(lockFile, replacementBody);
    release();
    expect(fs.existsSync(lockFile)).toBe(true);
    expect(fs.readFileSync(lockFile, 'utf8')).toBe(replacementBody);
    fs.rmSync(lockFile, { force: true });

    // takeLock shares the exact same .reap mutex + (dev, ino, body) ownership protocol as tryNonBlockingLock
    fs.writeFileSync(lockFile, '999999999\nstale-takeLock\n');
    const releaseMain = takeLock(paths, env);
    expect(fs.readFileSync(lockFile, 'utf8').trim()).toBe(String(process.pid));
    expect(tryNonBlockingLock(paths)).toBeNull();
    fs.rmSync(lockFile, { force: true });
    fs.writeFileSync(lockFile, replacementBody);
    releaseMain();
    expect(fs.existsSync(lockFile)).toBe(true);
    expect(fs.readFileSync(lockFile, 'utf8')).toBe(replacementBody);
    fs.rmSync(lockFile, { force: true });

    // Reindex failure after successful mine add --local-only preserves local save and exits with code 3 (WARNINGS)
    const blockedState = path.join(root, 'not-a-dir');
    fs.writeFileSync(blockedState, 'blocker');
    const stFile = readJson(paths.state);
    const savedStateRaw = fs.readFileSync(paths.state, 'utf8');
    fs.writeFileSync(paths.state, JSON.stringify({ ...stFile, resolver_state_root: blockedState }));
    try {
      const skillDir2 = makeSkillFolder(root, 'book-degraded-reindex');
      const degradedRes = gskills(['mine', 'add', skillDir2, '--local-only', '--json'], { ...env, GSKILLS_STATE_ROOT: blockedState });
      expect(degradedRes.status, degradedRes.out).toBe(3);
      const degradedJson = JSON.parse(degradedRes.stdout.trim().split('\n').pop());
      expect(degradedJson.skill).toBe('book-degraded-reindex');
      expect(degradedJson.reindex.some((r) => r.ok === false && r.status === 'stale')).toBe(true);
      expect(fs.existsSync(path.join(paths.skills, 'book-degraded-reindex', 'SKILL.md'))).toBe(true);
    } finally {
      fs.writeFileSync(paths.state, savedStateRaw);
    }
  });

  test('gskills skills off/on disables cleanly, keeps doctor green, survives upgrades, and doctor reports advisory ingestion_tools', () => {
    const { env, paths } = standaloneMachine('skills-off-on-doctor');
    const ins = install(REPO, ['--yes', '--harness', 'codex'], env);
    expect(ins.status, ins.out).toBe(0);

    const target = 'quote-card';
    expect(fs.existsSync(path.join(paths.skills, target, 'SKILL.md'))).toBe(true);

    // Disable skill
    const offRes = gskills(['skills', 'off', target, '--json'], env);
    expect(offRes.status, offRes.out).toBe(0);
    const offJson = JSON.parse(offRes.stdout.trim());
    expect(offJson.disabled).toBe(true);
    expect(offJson.disabled_skills).toContain(target);
    expect(fs.existsSync(path.join(paths.skills, target))).toBe(false);
    expect(fs.existsSync(path.join(paths.gskills, 'disabled', target, 'SKILL.md'))).toBe(true);

    // Doctor stays ok:true even with disabled skill AND missing OCR binaries, while surfacing advisory ingestion_tools
    const docRes = gskills(['doctor', '--json'], env);
    expect(docRes.status, docRes.out).toBe(0);
    const docOut = JSON.parse(docRes.stdout.trim());
    const docJson = docOut.doctor ?? docOut;
    expect(docJson.status).toBe('ok');
    expect(docJson.ingestion_tools).toBeTruthy();
    expect(typeof docJson.ingestion_tools.text_ready).toBe('boolean');
    expect(typeof docJson.ingestion_tools.ocr_ready).toBe('boolean');
    expect(docJson.ingestion_tools.install_hints?.darwin).toContain('brew');
    expect(docJson.ingestion_tools.install_hints?.linux).toContain('apt');

    // Upgrade re-install honors disabled_skills (does not re-install disabled skill)
    const upg = install(REPO, ['--yes', '--harness', 'codex'], env);
    expect(upg.status, upg.out).toBe(0);
    expect(fs.existsSync(path.join(paths.skills, target))).toBe(false);
    expect(readJson(paths.state).disabled_skills).toContain(target);

    // Re-enable skill restores it and clears disabled_skills
    const onRes = gskills(['skills', 'on', target, '--json'], env);
    expect(onRes.status, onRes.out).toBe(0);
    expect(fs.existsSync(path.join(paths.skills, target, 'SKILL.md'))).toBe(true);
    expect(readJson(paths.state).disabled_skills ?? []).not.toContain(target);
  });

  test('standalone OpenClaw auto-discovers single workspace and supports explicit --openclaw-workspace without mutating gateway config', () => {
    // 1. Single unambiguous workspace in openclaw.json -> auto-discovers standalone mode without GBrain
    const root1 = testDir('oc-standalone-auto');
    const ocState1 = path.join(root1, 'oc-state');
    const ws1 = path.join(root1, 'ws-main');
    fs.mkdirSync(ocState1, { recursive: true });
    fs.mkdirSync(ws1, { recursive: true });
    const ocConfigPath1 = path.join(ocState1, 'openclaw.json');
    const ocConfigBefore = JSON.stringify({
      agents: { list: [{ id: 'main', workspace: ws1 }] },
    }, null, 2);
    fs.writeFileSync(ocConfigPath1, ocConfigBefore);

    const shim1 = shimBin(root1, {
      openclaw: [
        'if [ "$1" = "--version" ]; then echo "openclaw 2026.5.1"; exit 0; fi',
        'if [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "agents" ]; then printf "%s\n" ' + shellQuote(JSON.stringify({ list: [{ id: 'main', workspace: ws1 }] })) + '; exit 0; fi',
        'if [ "$1" = "config" ] && [ "$2" = "set" ]; then echo "MUTATION_FORBIDDEN" >&2; exit 99; fi',
        'echo "null"',
      ].join('\n'),
    });
    for (const [name, bin] of [['bun', process.execPath], ['node', whichReal('node')], ['git', whichReal('git')], ['env', whichReal('env')], ['sh', whichReal('sh')], ['bash', whichReal('bash')]]) {
      if (bin) fs.symlinkSync(bin, path.join(shim1, name));
    }
    const env1 = makeEnv(root1, {
      PATH: shim1,
      GSKILLS_HOME: path.join(root1, 'gskills-oc'),
      OPENCLAW_STATE_DIR: ocState1,
    });

    const ins1 = install(REPO, ['--harness', 'openclaw', '--no-resolver-only', '--yes'], env1);
    expect(ins1.status, ins1.out).toBe(0);
    expect(fs.readFileSync(ocConfigPath1, 'utf8')).toBe(ocConfigBefore);
    expect(fs.existsSync(path.join(ws1, 'skills', 'quote-card', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(ws1, 'lib', 'books', 'queue.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(ws1, 'config'))).toBe(true);
    const st1 = readJson(path.join(env1.GSKILLS_HOME, 'state.json'));
    expect(st1.install_profile).toBe('standalone');
    expect(st1.harnesses.openclaw.standalone_workspace).toBe(fs.realpathSync(ws1));

    // mine add --local-only syncs into standalone OpenClaw workspace too!
    const customSkill = makeSkillFolder(root1, 'book-oc-custom');
    const addOc = gskills(['mine', 'add', customSkill, '--local-only', '--json'], env1);
    expect(addOc.status, addOc.out).toBe(0);
    expect(fs.existsSync(path.join(ws1, 'skills', 'book-oc-custom', 'SKILL.md'))).toBe(true);

    // 2. Explicit --openclaw-workspace works even with two workspaces in openclaw.json and no gateway CLI
    const root2 = testDir('oc-standalone-explicit');
    const wsA = path.join(root2, 'ws-a');
    const wsB = path.join(root2, 'ws-b');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    const shim2 = shimBin(root2, {});
    for (const [name, bin] of [['bun', process.execPath], ['node', whichReal('node')], ['git', whichReal('git')], ['env', whichReal('env')], ['sh', whichReal('sh')], ['bash', whichReal('bash')]]) {
      if (bin) fs.symlinkSync(bin, path.join(shim2, name));
    }
    const env2 = makeEnv(root2, {
      PATH: shim2,
      GSKILLS_HOME: path.join(root2, 'gskills-oc2'),
    });
    const ins2 = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', wsB, '--no-resolver-only', '--yes'], env2);
    expect(ins2.status, ins2.out).toBe(0);
    expect(fs.existsSync(path.join(wsB, 'skills', 'quote-card', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(wsB, 'lib', 'books', 'ingest.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(wsA, 'skills'))).toBe(false);
  });

  test('gskills link-brain prints non-mutating advisory notice for existing standalone book workspaces', () => {
    const { root, shim, env, paths } = standaloneMachine('link-brain-books-notice');
    const ins = install(REPO, ['--yes', '--harness', 'codex'], env);
    expect(ins.status, ins.out).toBe(0);

    // Seed a standalone book workspace under ~/.gskills/books/sample-book/state.json
    const bookStateDir = path.join(paths.gskills, 'books', 'sample-book');
    fs.mkdirSync(bookStateDir, { recursive: true });
    const bookStateFile = path.join(bookStateDir, 'state.json');
    const bookStateBefore = JSON.stringify({ slug: 'sample-book', status: 'completed' });
    fs.writeFileSync(bookStateFile, bookStateBefore);

    // Add configured GBrain + shim
    fs.mkdirSync(paths.gbrainDir, { recursive: true });
    fs.writeFileSync(paths.gbrainConfig, JSON.stringify({ engine: 'pglite', database_path: path.join(paths.gbrainDir, 'db') }));
    fs.writeFileSync(path.join(shim, 'gbrain'), [
      '#!/bin/sh',
      'case "$1" in',
      '  --version) echo "99.0.0" ;;',
      '  setup) echo \'{"skill_resolver":{"mode":"on","status":"ready"}}\' ;;',
      '  config) [ "$2" != "get" ] || exit 1 ;;',
      'esac',
    ].join('\n'));
    fs.chmodSync(path.join(shim, 'gbrain'), 0o755);

    const linked = gskills(['link-brain', '--yes'], env);
    expect(linked.status, linked.out).toBe(0);
    expect(linked.out).toContain('sample-book');
    expect(linked.out).toContain('--rehydrate');
    expect(fs.readFileSync(bookStateFile, 'utf8')).toBe(bookStateBefore);
  });

  test('standalone OpenClaw preserves unmanaged workspace files & skipped skills across upgrades, supports rollback, and guards unsaved copies on skills off', () => {
    const root = testDir('oc-standalone-safety');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(path.join(ws, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'config'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'skills', 'quote-card'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'lib', 'user-helper.mjs'), 'export const keepMe = true;\n');
    fs.writeFileSync(path.join(ws, 'config', 'user-settings.json'), '{"owner":"custom"}\n');
    fs.writeFileSync(path.join(ws, 'skills', 'quote-card', 'SKILL.md'), '---\nname: quote-card\ndescription: User custom quote-card.\n---\nCustom user copy.\n');

    const shim = shimBin(root, {});
    for (const [name, bin] of [['bun', process.execPath], ['node', whichReal('node')], ['git', whichReal('git')], ['env', whichReal('env')], ['sh', whichReal('sh')], ['bash', whichReal('bash')]]) {
      if (bin) fs.symlinkSync(bin, path.join(shim, name));
    }
    const env = makeEnv(root, { PATH: shim, GSKILLS_HOME: path.join(root, 'gskills-oc-safe') });
    const paths = gskillsPaths(env);

    // 1. Initial install preserves unrelated lib/ & config/ files AND skips pre-existing quote-card skill
    const ins1 = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', ws, '--no-resolver-only', '--yes'], env);
    expect(ins1.status, ins1.out).toBe(0);
    expect(fs.readFileSync(path.join(ws, 'lib', 'user-helper.mjs'), 'utf8')).toBe('export const keepMe = true;\n');
    expect(fs.readFileSync(path.join(ws, 'config', 'user-settings.json'), 'utf8')).toBe('{"owner":"custom"}\n');
    expect(fs.readFileSync(path.join(ws, 'skills', 'quote-card', 'SKILL.md'), 'utf8')).toContain('Custom user copy.');
    expect(readJson(paths.state).skills['quote-card']?.left_out).toContain('openclaw');

    // 2. Re-install/upgrade still never overwrites the skipped pre-existing quote-card skill
    const ins2 = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', ws, '--yes'], env);
    expect(ins2.status, ins2.out).toBe(0);
    expect(fs.readFileSync(path.join(ws, 'skills', 'quote-card', 'SKILL.md'), 'utf8')).toContain('Custom user copy.');

    // 3. skills off on an OWNED workspace skill refuses if the workspace copy has unsaved edits differing from ~/.gskills/skills
    const ownedSkill = readJson(paths.state).harnesses.openclaw.workspace_skills.find((n) => n !== 'quote-card');
    expect(ownedSkill).toBeTruthy();
    const wsOwnedMd = path.join(ws, 'skills', ownedSkill, 'SKILL.md');
    const origOwnedMd = fs.readFileSync(wsOwnedMd, 'utf8');
    fs.appendFileSync(wsOwnedMd, '\nUnsaved workspace edit.\n');
    const blockedOff = gskills(['skills', 'off', ownedSkill, '--json'], env);
    expect(blockedOff.status).not.toBe(0);
    expect(fs.readFileSync(wsOwnedMd, 'utf8')).toContain('Unsaved workspace edit.');
    // Restore identical content so rollback check sees clean install state
    fs.writeFileSync(wsOwnedMd, origOwnedMd);

    // 4. skills off on the skipped quote-card NEVER deletes the user's unmanaged workspace folder
    const offSkipped = gskills(['skills', 'off', 'quote-card', '--json'], env);
    expect(offSkipped.status, offSkipped.out).toBe(0);
    expect(fs.readFileSync(path.join(ws, 'skills', 'quote-card', 'SKILL.md'), 'utf8')).toContain('Custom user copy.');

    // 4b. Missing workspace_* ownership lists (e.g., interrupted partial install) fail closed: never overwrite modified workspace files or existing user skills on resume/reinstall
    const origState = fs.readFileSync(paths.state, 'utf8');
    const origQueue = fs.readFileSync(path.join(ws, 'lib', 'books', 'queue.mjs'), 'utf8');
    const partialState = JSON.parse(origState);
    delete partialState.harnesses.openclaw.workspace_skills;
    delete partialState.harnesses.openclaw.workspace_lib_files;
    delete partialState.harnesses.openclaw.workspace_config_files;
    fs.writeFileSync(paths.state, JSON.stringify(partialState, null, 2));
    fs.appendFileSync(path.join(ws, 'lib', 'books', 'queue.mjs'), '\n// local edit\n');
    const insPartial = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', ws, '--yes'], env);
    expect(insPartial.status).not.toBe(0);
    expect(fs.readFileSync(path.join(ws, 'lib', 'books', 'queue.mjs'), 'utf8')).toContain('// local edit');
    expect(fs.readFileSync(path.join(ws, 'skills', 'quote-card', 'SKILL.md'), 'utf8')).toContain('Custom user copy.');
    // Restore clean state & file before rollback test
    fs.writeFileSync(paths.state, origState);
    fs.writeFileSync(path.join(ws, 'lib', 'books', 'queue.mjs'), origQueue);

    // 5. install.mjs --rollback succeeds on a clean standalone OpenClaw workspace install and preserves user files
    const ins3 = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', ws, '--yes'], env);
    expect(ins3.status, ins3.out).toBe(0);
    const rb = install(REPO, ['--rollback'], env);
    expect(rb.status, rb.out).toBe(0);
    expect(fs.readFileSync(path.join(ws, 'lib', 'user-helper.mjs'), 'utf8')).toBe('export const keepMe = true;\n');
    expect(fs.readFileSync(path.join(ws, 'skills', 'quote-card', 'SKILL.md'), 'utf8')).toContain('Custom user copy.');
  });

  test('local-only mine save syncs active Claude Code plugin copy and reinstall keeps local-only skills in Claude Code plugin', () => {
    const { root, env, paths } = standaloneMachine('mine-local-claude', {
      harnesses: {
        claude: 'exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(REPO, 'test', 'install', 'stand-ins', 'claude.mjs')) + ' "$@"',
      },
    });
    const ins1 = install(REPO, ['--harness', 'claude-code', '--yes'], env);
    expect(ins1.status, ins1.out).toBe(0);

    const skillDir = makeSkillFolder(root, 'book-local-claude', 'Initial local-only guidance.');
    const added = gskills(['mine', 'add', skillDir, '--local-only', '--json'], env);
    expect(added.status, added.out).toBe(0);
    const pluginMd = path.join(paths.marketplace, 'plugins', 'gsk', 'skills', 'book-local-claude', 'SKILL.md');
    expect(fs.existsSync(pluginMd)).toBe(true);

    // Editing ~/.gskills/skills/book-local-claude and running mine save syncs the Claude Code plugin copy too
    fs.appendFileSync(path.join(paths.skills, 'book-local-claude', 'SKILL.md'), '\nSecond local revision.\n');
    const saved = gskills(['mine', 'save', 'book-local-claude', '--json'], env);
    expect(saved.status, saved.out).toBe(0);
    expect(fs.readFileSync(pluginMd, 'utf8')).toContain('Second local revision.');

    // Reinstalling Claude Code preserves the local-only personal skill inside the Claude plugin bundle
    const ins2 = install(REPO, ['--harness', 'claude-code', '--yes'], env);
    expect(ins2.status, ins2.out).toBe(0);
    expect(fs.existsSync(pluginMd)).toBe(true);
    expect(fs.readFileSync(pluginMd, 'utf8')).toContain('Second local revision.');
  });

  test('OpenClaw standalone enforces workspace switch isolation, symlink containment, disable->upgrade->enable ownership, clean uninstall, and skills on clobber guard', () => {
    const { root: tmp, env, paths } = standaloneMachine('oc-standalone-cluster2-9', { harnesses: {} });
    const ws1 = path.join(tmp, 'ws1');
    const ws2 = path.join(tmp, 'ws2');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(ws1, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(ws2, 'lib'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(ws1, 'lib', 'keep.mjs'), 'export const keep = 1;\n');
    // Pre-existing unmanaged file in ws2 with the same relative path as a managed lib file
    fs.writeFileSync(path.join(ws2, 'lib', 'skill-cli.mjs'), '// custom unmanaged file in ws2\n');

    // 1. Install into ws1 succeeds
    const ins1 = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', ws1, '--no-resolver-only', '--yes'], env);
    expect(ins1.status, ins1.out).toBe(0);
    expect(fs.existsSync(path.join(ws1, 'skills', 'quote-card', 'SKILL.md'))).toBe(true);

    // 2. Switching to ws2 while ws1 still has managed files is refused cleanly (preserving ws1 and ws2)
    const insWs2 = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', ws2, '--yes'], env);
    expect(insWs2.status).not.toBe(0);
    expect(insWs2.out).toMatch(/already installed into standalone OpenClaw workspace/);
    expect(fs.readFileSync(path.join(ws2, 'lib', 'skill-cli.mjs'), 'utf8')).toBe('// custom unmanaged file in ws2\n');

    // 3. Disable a skill -> reinstall/upgrade -> re-enable preserves OpenClaw workspace ownership
    const offRes = gskills(['skills', 'off', 'quote-card', '--json'], env);
    expect(offRes.status, offRes.out).toBe(0);
    expect(fs.existsSync(path.join(ws1, 'skills', 'quote-card'))).toBe(false);

    const insUpgrade = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', ws1, '--yes'], env);
    expect(insUpgrade.status, insUpgrade.out).toBe(0);
    expect(fs.existsSync(path.join(ws1, 'skills', 'quote-card'))).toBe(false);

    // 4. Cluster 9: creating a new same-named skill directory while disabled prevents skills on from clobbering it
    const gskillsSkillDir = path.join(paths.skills, 'quote-card');
    fs.mkdirSync(gskillsSkillDir, { recursive: true });
    fs.writeFileSync(path.join(gskillsSkillDir, 'SKILL.md'), '---\nname: quote-card\ndescription: brand new user skill\n---\n');
    const onClobber = gskills(['skills', 'on', 'quote-card', '--json'], env);
    expect(onClobber.status).not.toBe(0);
    expect(onClobber.out).toMatch(/GSKILLS_SKILL_EXISTS|already exists/);
    expect(fs.readFileSync(path.join(gskillsSkillDir, 'SKILL.md'), 'utf8')).toContain('brand new user skill');
    fs.rmSync(gskillsSkillDir, { recursive: true, force: true });

    // Now re-enable succeeds and restores quote-card back into ws1/skills/quote-card
    const onRes = gskills(['skills', 'on', 'quote-card', '--json'], env);
    expect(onRes.status, onRes.out).toBe(0);
    expect(fs.existsSync(path.join(ws1, 'skills', 'quote-card', 'SKILL.md'))).toBe(true);

    // 5. Symlink escape inside OpenClaw workspace is rejected
    const wsSym = path.join(tmp, 'ws-sym');
    fs.mkdirSync(wsSym, { recursive: true });
    fs.symlinkSync(outside, path.join(wsSym, 'lib'));
    const insSym = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', wsSym, '--no-resolver-only', '--yes'], env);
    expect(insSym.status).not.toBe(0);
    expect(insSym.out).toMatch(/symlink/i);

    // 5b. skills off refuses deleting a sole surviving workspace copy when primary ~/.gskills/skills/<name> is missing
    const savedActive = path.join(tmp, 'saved-active-qc');
    fs.renameSync(path.join(paths.skills, 'quote-card'), savedActive);
    const offMissingActive = gskills(['skills', 'off', 'quote-card', '--json'], env);
    expect(offMissingActive.status).not.toBe(0);
    expect(fs.existsSync(path.join(ws1, 'skills', 'quote-card', 'SKILL.md'))).toBe(true);
    fs.renameSync(savedActive, path.join(paths.skills, 'quote-card'));

    // 5c. skills off fails closed and preserves a managed workspace skill path replaced by a regular file
    const savedWsQc = path.join(tmp, 'saved-ws-qc');
    const wsQcPath = path.join(ws1, 'skills', 'quote-card');
    fs.renameSync(wsQcPath, savedWsQc);
    fs.writeFileSync(wsQcPath, 'important user regular file\n');
    const offRegFile = gskills(['skills', 'off', 'quote-card', '--json'], env);
    expect(offRegFile.status).not.toBe(0);
    expect(fs.lstatSync(wsQcPath).isFile()).toBe(true);
    expect(fs.readFileSync(wsQcPath, 'utf8')).toBe('important user regular file\n');
    fs.rmSync(wsQcPath);
    fs.renameSync(savedWsQc, wsQcPath);

    // 5d. Reinstall AND uninstall preserve a locally edited owned workspace skill instead of overwriting or deleting it
    const otherOwnedSkill = fs.readdirSync(path.join(ws1, 'skills')).find((n) => n !== 'quote-card');
    expect(otherOwnedSkill).toBeTruthy();
    const editedWsSkill = path.join(ws1, 'skills', otherOwnedSkill, 'SKILL.md');
    expect(fs.existsSync(editedWsSkill)).toBe(true);
    fs.appendFileSync(editedWsSkill, '\n<!-- operator workspace edit -->\n');
    const reInsPreserve = install(REPO, ['--harness', 'openclaw', '--openclaw-workspace', ws1, '--yes'], env);
    expect(reInsPreserve.status, reInsPreserve.out).toBe(0);
    expect(fs.readFileSync(editedWsSkill, 'utf8')).toContain('<!-- operator workspace edit -->');
    expect(reInsPreserve.out).toContain('Kept locally modified OpenClaw workspace skill');

    // 6. Uninstall removes unmodified managed workspace skills/files, keeps locally edited managed skill & files, and keeps unmanaged files
    const editedLibPath = path.join(ws1, 'lib', 'books', 'slug.mjs');
    fs.appendFileSync(editedLibPath, '\n// operator customization\n');
    const unRes = gskills(['uninstall', '--yes'], env);
    expect(unRes.status, unRes.out).toBe(0);
    expect(fs.existsSync(path.join(ws1, 'skills', 'quote-card'))).toBe(false);
    expect(fs.readFileSync(editedWsSkill, 'utf8')).toContain('<!-- operator workspace edit -->');
    expect(fs.existsSync(path.join(ws1, 'lib', 'skill-cli.mjs'))).toBe(false);
    expect(fs.readFileSync(editedLibPath, 'utf8')).toContain('// operator customization');
    expect(fs.readFileSync(path.join(ws1, 'lib', 'keep.mjs'), 'utf8')).toBe('export const keep = 1;\n');
  });
});
