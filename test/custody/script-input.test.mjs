import { expect, setDefaultTimeout, test } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fillPublic, split, toTask } from '../../tools/custody/author.mjs';
import { readLog } from '../../tools/custody/log.mjs';
import { globRe, loadScriptInput, runScriptCheck, sampleCase, SCRIPT_SHARE, writerNote } from '../../tools/custody/script-input.mjs';
import { cli, describeAge, dockerStub, FIXTURES, makeCustody, makeRepo, makeRunnerCheckout, sealedJobs, testDir, TRIAL_PIN, writeJson } from './helpers.mjs';

const SKILL = path.join(FIXTURES, 'script-skill');
const DECL = path.join(FIXTURES, 'script-cases', 'script-input.json');

// Each job's script check starts two processes, so a whole authoring call takes
// longer than bun's default 5 seconds.
setDefaultTimeout(60_000);

// A folder like cases/<skill>/: the contract lines and, beside them, the
// synthetic skill's declaration, changed, or left out when change is null.
function casesDir(change) {
  const dir = testDir('script-cases');
  fs.copyFileSync(path.join(FIXTURES, 'lines.json'), path.join(dir, 'lines.json'));
  const d = JSON.parse(fs.readFileSync(DECL, 'utf8'));
  if (change !== null) writeJson(path.join(dir, 'script-input.json'), change ? change(d) : d);
  return dir;
}
const declOf = (change) => path.join(casesDir(change), 'script-input.json');

const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};

test('a skill with no scripts has no declaration to read; a skill with scripts must declare what its script reads', () => {
  expect(loadScriptInput(FIXTURES, declOf(null))).toBeNull();
  expect(code(() => loadScriptInput(FIXTURES, DECL))).toBe('SCRIPT_INPUT_BAD');
  const s = loadScriptInput(SKILL, DECL);
  expect(s).toMatchObject({ script: 'scripts/tally.mjs', args: ['{input}'], input: ['**/receipts.csv'], exit: [0], parsed: { json: 'rows', where: 'payee' } });
  expect(s.sha256).toBe(crypto.createHash('sha256').update(fs.readFileSync(DECL)).digest('hex'));
  expect(code(() => loadScriptInput(SKILL, declOf(null)))).toBe('SCRIPT_INPUT_UNDECLARED');
  expect(fs.existsSync(path.join(SKILL, 'script-input.json'))).toBe(false);
  const bad = [
    (d) => ({ ...d, version: 2 }),
    (d) => ({ ...d, extra: true }),
    (d) => ({ ...d, script: 'scripts/missing.mjs' }),
    (d) => ({ ...d, script: 'SKILL.md' }),
    (d) => ({ ...d, script: 'scripts/../SKILL.md' }),
    (d) => ({ ...d, args: ['--file'] }),
    (d) => ({ ...d, args: ['{input}', '{home}'] }),
    (d) => ({ ...d, input: '../x.csv' }),
    (d) => ({ ...d, input: '/etc/passwd' }),
    (d) => ({ ...d, input: [] }),
    (d) => ({ ...d, exit: [256] }),
    (d) => ({ ...d, parsed: { json: 'rows', when: 'x' } }),
    (d) => ({ ...d, parsed: { json: 'rows[0]' } }),
    (d) => ({ ...d, about: '' }),
    (d) => ({ ...d, sample: { 'notes.txt': 'x' } }),
    (d) => ({ ...d, sample: { '../receipts.csv': 'x' } }),
    (d) => ({ ...d, sample: { 'receipts.csv': 'x'.repeat(70000) } }),
    (d) => ({ ...d, input: ['**/r*c*e*i*.csv'], sample: { 'receipts.csv': 'x' } }),
    (d) => ({ ...d, input: ['***/receipts.csv'] }),
    (d) => ({ ...d, sample_setup: '' }),
    (d) => ({ ...d, sample_setup: ['true'] }),
    (d) => ({ ...d, sample_setup: 'x'.repeat(1001) }),
  ];
  for (const change of bad) expect(code(() => loadScriptInput(SKILL, declOf(change)))).toBe('SCRIPT_INPUT_BAD');
  const notJson = declOf();
  fs.writeFileSync(notJson, '{ not json');
  expect(code(() => loadScriptInput(SKILL, notJson))).toBe('SCRIPT_INPUT_BAD');
  const big = declOf();
  fs.writeFileSync(big, ' '.repeat(300 * 1024) + fs.readFileSync(DECL, 'utf8'));
  expect(code(() => loadScriptInput(SKILL, big))).toBe('SCRIPT_INPUT_BAD');
  const folder = declOf(null);
  fs.mkdirSync(folder);
  expect(code(() => loadScriptInput(SKILL, folder))).toBe('SCRIPT_INPUT_BAD');
  expect(code(() => loadScriptInput(SKILL, declOf((d) => ({ ...d, script: 'scripts/tally.mjs/x.mjs' }))))).toBe('SCRIPT_INPUT_BAD');
  const linked = path.join(testDir('scripts-link'), 'receipt-tally');
  fs.mkdirSync(linked);
  fs.copyFileSync(path.join(SKILL, 'SKILL.md'), path.join(linked, 'SKILL.md'));
  fs.symlinkSync(path.join(SKILL, 'scripts'), path.join(linked, 'scripts'));
  expect(code(() => loadScriptInput(linked, declOf(null)))).toBe('SCRIPT_INPUT_BAD');
});

