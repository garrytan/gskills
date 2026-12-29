import { expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { buildManifest, dirSource, manifestDigest, manifestText, SELF_EXCLUDED } from '../../lib/install/manifest.mjs';
import { pluginSkills } from '../../lib/install/claude.mjs';
import { doctor, installedDigest } from '../../lib/install/receipt.mjs';
import { gskillsPaths, sha256 } from '../../lib/install/util.mjs';
import { bun, commitAll, configSnapshot, gskills, install, jsonError, makeLinkedEnv as makeEnv, makeSource, readJson, REPO, run, snapshot, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const V1 = fs.readdirSync(path.join(import.meta.dir, 'fixtures', 'skills-v1')).sort();
const home = (env) => path.join(env.HOME, '.gskills');
const outcomes = (d) => Object.fromEntries(d.skills.map((s) => [s.name, s.outcome]));
const reseal = (file, change) => {
  const { receipt_sha256: _, ...body } = readJson(file);
  change(body);
  fs.writeFileSync(file, JSON.stringify({ ...body, receipt_sha256: sha256(JSON.stringify(body)) }, null, 2) + '\n');
};
function doctorCli(env) {
  const r = run(bun(), [path.join(REPO, 'lib', 'install', 'cli.mjs'), 'doctor', '--json'], env);
  return { status: r.status, d: JSON.parse(r.stdout.trim().split('\n').pop()).doctor, out: r.out };
}

test('a manifest is the same bytes for the same tree, never lists the files written from it, and a skill digest follows only that skill', () => {
  const src = makeSource(testDir('manifest'), 'skills-v1');
  fs.mkdirSync(path.join(src, 'docs'));
  for (const f of [...SELF_EXCLUDED, 'docs/release-manifest.md']) fs.writeFileSync(path.join(src, f), 'x');
  const a = buildManifest(dirSource(src));
  expect(manifestText(buildManifest(dirSource(src)))).toBe(manifestText(a));
  const listed = a.files.map((f) => f.path);
  for (const f of SELF_EXCLUDED) expect(listed).not.toContain(f);
  expect(listed).toContain('docs/release-manifest.md');
  expect(a.skills.map((k) => k.name)).toEqual(V1);
  for (const k of a.skills) expect(k.distribution_digest).toBe(installedDigest(path.join(src, 'skills', k.name)));
  const derived = buildManifest(dirSource(src), { inventory: false });
  expect(derived.files).toBeNull();
  expect(derived.skills.every((k) => k.evaluated_digest === null)).toBe(true);
  expect(a.files.find((f) => f.path === 'install.mjs').executable).toBe(true);
  expect(a.files.find((f) => f.path === 'levels.json').executable).toBe(false);
  fs.chmodSync(path.join(src, 'install.mjs'), 0o644);
  expect(manifestText(buildManifest(dirSource(src)))).not.toBe(manifestText(a));
  fs.chmodSync(path.join(src, 'install.mjs'), 0o755);

  fs.appendFileSync(path.join(src, 'skills', 'fixture-plain-helper', 'SKILL.md'), '\nedit\n');
  const b = buildManifest(dirSource(src));
  expect(b.skills.filter((k, i) => k.distribution_digest !== a.skills[i].distribution_digest).map((k) => k.name)).toEqual(['fixture-plain-helper']);
  expect(b.payload_digest).not.toBe(a.payload_digest);
  expect(b.runtime_digest).toBe(a.runtime_digest);
  expect(manifestDigest(b)).not.toBe(manifestDigest(a));

  fs.appendFileSync(path.join(src, 'lib', 'install', 'util.mjs'), '\n');
  const c = buildManifest(dirSource(src));
  expect(c.runtime_digest).not.toBe(b.runtime_digest);
  expect(c.skills.map((k) => k.distribution_digest)).toEqual(b.skills.map((k) => k.distribution_digest));
  expect(c.skills.every((k, i) => k.evaluated_digest !== b.skills[i].evaluated_digest)).toBe(true);
});

test('an install writes a sealed receipt, and doctor reports changed, missing and unknown skills without changing a file', () => {
  const root = testDir('doctor');
  const env = makeEnv(root);
  const src = makeSource(root, 'skills-v1');
  const r = install(src, ['--yes', '--harness', 'codex'], env);
  expect(r.status, r.out).toBe(0);
  const file = path.join(home(env), 'install-receipt.json');
  const receipt = readJson(file);
  const { receipt_sha256: sealed, ...body } = receipt;
  expect(sealed).toBe(sha256(JSON.stringify(body)));
  expect(readJson(path.join(home(env), 'state.json')).receipt_id).toBe(receipt.id);
  expect(receipt.source).toMatchObject({ kind: 'checkout', path: src, commit: null, manifest_origin: 'derived', manifest_sha256: sha256(fs.readFileSync(path.join(home(env), 'release-manifest.json'))) });
  expect(receipt.harnesses).toHaveProperty('codex');
  expect(Object.keys(receipt.skills).sort()).toEqual(V1);
  for (const s of Object.values(receipt.skills)) expect(s).toMatchObject({ set: 'default', status: 'installed' });

  let { status, d } = doctorCli(env);
  expect(status).toBe(0);
  expect(d).toMatchObject({ status: 'ok', code: null, receipt: { id: receipt.id } });
  expect(d.counts.ok).toBe(V1.length);
  expect(gskills(['doctor'], env).stdout).toContain('gskills doctor: ok.');

  const skills = path.join(home(env), 'skills');
  fs.appendFileSync(path.join(skills, 'fixture-plain-helper', 'SKILL.md'), '\nmy edit\n');
  fs.rmSync(path.join(skills, 'fixture-meeting-prep'), { recursive: true });
  fs.mkdirSync(path.join(skills, 'my-own-skill'));
  fs.writeFileSync(path.join(skills, 'my-own-skill', 'SKILL.md'), 'mine\n');
  const before = snapshot(home(env));
  ({ status, d } = doctorCli(env));
  expect(snapshot(home(env))).toEqual(before);
  expect(status).toBe(1);
  expect(d.code).toBe('GSKILLS_DOCTOR_MISMATCH');
  expect(outcomes(d)).toMatchObject({ 'fixture-plain-helper': 'unsaved', 'fixture-meeting-prep': 'missing', 'my-own-skill': 'unknown', 'fixture-recall-first': 'ok' });
  const changed = d.skills.find((s) => s.name === 'fixture-plain-helper');
  expect(changed).toMatchObject({ code: 'GSKILLS_DOCTOR_UNSAVED', expected: receipt.skills['fixture-plain-helper'].installed_digest, actual: installedDigest(path.join(skills, 'fixture-plain-helper')) });
  expect(changed.actual).not.toBe(changed.expected);
  const text = gskills(['doctor'], env);
  expect(text.status).toBe(1);
  expect(text.stdout).toContain('fixture-plain-helper: unsaved (GSKILLS_DOCTOR_UNSAVED), expected ' + changed.expected);
  expect(text.stdout).toContain('gskills mine save fixture-plain-helper');
  expect(text.stdout).toContain('Docs: ');
});

test('doctor refuses to vouch for a receipt or manifest that is missing, unreadable, tampered with or from another install', () => {
  const root = testDir('doctor-codes');
  const env = makeEnv(root);
  const paths = gskillsPaths(env);
  expect(doctor(paths).code).toBe('GSKILLS_NOT_INSTALLED');
  const notInstalled = doctorCli(env);
  expect(notInstalled.status).toBe(3);
  expect(notInstalled.d.status).toBe('error');

  const r = install(makeSource(root, 'skills-v1'), ['--yes', '--harness', 'codex'], env);
  expect(r.status, r.out).toBe(0);
  const keep = { receipt: fs.readFileSync(paths.receipt), manifest: fs.readFileSync(paths.manifest), state: fs.readFileSync(paths.state) };
  const restore = () => { for (const k of Object.keys(keep)) fs.writeFileSync(paths[k], keep[k]); };
  const code = (prepare) => { restore(); prepare(); const d = doctor(paths); return d.code; };

  expect(code(() => fs.rmSync(paths.receipt))).toBe('GSKILLS_DOCTOR_NO_RECEIPT');
  expect(code(() => fs.writeFileSync(paths.receipt, '{not json'))).toBe('GSKILLS_DOCTOR_RECEIPT_UNREADABLE');
  restore();
  const doc = readJson(paths.receipt);
  doc.level = 3;
  fs.writeFileSync(paths.receipt, JSON.stringify(doc));
  const tampered = doctor(paths);
  expect(tampered).toMatchObject({ code: 'GSKILLS_DOCTOR_RECEIPT_UNREADABLE', expected: doc.receipt_sha256 });
  expect(tampered.actual).not.toBe(doc.receipt_sha256);
  expect(code(() => reseal(paths.receipt, (b) => { b.schema_version = 99; }))).toBe('GSKILLS_DOCTOR_RECEIPT_UNREADABLE');
  expect(code(() => fs.writeFileSync(paths.state, JSON.stringify({ ...readJson(paths.state), receipt_id: 'another-install' })))).toBe('GSKILLS_DOCTOR_WRONG_RELEASE');
  expect(code(() => fs.rmSync(paths.manifest))).toBe('GSKILLS_DOCTOR_MANIFEST_UNREADABLE');
  expect(code(() => fs.writeFileSync(paths.manifest, keep.manifest.toString().replace('"tag": null', '"tag": "v9.9.9"')))).toBe('GSKILLS_DOCTOR_WRONG_RELEASE');

  restore();
  const m = readJson(paths.manifest);
  m.skills.find((k) => k.name === 'fixture-recall-first').distribution_digest = 'f'.repeat(64);
  fs.writeFileSync(paths.manifest, JSON.stringify(m, null, 2) + '\n');
  reseal(paths.receipt, (b) => { b.source.manifest_sha256 = sha256(fs.readFileSync(paths.manifest)); });
  const d = doctor(paths);
  expect(d.code).toBe('GSKILLS_DOCTOR_MISMATCH');
  expect(d.skills.find((s) => s.name === 'fixture-recall-first')).toMatchObject({ outcome: 'mismatch', code: 'GSKILLS_DOCTOR_MISMATCH', expected: 'f'.repeat(64) });
  restore();
  expect(doctor(paths).status).toBe('ok');

  fs.writeFileSync(paths.receipt, '{not json');
  const again = install(makeSource(root, 'skills-v1'), ['--yes', '--harness', 'codex'], env);
  expect(again.status, again.out).toBe(0);
  expect(doctor(paths).status).toBe('ok');
});

test('an interrupted install is reported as partial, and running it again writes the receipt', () => {
  const root = testDir('doctor-partial');
  const env = makeEnv(root);
  const src = makeSource(root, 'skills-v1');
  const killed = run(bun(), ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(src, 'install.mjs'), '--yes', '--harness', 'codex'], { ...env, GSKILLS_TEST_INTERRUPT_STEP: 'receipt', GSKILLS_TEST_INTERRUPT_AT: 'touch' });
  expect(killed.status).not.toBe(0);
  const partial = doctorCli(env);
  expect(partial.status).toBe(3);
  expect(partial.d.code).toBe('GSKILLS_PARTIAL_INSTALL');
  const again = install(src, ['--yes', '--harness', 'codex'], env);
  expect(again.status, again.out).toBe(0);
  const d = doctorCli(env);
  expect(d.status, d.out).toBe(0);
  expect(readJson(path.join(home(env), 'state.json')).receipt_id).toBe(readJson(path.join(home(env), 'install-receipt.json')).id);
});

test('the receipt records optional sets and skipped duplicates and keeps edits on upgrade', () => {
  const root = testDir('doctor-sets');
  const env = makeEnv(root);
  const src = makeSource(root, 'skills-v1', { name: 'v1', extraSkills: ['skills-sets/fixture-extra-one'] });
  fs.writeFileSync(path.join(src, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Every install.', skills: V1 }, extra: { description: 'Optional set extra.', skills: ['fixture-extra-one'] } } }));
  const own = path.join(env.HOME, '.agents', 'skills', 'fixture-plain-helper');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: fixture-plain-helper\ndescription: The user\'s own copy.\n---\n');
  const first = install(src, ['--yes', '--harness', 'codex', '--all'], env);
  expect(first.status, first.out).toBe(0);
  const paths = gskillsPaths(env);
  const r1 = readJson(paths.receipt);
  expect(r1.sets).toContain('extra');
  expect(r1.all_sets).toBe(true);
  expect(r1.skills['fixture-extra-one']).toMatchObject({ set: 'extra', status: 'installed' });
  expect(r1.skills['fixture-plain-helper']).toMatchObject({ status: 'skipped', installed_digest: null });
  let d = doctor(paths);
  expect(d.status).toBe('ok');
  expect(outcomes(d)['fixture-plain-helper']).toBe('expected_skip');

  fs.appendFileSync(path.join(paths.skills, 'fixture-since-last-time', 'SKILL.md'), '\nmy edit\n');
  const v2 = makeSource(root, 'skills-v2', { name: 'v2', extraSkills: ['skills-sets/fixture-extra-one'] });
  fs.copyFileSync(path.join(src, 'sets.json'), path.join(v2, 'sets.json'));
  const up = install(v2, ['--yes', '--harness', 'codex'], env);
  expect(up.status, up.out).toBe(0);
  const r2 = readJson(paths.receipt);
  expect(r2.id).not.toBe(r1.id);
  expect(r2.skills['fixture-since-last-time'].status).toBe('kept');
  expect(r2.skills['fixture-new-in-v2'].status).toBe('installed');
  d = doctor(paths);
  expect(d.status).toBe('ok');
  expect(outcomes(d)['fixture-since-last-time']).toBe('mine');
});

test('a release that ships its manifest is checked before anything changes and its manifest is kept byte for byte', () => {
  const root = testDir('doctor-release');
  const env = makeEnv(root);
  const src = makeSource(root, 'skills-v1');
  const text = manifestText(buildManifest(dirSource(src), { tag: 'v0.1.0' }));
  fs.writeFileSync(path.join(src, 'gskills-manifest.json'), text);
  fs.appendFileSync(path.join(src, 'skills', 'fixture-plain-helper', 'SKILL.md'), '\nchanged after the release\n');
  const before = configSnapshot(env);
  const refused = install(src, ['--yes', '--harness', 'codex', '--json'], env);
  expect(refused.status).toBe(1);
  expect(jsonError(refused).code).toBe('GSKILLS_RELEASE_MANIFEST_MISMATCH');
  expect(jsonError(refused).message).toContain('fixture-plain-helper');
  expect(configSnapshot(env)).toEqual(before);

  const clean = makeSource(root, 'skills-v1', { name: 'clean' });
  fs.writeFileSync(path.join(clean, 'gskills-manifest.json'), text);
  const r = install(clean, ['--yes', '--harness', 'codex'], env);
  expect(r.status, r.out).toBe(0);
  const paths = gskillsPaths(env);
  expect(fs.readFileSync(paths.manifest, 'utf8')).toBe(text);
  expect(readJson(paths.receipt).source).toMatchObject({ manifest_origin: 'release', tag: 'v0.1.0', manifest_sha256: sha256(text) });
  expect(doctor(paths).status).toBe('ok');
});

test('gskills add and remove keep the install\'s source in the receipt, and a skill kept from a removed set reads as kept', () => {
  const root = testDir('doctor-add');
  const env = makeEnv(root);
  const src = makeSource(root, 'skills-v1', { extraSkills: ['skills-sets/fixture-extra-one'] });
  fs.writeFileSync(path.join(src, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Every install.', skills: V1 }, extra: { description: 'Optional set extra.', skills: ['fixture-extra-one'] } } }));
  expect(install(src, ['--yes', '--harness', 'codex'], env).status).toBe(0);
  const paths = gskillsPaths(env);
  const first = readJson(paths.receipt);
  const add = gskills(['add', 'extra'], env);
  expect(add.status, add.out).toBe(0);
  const added = readJson(paths.receipt);
  expect(added.id).not.toBe(first.id);
  expect(added.source).toMatchObject({ kind: 'checkout', path: src });
  expect(added.skills['fixture-extra-one']).toMatchObject({ set: 'extra', status: 'installed' });
  expect(doctor(paths).status).toBe('ok');
  fs.appendFileSync(path.join(paths.skills, 'fixture-extra-one', 'SKILL.md'), '\nmy edit\n');
  const remove = gskills(['remove', 'extra', '--keep-mine'], env);
  expect(remove.status, remove.out).toBe(0);
  expect(readJson(paths.receipt).source).toMatchObject({ kind: 'checkout', path: src });
  const d = doctor(paths);
  expect(d.status).toBe('ok');
  expect(outcomes(d)['fixture-extra-one']).toBe('mine');
});

test('a skill of your own that Claude Code does not load yet is no mismatch, and one it lost after an install is', () => {
  const root = testDir('doctor-own-skill');
  const env = makeEnv(root);
  const src = makeSource(root, 'skills-v1');
  expect(install(src, ['--yes', '--harness', 'claude-code,codex'], env).status).toBe(0);
  const paths = gskillsPaths(env);
  const own = path.join(paths.skills, 'meal-plan');
  fs.mkdirSync(own);
  fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: meal-plan\ndescription: Use when the user asks to plan a week of dinners.\n---\n\nPlan the dinners.\n');
  expect(gskills(['mine', 'save'], env).status).toBe(0);

  const { status, d, out } = doctorCli(env);
  expect(status, out).toBe(0);
  expect(d.status).toBe('ok');
  expect(d.skills.find((s) => s.name === 'meal-plan')).toMatchObject({ outcome: 'mine', own: true, not_loaded_yet: 'claude-code' });
  expect(gskills(['doctor'], env).stdout).toContain('meal-plan: your own skill, saved in your history. Claude Code loads it after the next update; to load it now, run install.mjs again');
  const verify = gskills(['sync', '--verify'], env);
  expect(verify.status, verify.out).toBe(0);

  expect(install(src, ['--yes', '--harness', 'claude-code,codex'], env).status).toBe(0);
  const loaded = path.join(pluginSkills(paths), 'meal-plan');
  expect(installedDigest(loaded)).toBe(installedDigest(own));
  expect(doctorCli(env).d.skills.find((s) => s.name === 'meal-plan').not_loaded_yet).toBeUndefined();
  fs.rmSync(loaded, { recursive: true });
  const lost = doctorCli(env);
  expect(lost.status, lost.out).toBe(1);
  expect(lost.d.skills.find((s) => s.name === 'meal-plan')).toMatchObject({ outcome: 'missing', where: loaded });
});

test('with --json an install prints only JSON on standard output, and what a person reads on standard error', () => {
  const root = testDir('install-json');
  const env = makeEnv(root);
  const src = makeSource(root, 'skills-v1');
  const args = ['--yes', '--harness', 'claude-code,codex', '--json'];
  const objects = (r) => r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const dry = install(src, [...args, '--dry-run'], env);
  expect(dry.status, dry.out).toBe(0);
  const [{ dry_run: plan }, ...more] = objects(dry);
  expect(more).toEqual([]);
  expect(plan.harnesses).toEqual(['claude-code', 'codex']);
  expect(plan.skills.new).toContain('fixture-plain-helper');
  expect(plan.would_change).toContain(path.join(home(env), 'skills'));
  expect(plan.would.join('\n')).toContain('install receipt');
  expect(fs.existsSync(home(env))).toBe(false);
  expect(dry.stderr).toContain('Dry run finished: nothing was changed.');
  const first = install(src, args, env);
  expect(first.status, first.out).toBe(0);
  expect(objects(first).some((o) => o.guard)).toBe(true);
  expect(first.stderr).toContain('gskills is installed: ');

  fs.appendFileSync(path.join(home(env), 'skills', 'fixture-plain-helper', 'SKILL.md'), '\nmy edit\n');
  const again = install(makeSource(root, 'skills-v2'), [...args, '--keep-mine'], env);
  expect(again.status, again.out).toBe(0);
  expect(objects(again).length).toBeGreaterThan(0);
  expect(again.stderr).toContain('fixture-plain-helper');
  const plain = install(src, args.slice(0, -1), env);
  expect(plain.stdout).toContain('gskills is installed: ');
  expect(plain.stderr).toBe('');
});

test('a skill left out of Claude Code because the user has their own copy there is recorded and still matches', () => {
  const root = testDir('doctor-leftout');
  const env = makeEnv(root);
  const own = path.join(env.HOME, '.claude', 'skills', 'fixture-meeting-prep');
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'SKILL.md'), '---\nname: fixture-meeting-prep\ndescription: Claude\'s own copy.\n---\n');
  const r = install(makeSource(root, 'skills-v1'), ['--yes', '--harness', 'claude-code,codex'], env);
  expect(r.status, r.out).toBe(0);
  const paths = gskillsPaths(env);
  expect(readJson(paths.receipt).skills['fixture-meeting-prep']).toMatchObject({ status: 'installed', left_out: ['claude-code'] });
  const d = doctor(paths);
  expect(d.status).toBe('ok');
  expect(d.skills.find((s) => s.name === 'fixture-meeting-prep')).toMatchObject({ outcome: 'ok', left_out: ['claude-code'] });

  const cache = path.join(readJson(path.join(env.HOME, '.claude', 'plugins', 'installed_plugins.json')).plugins['gsk@gsk-local'][0].installPath, 'skills');
  fs.appendFileSync(path.join(cache, 'fixture-plain-helper', 'SKILL.md'), '\nnot read by Claude Code\n');
  expect(doctor(paths).status).toBe('ok');
  const plugin = pluginSkills(paths);
  fs.appendFileSync(path.join(plugin, 'fixture-plain-helper', 'SKILL.md'), '\ndamaged\n');
  const changed = doctor(paths);
  expect(changed.code).toBe('GSKILLS_DOCTOR_MISMATCH');
  expect(changed.skills.find((s) => s.name === 'fixture-plain-helper')).toMatchObject({ outcome: 'unsaved', where: path.join(plugin, 'fixture-plain-helper') });
  fs.rmSync(path.join(plugin, 'fixture-plain-helper'), { recursive: true });
  expect(outcomes(doctor(paths))['fixture-plain-helper']).toBe('missing');
});

test('doctor reports a file where a skill folder should be as changed, with no trace, and an interrupted first install as partial', () => {
  const root = testDir('doctor-not-a-folder');
  const env = makeEnv(root);
  const src = makeSource(root, 'skills-v1');
  expect(install(src, ['--yes', '--harness', 'codex'], env).status).toBe(0);
  const dir = path.join(home(env), 'skills', 'fixture-plain-helper');
  fs.rmSync(dir, { recursive: true });
  fs.writeFileSync(dir, 'a file, not a folder\n');
  const { status, d, out } = doctorCli(env);
  expect(status, out).toBe(1);
  expect(d.skills.find((s) => s.name === 'fixture-plain-helper')).toMatchObject({ outcome: 'changed', code: 'GSKILLS_DOCTOR_CHANGED' });
  expect(d.skills.find((s) => s.name === 'fixture-plain-helper').actual).toStartWith('not-a-folder:');
  expect(fs.existsSync(path.join(home(env), 'traces'))).toBe(false);

  const fresh = makeEnv(path.join(root, 'fresh'));
  const killed = run(bun(), ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(src, 'install.mjs'), '--yes', '--harness', 'codex'], { ...fresh, GSKILLS_TEST_INTERRUPT_STEP: 'runtime', GSKILLS_TEST_INTERRUPT_AT: 'touch' });
  expect(killed.status).not.toBe(0);
  expect(fs.existsSync(path.join(home(fresh), 'state.json'))).toBe(false);
  const partial = doctorCli(fresh);
  expect(partial.status).toBe(3);
  expect(partial.d.code).toBe('GSKILLS_PARTIAL_INSTALL');
});

test('a release folder from a later commit, Finder clutter and untracked files are each read correctly', () => {
  const root = testDir('doctor-release-checkout');
  const env = makeEnv(root);
  const src = makeSource(root, 'skills-v1');
  const releaseCommit = commitAll(src);
  const text = manifestText(buildManifest(dirSource(src), { commit: releaseCommit, tag: 'v0.1.0' }));
  fs.writeFileSync(path.join(src, 'gskills-manifest.json'), text);
  fs.mkdirSync(path.join(src, 'docs'));
  fs.writeFileSync(path.join(src, 'docs', 'later.md'), 'a later commit\n');
  const head = commitAll(src, 'later');
  fs.writeFileSync(path.join(src, 'skills', 'fixture-plain-helper', '.DS_Store'), 'finder\n');
  const r = install(src, ['--yes', '--harness', 'codex'], env);
  expect(r.status, r.out).toBe(0);
  const paths = gskillsPaths(env);
  expect(readJson(paths.receipt).source).toMatchObject({ commit: head, release_commit: releaseCommit, dirty: false, manifest_origin: 'release' });
  expect(fs.existsSync(path.join(paths.skills, 'fixture-plain-helper', '.DS_Store'))).toBe(false);
  fs.writeFileSync(path.join(paths.skills, 'fixture-recall-first', '.DS_Store'), 'finder\n');
  expect(doctor(paths).status).toBe('ok');

  fs.writeFileSync(path.join(src, 'skills', 'fixture-plain-helper', 'notes.md'), 'not committed\n');
  fs.rmSync(path.join(src, 'gskills-manifest.json'));
  expect(install(src, ['--yes', '--harness', 'codex'], env).status).toBe(0);
  expect(readJson(paths.receipt).source).toMatchObject({ commit: head, dirty: true, manifest_origin: 'derived' });
});