test('a skill whose folder in this repository has scripts stops when its SKILL.md is read from anywhere else, declared or not', () => {
  const repo = path.join(import.meta.dir, '..', '..');
  const own = path.join(repo, 'skills', 'atom-keep-delete');
  const decl = path.join(repo, 'cases', 'atom-keep-delete', 'script-input.json');
  expect(loadScriptInput(own, decl, 'atom-keep-delete')).not.toBeNull();
  const copy = path.join(testDir('skill-copy'), 'atom-keep-delete');
  fs.mkdirSync(copy);
  fs.copyFileSync(path.join(own, 'SKILL.md'), path.join(copy, 'SKILL.md'));
  expect(code(() => loadScriptInput(copy, declOf(null), 'atom-keep-delete'))).toBe('SCRIPT_INPUT_BAD');
  expect(code(() => loadScriptInput(copy, decl, 'atom-keep-delete'))).toBe('SCRIPT_INPUT_BAD');
  expect(loadScriptInput(SKILL, DECL, 'demo-skill')).not.toBeNull();
});

test('the declarations under cases/ load for their skills, and no skill folder holds one', () => {
  const repo = path.join(import.meta.dir, '..', '..');
  const declared = fs.readdirSync(path.join(repo, 'cases')).filter((k) => fs.existsSync(path.join(repo, 'cases', k, 'script-input.json')));
  expect(declared).toEqual(expect.arrayContaining(['atom-keep-delete', 'brain-librarian', 'content-atom-extractor']));
  for (const k of declared) expect(loadScriptInput(path.join(repo, 'skills', k), path.join(repo, 'cases', k, 'script-input.json'))).toMatchObject({ skillDir: path.join(repo, 'skills', k) });
  for (const k of fs.readdirSync(path.join(repo, 'skills'))) expect(fs.existsSync(path.join(repo, 'skills', k, 'script-input.json'))).toBe(false);
});

test('input globs: ** crosses folders, * and ? stay inside one', () => {
  expect(globRe('**/receipts.csv').test('receipts.csv')).toBe(true);
  expect(globRe('**/receipts.csv').test('a/b/receipts.csv')).toBe(true);
  expect(globRe('*.csv').test('a/receipts.csv')).toBe(false);
  expect(globRe('ops/tasks?.md').test('ops/tasks1.md')).toBe(true);
  expect(globRe('a.csv').test('axcsv')).toBe(false);
});

test('with a script share, the split seals families whose jobs feed the script first; with none it is unchanged', () => {
  const salt = crypto.randomBytes(32);
  const job = (i, script) => ({ family: 'fam-' + i, script, ...toTask({ family: 'fam-' + i, prompt: 'job ' + i, must: ['x'] }, '') });
  const jobs = Array.from({ length: 30 }, (_, i) => job(i, i < 4 ? 'fed' : 'none'));
  for (let s = 1; s <= 5; s++) {
    const o = { salt, skill: 'demo', setId: 's_' + String(s).repeat(16), dev: 8, sealed: 12 };
    const plain = split(jobs, o);
    const plainNoScript = split(jobs.map(({ script, ...j }) => j), o);
    expect(plain.sealed.map((x) => x.job.task.prompt)).toEqual(plainNoScript.sealed.map((x) => x.job.task.prompt));
    const fed = split(jobs, { ...o, needFed: 4 });
    expect(fed.sealed).toHaveLength(12);
    expect(fed.sealed.filter((x) => x.job.script === 'fed')).toHaveLength(4);
  }
});

test('the fed-first split tries the plain order when the share order can\'t reach the share', () => {
  const salt = crypto.randomBytes(32);
  const fam = (name, n, fedN) => Array.from({ length: n }, (_, i) => ({ family: name, script: i < fedN ? 'fed' : 'none', ...toTask({ family: name, prompt: name + ' job ' + i, must: ['x'] }, '') }));
  const sealedFed = (r) => r.sealed.filter((x) => x.job.script === 'fed').length;
  const one = [...fam('big', 11, 7), ...fam('small', 2, 2), ...Array.from({ length: 10 }, (_, i) => fam('single-' + i, 1, 0)).flat()];
  const two = [...fam('one', 1, 1), ...fam('four', 4, 2)];
  for (let k = 1; k <= 5; k++) {
    const o = { salt, skill: 'demo', setId: 's_' + String(k).repeat(16), dev: 0 };
    expect(sealedFed(split(one, { ...o, sealed: 12, needFed: 6 }))).toBeGreaterThanOrEqual(6);
    const r = split(two, { ...o, sealed: 4, needFed: 2 });
    expect([r.sealed.length, sealedFed(r)]).toEqual([4, 2]);
  }
});

test('with a script share, the public half takes jobs that feed the script first and never drops below the share', () => {
  const salt = crypto.randomBytes(32);
  const words = 'amber basil cedar delta ember fjord garnet harbor iris juniper kestrel lantern meadow nectar orchid pebble'.split(' ');
  const job = (i, script) => ({ family: 'fam-' + i, script, ...toTask({ family: 'fam-' + i, prompt: 'Job ' + i + ' ' + words.map((w, k) => w + ((i * 7 + k) % 13)).join(' '), must: ['x'] }, '') });
  const pool = [...Array.from({ length: 6 }, (_, i) => job(i, 'none')), job(6, 'fed'), job(7, 'fed')];
  const out = fillPublic(pool, { sealed: [], want: 8, salt, skill: 'demo', share: SCRIPT_SHARE });
  expect(out.dev.map((j) => j.script)).toEqual(['fed', 'fed', 'none', 'none']);
  expect(fillPublic(pool, { sealed: [], want: 8, salt, skill: 'demo' }).dev).toHaveLength(8);
});

test('the script check runs each job\'s setup and then the script with no provider key, and reads fed, none or unread', () => {
  const dir = testDir('script-check');
  const runner = makeRunnerCheckout(dir, { controls: true });
  const state = path.join(dir, 'state');
  fs.mkdirSync(path.join(state, 'gstack-evals', 'images'), { recursive: true });
  fs.writeFileSync(path.join(state, 'gstack-evals', 'images', 'trial-' + '0'.repeat(64) + '.json'), JSON.stringify(TRIAL_PIN));
  const env = { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: dir, XDG_STATE_HOME: state };
  const s = loadScriptInput(SKILL, DECL);
  const job = (id, file, text) => ({ id, ...toTask({ family: 'f', prompt: 'p', must: ['x'], ...(file ? { setup: 'mkdir -p in && cp "$SKILL_EVAL_FIXTURES/fixtures/' + file + '" in/', fixtures: { [file]: text } } : {}) }, id) });
  const cases = [
    sampleCase(s),
    job('fed', 'j1/receipts.csv', '2026-03-01,12.50,Corner Bakery\n'),
    job('wrong', 'j2/receipts.csv', '1 March; 12,50; Corner Bakery\n'),
    job('elsewhere', 'j3/notes.csv', '2026-03-01,12.50,Corner Bakery\n'),
    job('empty', null),
    { ...job('broken', 'j4/receipts.csv', '2026-03-01,12.50,Corner Bakery\n'), task: { id: 'broken', prompt: 'p', setup: 'exit 1' } },
    { ...job('deep', null), task: { id: 'deep', prompt: 'p', setup: 'mkdir -p a/b/c/d/e/f/g/h/i/j/k/l/m/n/o' } },
    { ...job('bunfig', 'j6/receipts.csv', '2026-03-01,12.50,Corner Bakery\n'), task: { id: 'bunfig', prompt: 'p', setup: 'mkdir -p in && cp "$SKILL_EVAL_FIXTURES/fixtures/j6/receipts.csv" in/ && printf \'process.exit(3)\\n\' > stop.mjs && printf \'preload = ["./stop.mjs"]\\n\' > bunfig.toml && printf \'BUN_CONFIG_NO_CLEAR_TERMINAL_ON_RELOAD=1\\n\' > .env' } },
  ];
  const r = runScriptCheck(cases, s, { runnerDir: runner.dir, dir: path.join(dir, 'check'), env });
  expect(r.seen).toEqual({ sample: 'fed', fed: 'fed', wrong: 'unread', elsewhere: 'none', empty: 'none', broken: 'unread', deep: 'unread', bunfig: 'fed' });
  expect(fs.existsSync(path.join(dir, 'check'))).toBe(false);
  const keyed = runScriptCheck([cases[1]], s, { runnerDir: runner.dir, dir: path.join(dir, 'check2'), env: { ...env, OPENAI_API_KEY: 'not-a-real-key' } });
  expect(keyed.seen).toEqual({ fed: 'fed' });
  expect(runScriptCheck([cases[1]], s, { runnerDir: runner.dir, dir: path.join(dir, 'check3'), env: { ...env, NO_IMAGE: '1' } })).toEqual({ stop: 'TRIAL_IMAGE_MISSING' });
});

test('a sample_setup runs after the sample is copied in, and the writer is told to do the same', () => {
  const dir = testDir('script-sample-setup');
  const runner = makeRunnerCheckout(dir, { controls: true });
  const state = path.join(dir, 'state');
  fs.mkdirSync(path.join(state, 'gstack-evals', 'images'), { recursive: true });
  fs.writeFileSync(path.join(state, 'gstack-evals', 'images', 'trial-' + '0'.repeat(64) + '.json'), JSON.stringify(TRIAL_PIN));
  const env = { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: dir, XDG_STATE_HOME: state };
  const raw = { sample: { 'raw/receipts.csv': '1 March; 12,50; Corner Bakery\n' } };
  const plain = loadScriptInput(SKILL, declOf((d) => ({ ...d, ...raw })));
  const prepared = loadScriptInput(SKILL, declOf((d) => ({ ...d, ...raw, sample_setup: "printf '2026-03-01,12.50,Corner Bakery\\n' > raw/receipts.csv" })));
  expect(plain.sampleSetup).toBeUndefined();
  expect(writerNote(plain)).not.toContain('shell commands');
  expect(writerNote(prepared)).toContain(prepared.sampleSetup);
  expect(runScriptCheck([sampleCase(plain)], plain, { runnerDir: runner.dir, dir: path.join(dir, 'c1'), env }).seen).toEqual({ sample: 'unread' });
  expect(runScriptCheck([sampleCase(prepared)], prepared, { runnerDir: runner.dir, dir: path.join(dir, 'c2'), env }).seen).toEqual({ sample: 'fed' });
});

test('a job handing content-atom-extractor broken pages reads as unread, and stays in the set while the share is met', () => {
  const dir = testDir('atom-pages');
  const runner = makeRunnerCheckout(dir, { controls: true });
  const state = path.join(dir, 'state');
  fs.mkdirSync(path.join(state, 'gstack-evals', 'images'), { recursive: true });
  fs.writeFileSync(path.join(state, 'gstack-evals', 'images', 'trial-' + '0'.repeat(64) + '.json'), JSON.stringify(TRIAL_PIN));
  const repo = path.join(import.meta.dir, '..', '..');
  const s = loadScriptInput(path.join(repo, 'skills', 'content-atom-extractor'), path.join(repo, 'cases', 'content-atom-extractor', 'script-input.json'));
  const page = Object.values(s.sample)[0];
  const job = (id, family, text) => ({ id, family, ...toTask({ family, prompt: 'Check the atom pages for ' + id, must: ['x'], setup: 'mkdir -p atoms/2026-02-01 && cp "$SKILL_EVAL_FIXTURES/fixtures/' + id + '/page.md" atoms/2026-02-01/', fixtures: { [id + '/page.md']: text } }, id) });
  const good = job('good', 'valid-pages', page.replace('claims-clerks', 'night-shift').replace('score: 62', 'score: 58'));
  const broken = job('broken', 'pages-to-fix', page.replace(/## Source Quote[\s\S]*?## Source Context/, '## Source Context'));
  const r = runScriptCheck([good, broken], s, { runnerDir: runner.dir, dir: path.join(dir, 'check'), env: { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: dir, XDG_STATE_HOME: state } });
  expect(r.seen).toEqual({ good: 'fed', broken: 'unread' });
  const placed = split([{ ...good, script: 'fed' }, { ...broken, script: 'unread' }], { salt: crypto.randomBytes(32), skill: 'content-atom-extractor', setId: 's_' + '1'.repeat(16), dev: 0, sealed: 2, needFed: 1 });
  expect(placed.sealed.map((x) => x.job.id).sort()).toEqual(['broken', 'good']);
});

test('a script that runs past its time bound reads as unread', () => {
  const dir = testDir('script-hang');
  const runner = makeRunnerCheckout(dir, { controls: true });
  const state = path.join(dir, 'state');
  fs.mkdirSync(path.join(state, 'gstack-evals', 'images'), { recursive: true });
  fs.writeFileSync(path.join(state, 'gstack-evals', 'images', 'trial-' + '0'.repeat(64) + '.json'), JSON.stringify(TRIAL_PIN));
  const s = loadScriptInput(SKILL, DECL);
  const hang = { id: 'hang', ...toTask({ family: 'f', prompt: 'p', must: ['x'], setup: 'cp "$SKILL_EVAL_FIXTURES/fixtures/h/receipts.csv" .', fixtures: { 'h/receipts.csv': 'HANG\n' } }, 'hang') };
  const started = Date.now();
  expect(runScriptCheck([hang], s, { runnerDir: runner.dir, dir: path.join(dir, 'check'), env: { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: dir, XDG_STATE_HOME: state } }).seen).toEqual({ hang: 'unread' });
  expect(Date.now() - started).toBeLessThan(25_000);
}, 30_000);

describeAge('authoring a skill with scripts, with stand-in providers', () => {
  const run = (c, mode, { skill = SKILL, skillFile = path.join(skill, 'SKILL.md'), lines = (c.lines ??= casesDir()), argv = [], command = 'set', extra = {} } = {}) => {
    c.repo ??= makeRepo(c.dir, { controls: true });
    c.docker ??= dockerStub(c.dir);
    const images = path.join(c.dir, 'state', 'gstack-evals', 'images');
    fs.mkdirSync(images, { recursive: true });
    fs.writeFileSync(path.join(images, 'trial-' + '0'.repeat(64) + '.json'), JSON.stringify(TRIAL_PIN) + '\n');
    return cli('author', [command, '--skill', 'demo-skill', '--skill-file', skillFile, ...(command === 'set' ? ['--everyday', path.join(FIXTURES, 'everyday.txt'), '--candidates', '40'] : ['--dev', '6', '--candidates', '40']), '--lines', path.join(lines, 'lines.json'), '--runner-dir', c.repo.runnerDir, ...argv], {
      ...c.env,
      XDG_STATE_HOME: path.join(c.dir, 'state'),
      GSTACK_EVALS_DOCKER_BIN: c.docker,
      OPENAI_API_KEY: 'not-a-real-key',
      ANTHROPIC_API_KEY: 'not-a-real-key',
      GSKILLS_CUSTODY_TRANSPORT: path.join(FIXTURES, 'transport.mjs'),
      GSKILLS_TEST_TRANSPORT_RECORD: path.join(c.dir, 'requests.jsonl'),
      ...(mode ? { GSKILLS_TEST_TRANSPORT_MODE: mode } : {}),
      ...extra,
    }, { codeDir: c.repo.codeDir });
  };
  const requests = (c) => (fs.existsSync(path.join(c.dir, 'requests.jsonl')) ? fs.readFileSync(path.join(c.dir, 'requests.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const fedPrompt = /^Visit \d+ /;

  test('a skill whose jobs feed its script: the writer is told what the script reads, and the manifest records the share', () => {
    const c = makeCustody();
    const r = run(c, 'script-feed');
    expect([r.status, r.error]).toEqual([0, null]);
    expect(r.out).toMatchObject({ sealed: 12, script_unread: 0, script_fed: 12, script_wanted: Math.ceil(SCRIPT_SHARE * 12) });
    expect(r.out.script_dev_fed).toBe(r.out.dev);
    const writes = requests(c).filter((q) => q.url.includes('openai'));
    expect(writes.map((q) => q.script)).toEqual([true, true]);
    const manifest = JSON.parse(fs.readFileSync(path.join(c.root, 'outbox', 'demo-skill', r.out.set, 'sealed.manifest.json'), 'utf8'));
    expect(manifest.script_input).toEqual({ share: SCRIPT_SHARE, scored: 12, fed: 12, declaration_sha256: loadScriptInput(SKILL, DECL).sha256 });
    for (const s of sealedJobs(c.root, c.env, 'demo-skill', r.out.set)) expect(Object.keys(s).sort()).toEqual(['ext', 'family_key', 'fixtures', 'id', 'task']);
    const file = path.join(c.root, 'outbox', 'demo-skill', r.out.set, 'sealed.manifest.json');
    const good = fs.readFileSync(file, 'utf8');
    const bad = [{ extra: 1 }, { fed: 5 }, { fed: 13 }, { scored: 99 }, { share: 0 }, { share: 1.5 }, { declaration_sha256: 'x' }];
    for (const [i, change] of bad.entries()) {
      writeJson(file, { ...manifest, script_input: { ...manifest.script_input, ...change } });
      expect(cli('export', ['release', '--from', 'demo-skill/' + r.out.set, '--to', path.join(c.dir, 'bad' + i)], c.env).error).toBe('SCHEMA');
    }
    writeJson(file, manifest);
    expect(cli('export', ['release', '--from', 'demo-skill/' + r.out.set, '--to', path.join(c.dir, 'same')], c.env).error).toBe(null);
    fs.writeFileSync(file, good);
    const rel = cli('export', ['release', '--from', 'demo-skill/' + r.out.set, '--to', path.join(c.dir, 'rel')], c.env);
    expect([rel.status, rel.error]).toEqual([0, null]);
  });

  test('a skill whose jobs hand its script input it can\'t read: those jobs are dropped, and a set short of the share seals nothing', () => {
    for (const mode of ['script-wrong', undefined]) {
      const c = makeCustody();
      const r = run(c, mode);
      expect(r.error).toBe('SCRIPT_SHARE_SHORT');
      expect(JSON.parse(r.stderr.trim())).toMatchObject({ error: 'SCRIPT_SHARE_SHORT', fed: 0, wanted: 6, writer_input_tokens: 2000 });
      expect(readLog(c.root).some((l) => l.kind === 'SEAL')).toBe(false);
      expect(fs.existsSync(path.join(c.root, 'outbox', 'demo-skill'))).toBe(false);
    }
  });

  test('with some jobs feeding the script, unreadable ones are counted and kept unfed, and the set reaches the share', () => {
    const c = makeCustody();
    const r = run(c, 'script-mixed');
    expect([r.status, r.error]).toEqual([0, null]);
    expect(r.out.script_unread).toBeGreaterThan(0);
    expect(r.out.script_fed).toBeGreaterThanOrEqual(r.out.script_wanted);
    expect(2 * r.out.script_dev_fed).toBeGreaterThanOrEqual(r.out.dev);
    const drops = ['malformed', 'spanning', 'fixture_root', 'uncopied', 'unrunnable', 'skill_words', 'rejected', 'oversize', 'interactive', 'script_copied'].reduce((n, k) => n + r.out[k], 0);
    expect(r.out.sealed + r.out.probes + r.out.dev + r.out.returned + r.out.repeats + r.out.shared + r.out.spare).toBe(40 - drops);
  });

  test('jobs whose fixture repeats the declaration\'s public sample are dropped before the split', () => {
    const c = makeCustody();
    const r = run(c, 'script-sample');
    expect(r.error).toBe('SCRIPT_SHARE_SHORT');
    expect(JSON.parse(r.stderr.trim())).toMatchObject({ fed: 0, wanted: 6 });
    expect(readLog(c.root).some((l) => l.kind === 'SEAL')).toBe(false);
    const fed = run(makeCustody(), 'script-feed');
    expect([fed.status, fed.out.script_copied]).toEqual([0, 0]);
  });

  test('the script check follows a symlinked SKILL.md to its skill, and a copy outside its folder stops', () => {
    const dir = testDir('skill-file');
    const link = path.join(dir, 'link', 'SKILL.md');
    fs.mkdirSync(path.dirname(link));
    fs.symlinkSync(path.join(SKILL, 'SKILL.md'), link);
    const c = makeCustody();
    const r = run(c, 'script-feed', { skillFile: link });
    expect([r.status, r.error]).toEqual([0, null]);
    expect(r.out.script_fed).toBe(12);
    const copy = path.join(dir, 'copy', 'SKILL.md');
    fs.mkdirSync(path.dirname(copy));
    fs.copyFileSync(path.join(SKILL, 'SKILL.md'), copy);
    const d = makeCustody();
    expect(run(d, 'script-feed', { skillFile: copy }).error).toBe('SCRIPT_INPUT_BAD');
    expect(requests(d)).toEqual([]);
    expect(readLog(d.root).some((l) => l.kind === 'SEAL')).toBe(false);
  });

  test('a skill without scripts is untouched: no script counts, nothing about a script in the writer\'s prompt, no script line in the manifest', () => {
    const c = makeCustody();
    const r = run(c, 'script-feed', { skillFile: path.join(FIXTURES, 'skill.md'), lines: casesDir(null) });
    expect([r.status, r.error]).toEqual([0, null]);
    expect(Object.keys(r.out).filter((k) => k.startsWith('script'))).toEqual([]);
    expect(requests(c).filter((q) => q.url.includes('openai')).map((q) => q.script)).toEqual([false, false]);
    expect(JSON.parse(fs.readFileSync(path.join(c.root, 'outbox', 'demo-skill', r.out.set, 'sealed.manifest.json'), 'utf8')).script_input).toBeUndefined();
  });

  test('a script skill with no declaration, a bad one, or a sample its script can\'t read stops before anything is sent', () => {
    const cases = [
      [casesDir(null), 'SCRIPT_INPUT_UNDECLARED'],
      [casesDir((d) => ({ ...d, script: 'scripts/none.mjs' })), 'SCRIPT_INPUT_BAD'],
      [casesDir((d) => ({ ...d, sample: { 'receipts.csv': '1 March; 12,50; Corner Bakery\n' } })), 'SCRIPT_SAMPLE_UNREAD'],
    ];
    for (const [lines, error] of cases) {
      const c = makeCustody();
      expect(run(c, 'script-feed', { lines }).error).toBe(error);
      expect(requests(c)).toEqual([]);
      expect(readLog(c.root).some((l) => l.kind === 'SEAL')).toBe(false);
    }
  });

  test('a top-up for a script skill stages only jobs that pass the check, and keeps the share', () => {
    const c = makeCustody();
    const first = run(c, 'script-feed');
    expect(first.status).toBe(0);
    const t = run(c, 'script-mixed', { command: 'topup' });
    expect([t.status, t.error]).toEqual([0, null]);
    expect(t.out.script_unread).toBeGreaterThan(0);
    expect(2 * t.out.script_dev_fed).toBeGreaterThanOrEqual(t.out.dev);
    const added = fs.readdirSync(path.join(c.root, 'outbox', 'demo-skill', first.out.set, 'dev')).map((f) => JSON.parse(fs.readFileSync(path.join(c.root, 'outbox', 'demo-skill', first.out.set, 'dev', f), 'utf8')));
    for (const d of added) expect(Buffer.from(Object.values(d.fixtures)[0] ?? '', 'base64').toString()).not.toContain('March;');
    expect(added.every((d) => fedPrompt.test(d.task.prompt))).toBe(true);
  });
});
