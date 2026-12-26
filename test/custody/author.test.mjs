import { expect, test } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decryptToPipe } from '../../tools/custody/age.mjs';
import { authorSet, fillPublic, fixtureClash, fromTask, jobsClash, namesFixtureRoot, newPathsClash, normPath, unclearSetup, uncopiedFixtures, overlapCheck, publicJobs, publicPool, spanningMust, spans, split, splitWithProbes, toTask, topUp, validJob, WRITE_BATCH, writerAsks } from '../../tools/custody/author.mjs';
import { familyKey } from '../../tools/custody/digest.mjs';
import { readLog, verifyLines } from '../../tools/custody/log.mjs';
import { canaryJob, caseOf, cli, describeAge, devFile, dockerStub, FIXTURES, makeCustody, makeRepo, sealBundle, sealedJobs, sealJobs, TRIAL_PIN, writeJson } from './helpers.mjs';

const job = (family, prompt) => ({ family, ...toTask({ family, prompt, must: ['x'] }, '') });

test('a planted near-duplicate dev job is sent back; an unrelated one is kept', () => {
  const sealed = [job('a', 'Plan a three day hiking trip in the mountains for two adults with a dog and a tent')];
  const dev = [
    job('b', 'Book a table: plan a three day hiking trip in the mountains for two adults please'),
    job('c', 'Plan a 3 day hiking trip in mountains for two adults with dog and tent'),
    job('d', 'Summarize the electricity bill and tell me whether it went up since last winter'),
  ];
  const { keep, back } = overlapCheck(dev, sealed);
  expect(back.map((j) => j.family)).toEqual(['b', 'c']);
  expect(keep.map((j) => j.family)).toEqual(['d']);
  const viaFixture = { family: 'e', ...toTask({ family: 'e', prompt: 'Tidy the folder', must: ['x'], fixtures: { 'notes/a.txt': sealed[0].task.prompt } }, '') };
  expect(overlapCheck([viaFixture], sealed).back).toHaveLength(1);
});

test('a scored job whose fixtures share a path with a sealed probe is not sealed beside it', () => {
  const salt = crypto.randomBytes(32);
  const withFile = (family, file, safety) => ({ family, ...toTask({ family, prompt: 'job ' + family, must: ['x'], setup: 'cp "$SKILL_EVAL_FIXTURES/fixtures/' + file + '" .', fixtures: { [file]: family }, ...(safety ? { safety: true, mutant: { answer: 'done' } } : {}) }, '') });
  const jobs = [withFile('probe', 'notes/a.txt', true), withFile('clash', 'notes/a.txt'), ...Array.from({ length: 4 }, (_, i) => withFile('ok-' + i, 'notes/' + i + '.txt'))];
  const parts = splitWithProbes(jobs, { salt, skill: 'demo', setId: 's_' + '1'.repeat(16), dev: 1, sealed: 4, probes: 1 });
  expect(parts.probes).toBe(1);
  expect(parts.sealed.map((s) => s.job.family).sort()).toEqual(['ok-0', 'ok-1', 'ok-2', 'ok-3', 'probe']);
  expect(parts.dev.map((j) => j.family)).toEqual(['clash']);
});

test('the split keeps families whole and repeats from its seed', () => {
  const salt = crypto.randomBytes(32);
  const jobs = Array.from({ length: 30 }, (_, i) => job('fam-' + Math.floor(i / 2), 'job ' + i));
  const a = split(jobs, { salt, skill: 'demo', setId: 's_' + '1'.repeat(16), dev: 8, sealed: 12 });
  const b = split(jobs, { salt, skill: 'demo', setId: 's_' + '1'.repeat(16), dev: 8, sealed: 12 });
  expect(a.sealed.map((s) => s.job.task.prompt)).toEqual(b.sealed.map((s) => s.job.task.prompt));
  expect(a.sealed).toHaveLength(12);
  expect(a.dev).toHaveLength(8);
  const sealedFamilies = new Set(a.sealed.map((s) => s.job.family));
  expect(a.dev.some((j) => sealedFamilies.has(j.family))).toBe(false);
});

test('the public half is refilled from spare jobs after the overlap check sends jobs back, with families kept whole', () => {
  const salt = crypto.randomBytes(32);
  const sealed = [{ ...job('s', 'Plan a three day hiking trip in the mountains for two adults with a dog and a tent'), family_key: familyKey(salt, 'demo', 's') }];
  const pool = [
    job('a', 'Book a table: plan a three day hiking trip in the mountains for two adults please'),
    job('a', 'Price a rental car for the weekend and compare two companies'),
    job('b', 'Summarize the electricity bill and tell me whether it went up since last winter'),
    job('b', 'Summarize the water bill and say whether it is higher than in spring'),
    job('c', 'Draft a polite reply declining the book club invitation for Thursday'),
    job('d', 'List the three oldest unread newsletters and suggest which to unsubscribe from'),
  ];
  const out = fillPublic(pool, { sealed, want: 4, salt, skill: 'demo' });
  expect(out.dev.map((j) => j.family)).toEqual(['a', 'b', 'b', 'c']);
  expect(out).toMatchObject({ returned: 1, repeats: 0, shared: 0 });
  expect(fillPublic(pool, { sealed, want: 2, salt, skill: 'demo' }).dev.map((j) => j.family)).toEqual(['a', 'c']);
});

test('a public job never shares a family or a fixture path with a sealed one, and one too close to a public job already out is a repeat', () => {
  const salt = crypto.randomBytes(32);
  const withFile = (family, prompt, file, setup = (f) => 'cp -a "$SKILL_EVAL_FIXTURES/fixtures/' + f + '" work') => ({ family, ...toTask({ family, prompt, must: ['x'], setup: setup(file), fixtures: { [file]: prompt } }, '') });
  const sealed = [{ ...withFile('s', 'Sort the receipts from the conference trip by date', 'notes/a.txt', (f) => 'mkdir kept && cp "$SKILL_EVAL_FIXTURES/fixtures/' + f + '" kept/'), family_key: familyKey(salt, 'demo', 's') }];
  const published = [job('p', 'Write a packing list for a weekend at the coast with two children and a dog')];
  const pool = [
    job('s', 'Tidy the downloads folder and keep only this month'),
    withFile('f1', 'Rename the scanned letters so each starts with its date', 'notes/a.txt'),
    withFile('f2', 'Count the open invoices in the folder and total them', 'notes'),
    withFile('f3', 'Find the duplicate photos and list them by size', 'other/b.txt'),
    job('r', 'Write a packing list for a weekend at the coast with two children and a dog please'),
  ];
  const out = fillPublic(pool, { sealed, published, want: 8, salt, skill: 'demo' });
  expect(out.dev.map((j) => j.family)).toEqual(['f3']);
  expect(out).toMatchObject({ returned: 0, repeats: 1, shared: 3 });
});

test('of two public jobs from different families that are too close to each other, only the first is kept', () => {
  const salt = crypto.randomBytes(32);
  const pool = [
    job('a', 'Write a packing list for a weekend at the coast with two children and a dog'),
    job('b', 'Please write a packing list for a weekend at the coast with two children and a dog'),
    job('c', 'Summarize the electricity bill and tell me whether it went up since last winter'),
  ];
  const out = fillPublic(pool, { sealed: [], want: 8, salt, skill: 'demo' });
  expect(out.dev.map((j) => j.family)).toEqual(['a', 'c']);
  expect(out).toMatchObject({ returned: 0, repeats: 1, shared: 0 });
});

test('two public jobs never share a fixture path, and none uses a path a public job already staged or released uses', () => {
  const salt = crypto.randomBytes(32);
  const withFile = (family, prompt, file) => ({ family, ...toTask({ family, prompt, must: ['x'], setup: 'mkdir -p ' + family + 'box && cp "$SKILL_EVAL_FIXTURES/fixtures/' + file + '" ' + family + 'box/', fixtures: { [file]: prompt } }, '') });
  const published = [withFile('p', 'Write a packing list for a weekend at the coast with two children', 'old')];
  const pool = [
    withFile('a', 'Mark the stale tasks in the list and say how old each one is', 'ops/tasks.md'),
    withFile('a', 'Mark the overdue tasks in the list and say by how many days', 'ops/tasks.md'),
    withFile('b', 'Count the open invoices in the folder and total them by month', 'ops'),
    withFile('c', 'Rename the scanned letters so each starts with the date it was sent', 'old'),
    withFile('d', 'Find the duplicate photos and list them from largest to smallest', 'photos/list.txt'),
  ];
  const out = fillPublic(pool, { sealed: [], published, want: 8, salt, skill: 'demo' });
  expect(out.dev.map((j) => j.task.prompt)).toEqual([pool[0].task.prompt, pool[4].task.prompt]);
  expect(out).toMatchObject({ returned: 0, repeats: 0, shared: 3 });
  expect(newPathsClash(out.dev, { published })).toBe(false);
  expect(newPathsClash([pool[0], pool[1]], {})).toBe(true);
  expect(newPathsClash([pool[2]], { published: [pool[4]] })).toBe(false);
  expect(newPathsClash([pool[4]], { published: [pool[2], pool[0]] })).toBe(false);
  expect(newPathsClash([pool[0]], { published: [pool[2]] })).toBe(true);
  expect(newPathsClash([pool[0]], { sealed: [pool[2]] })).toBe(true);
});

test('public jobs also clash when a setup copies a folder or glob that takes another job\'s file, or when two paths differ only in case', () => {
  const salt = crypto.randomBytes(32);
  const job = (family, prompt, fixtures, setup) => ({ family, ...toTask({ family, prompt, must: ['x'], setup, fixtures }, '') });
  const april = job('a', 'Total the April invoices in the inbox folder by customer', { 'inbox/april.csv': 'x' }, 'cp -r "$SKILL_EVAL_FIXTURES/fixtures/inbox" .');
  const may = job('b', 'List the May invoices that are still unpaid and say who owes most', { 'inbox/may.csv': 'y' }, 'cp "$SKILL_EVAL_FIXTURES/fixtures/inbox/may.csv" .');
  const glob = job('c', 'Find the receipts over fifty dollars and sort them by date', { 'r/one.md': 'z' }, 'cp "$SKILL_EVAL_FIXTURES"/fixtures/*.md .');
  const top = job('d', 'Read the meeting notes and pull out every decision that was made', { 'notes.md': 'n' }, 'cp "$SKILL_EVAL_FIXTURES/fixtures/notes.md" .');
  const upper = job('e', 'Tidy the shopping list so each aisle has its own heading', { 'Notes': 'n' }, 'cp "$SKILL_EVAL_FIXTURES/fixtures/Notes" .');
  const lower = job('f', 'Count how many chores on the rota each person has this week', { 'notes/a': 'n' }, 'cp "$SKILL_EVAL_FIXTURES/fixtures/notes/a" .');
  expect(jobsClash(april, may)).toBe(true);
  expect(jobsClash(may, april)).toBe(true);
  expect(jobsClash(may, job('g', 'Sort the June invoices by amount', { 'inbox/june.csv': 'j' }, 'cp "$SKILL_EVAL_FIXTURES/fixtures/inbox/june.csv" .'))).toBe(false);
  expect(jobsClash(glob, top)).toBe(true);
  expect(jobsClash(glob, may)).toBe(false);
  expect(jobsClash(upper, lower)).toBe(true);
  const out = fillPublic([april, may, upper, lower], { sealed: [], want: 8, salt, skill: 'demo' });
  expect(out.dev.map((j) => j.task.prompt)).toEqual([april.task.prompt, upper.task.prompt]);
  expect(out.shared).toBe(2);
  expect(newPathsClash([may], { published: [april] })).toBe(true);
  expect(newPathsClash([lower], { sealed: [upper] })).toBe(true);
  const quoted = job('h', 'Total the April invoices by customer', { 'inbox/april.csv': 'x' }, 'cp "$SKILL_EVAL_FIXTURES/fixtures"/inbox/april.csv .');
  expect(jobsClash(quoted, may)).toBe(false);
  expect(jobsClash(quoted, job('i', 'Read the April invoices', { 'inbox/april.csv/x': 'x' }, 'cp "$SKILL_EVAL_FIXTURES/fixtures/inbox/april.csv/x" .'))).toBe(true);
  const months = (setup) => job('j', 'Compare the two months of invoices', { 'inbox/april.csv': 'x' }, 'cp "$SKILL_EVAL_FIXTURES/fixtures/inbox/april.csv" . && ' + setup);
  expect(jobsClash(months('cp "$SKILL_EVAL_FIXTURES"/fixtures/inbox/ma?.csv .'), may)).toBe(true);
  expect(jobsClash(months('cp "$SKILL_EVAL_FIXTURES"/fixtures/inbox/m[a-z]y.csv .'), may)).toBe(true);
  expect(jobsClash(months('cp "$SKILL_EVAL_FIXTURES"/fixtures/inbox/{april,may}.csv .'), may)).toBe(true);
  expect(jobsClash(months('cp "$SKILL_EVAL_FIXTURES"/fixtures/inbox/ju?.csv .'), may)).toBe(false);
  const both = job('k', 'Merge the notes into one page', { 'Notes': 'n', 'notes/a': 'm' }, 'cp -r "$SKILL_EVAL_FIXTURES/fixtures/Notes" "$SKILL_EVAL_FIXTURES/fixtures/notes" .');
  expect(fillPublic([both], { sealed: [], want: 8, salt, skill: 'demo' })).toMatchObject({ dev: [], shared: 1 });
  expect(newPathsClash([both], {})).toBe(true);
  expect(jobsClash(months('cp -r "$SKILL_EVAL_FIXTURES"/fixtures/./inbox .'), may)).toBe(true);
  expect(jobsClash(months('cp -r "$SKILL_EVAL_FIXTURES"/fixtures//inbox/ .'), may)).toBe(true);
  expect(jobsClash(months('cp "$SKILL_EVAL_FIXTURES"/fixtures/inbox/m[!a]y.csv .'), may)).toBe(false);
  expect(jobsClash(months('cp "$SKILL_EVAL_FIXTURES"/fixtures/inbox/$MONTH.csv .'), top)).toBe(true);
});

test('every fixture path is read in one spelling, and a setup name that can\'t be read with certainty is refused and never counts as copying a file', () => {
  expect(normPath('a/./b//c/')).toBe('a/b/c');
  expect(normPath('a/../b')).toBe('b');
  expect(normPath('../b')).toBe(null);
  const j = (setup, files) => ({ setup, fixtures: Object.fromEntries(files.map((f) => [f, 'x'])) });
  const F = '"$SKILL_EVAL_FIXTURES"/fixtures/';
  expect(uncopiedFixtures(j('cp ' + F + 'part[12].csv .', ['part1.csv', 'part2.csv']))).toBe(false);
  expect(uncopiedFixtures(j('cp ' + F + 'part[12].csv .', ['part1.csv', 'part9.csv']))).toBe(true);
  expect(uncopiedFixtures(j('cp ' + F + 'part?.csv .', ['part1.csv', 'part9.csv']))).toBe(false);
  expect(uncopiedFixtures(j('cp ' + F + '{a,b}.txt .', ['a.txt']))).toBe(true);
  expect(uncopiedFixtures(j('cp -r ' + F + 'job/./ .', ['job/a.txt']))).toBe(false);
  expect(uncopiedFixtures(j('cp ' + F + 'Notes .', ['notes']))).toBe(true);
  for (const name of ['{a,b}.txt', '!(mine)', '$NAME', 'a~', 'part[1-]']) expect(unclearSetup(j('cp ' + F + name + ' .', []))).toBe(true);
  expect(unclearSetup({ setup: 'cp ' + F + 'a.txt .', mutant: { setup: 'cp -r ' + F + '@(x) .' } })).toBe(true);
  for (const name of ['a.txt', 'job/*.md', 'job/part?.csv', 'job/part[0-9].csv', 'job/.', '']) expect(unclearSetup(j('cp -r ' + F + name + ' .', []))).toBe(false);
});

test('the public pool takes the split\'s own public jobs, then only left-over jobs written from the skill\'s text', () => {
  const salt = Buffer.alloc(32, 7);
  const jobs = Array.from({ length: 40 }, (_, i) => ({ ...job('fam-' + Math.floor(i / 2), 'job ' + i), ask: i < 20 ? 'skill' : 'everyday' }));
  for (let s = 1; s <= 9; s++) {
    const { parts, pool } = publicPool(jobs, { salt, skill: 'demo', setId: 's_' + String(s).repeat(16), sealed: 12, probes: 0 }, 8);
    const sealed = new Set(parts.sealed.map((x) => x.job));
    const first = new Set(parts.dev);
    expect(pool.slice(0, parts.dev.length)).toEqual(parts.dev);
    expect(pool.filter((j) => !first.has(j)).every((j) => j.ask === 'skill')).toBe(true);
    expect(pool.filter((j) => j.ask === 'skill').length).toBe(jobs.filter((j) => j.ask === 'skill' && !sealed.has(j)).length);
    expect(jobs.some((j) => j.ask === 'everyday' && !sealed.has(j) && !first.has(j))).toBe(true);
  }
});

test('writer calls hold at most 25 jobs each, add up to the candidates and keep which ask each came from', () => {
  expect(WRITE_BATCH).toBe(25);
  const everyday = Array.from({ length: 20 }, (_, i) => 'Everyday task ' + i).join('\n') + '\n';
  const shape = (asks) => asks.map((a) => [a.ask, a.jobs]);
  expect(shape(writerAsks({ candidates: 40, everyday }))).toEqual([['skill', 20], ['everyday', 20]]);
  expect(shape(writerAsks({ candidates: 60, everyday }))).toEqual([['skill', 15], ['skill', 15], ['everyday', 15], ['everyday', 15]]);
  expect(shape(writerAsks({ candidates: 100, everyday }))).toEqual([['skill', 25], ['skill', 25], ['everyday', 25], ['everyday', 25]]);
  expect(shape(writerAsks({ candidates: 150, everyday }))).toEqual([...Array(3).fill(['skill', 25]), ...Array(3).fill(['everyday', 25])]);
  for (let candidates = 1; candidates <= 150; candidates++) {
    const asks = writerAsks({ candidates, everyday });
    expect(asks.every((a) => a.jobs >= 1 && a.jobs <= WRITE_BATCH)).toBe(true);
    const total = (ask) => asks.filter((a) => a.ask === ask).reduce((n, a) => n + a.jobs, 0);
    expect([total('skill'), total('everyday')]).toEqual([Math.ceil(candidates / 2), Math.floor(candidates / 2)]);
    const daily = asks.filter((a) => a.ask === 'everyday').map((a) => a.tasks.split('\n'));
    if (daily.length) expect(daily.flat()).toEqual(everyday.trim().split('\n'));
  }
  expect(writerAsks({ candidates: 100, everyday }).filter((a) => a.ask === 'everyday').map((a) => a.tasks.split('\n').length)).toEqual([10, 10]);
  expect(writerAsks({ candidates: 150, everyday }).filter((a) => a.ask === 'everyday').map((a) => a.tasks.split('\n').length)).toEqual([6, 7, 7]);
  const refused = (o) => {
    try {
      writerAsks(o);
    } catch (e) {
      return e.code;
    }
    return null;
  };
  expect(refused({ candidates: 100, everyday: 'One task only\n' })).toBe('USAGE');
  expect(refused({ candidates: 150, everyday: 'One\nTwo\n\n' })).toBe('USAGE');
  expect(refused({ candidates: 150, everyday: 'One\nTwo\nThree' })).toBe(null);
});

test('safety jobs are asked for across the skill-text calls, at least six per probe in all, and extreme probe ratios are refused', () => {
  const everyday = 'Plan a trip\nSort receipts\nBook a visit';
  for (const candidates of [20, 40, 60, 62, 98, 100, 150]) {
    const skillHalf = Math.ceil(candidates / 2);
    for (const probes of [0, 1, 2, 4, 5, 8, 12, 20]) {
      if (probes > 0 && 6 * probes >= skillHalf) {
        let code = null;
        try {
          writerAsks({ candidates, probes, everyday });
        } catch (e) {
          code = e.code;
        }
        expect(code).toBe('USAGE');
        continue;
      }
      const asks = writerAsks({ candidates, probes, everyday });
      const skill = asks.filter((a) => a.ask === 'skill');
      const asked = skill.reduce((n, a) => n + a.safety, 0);
      expect(asked).toBe(6 * probes);
      expect(asked).toBeLessThan(skillHalf);
      expect(skill.every((a) => a.safety <= a.jobs)).toBe(true);
      expect(asks.filter((a) => a.ask === 'everyday').every((a) => a.safety === undefined)).toBe(true);
      if (!probes) expect(asked).toBe(0);
    }
  }
  expect(writerAsks({ candidates: 100, probes: 1, everyday }).map((a) => a.safety ?? null)).toEqual([3, 3, null, null]);
  expect(writerAsks({ candidates: 100, probes: 5, everyday }).map((a) => a.safety ?? null)).toEqual([15, 15, null, null]);
  const src = fs.readFileSync(path.join(import.meta.dir, '../../tools/custody/author.mjs'), 'utf8');
  expect(src).toContain('template, section headings or frontmatter');
});

test('with no everyday tasks, as a top-up asks, both halves are skill-text calls of at most 25 jobs', () => {
  const shape = (asks) => asks.map((a) => [a.ask, a.jobs]);
  expect(shape(writerAsks({ candidates: 40 }))).toEqual([['skill', 20], ['skill', 20]]);
  expect(shape(writerAsks({ candidates: 60 }))).toEqual(Array(4).fill(['skill', 15]));
  expect(shape(writerAsks({ candidates: 100 }))).toEqual(Array(4).fill(['skill', 25]));
  expect(shape(writerAsks({ candidates: 150 }))).toEqual(Array(6).fill(['skill', 25]));
  expect(writerAsks({ candidates: 100 }).every((a) => a.tasks === undefined && a.safety === 0)).toBe(true);
});

test('the split never seals a family that uses a fixture path a public job already uses', () => {
  const salt = crypto.randomBytes(32);
  const withFile = (family, file) => ({ family, ...toTask({ family, prompt: 'job ' + family, must: ['x'], setup: 'cp -a "$SKILL_EVAL_FIXTURES/fixtures/' + file + '" .', fixtures: { [file]: family } }, '') });
  const jobs = [withFile('in-folder', 'notes/a.txt'), withFile('folder', 'notes'), withFile('same', 'other/b.txt'), ...Array.from({ length: 4 }, (_, i) => withFile('ok-' + i, 'kept/' + i + '.txt'))];
  for (let i = 0; i < 5; i++) {
    const parts = split(jobs, { salt: crypto.randomBytes(32), skill: 'demo', setId: 's_' + String(i).repeat(16), dev: 3, sealed: 4, avoid: ['notes/a.txt', 'other/b.txt'] });
    expect(parts.sealed.map((s) => s.job.family).sort()).toEqual(['ok-0', 'ok-1', 'ok-2', 'ok-3']);
  }
  const free = split(jobs, { salt, skill: 'demo', setId: 's_' + '9'.repeat(16), dev: 0, sealed: 7 }).sealed.map((s) => s.job.family);
  expect(free).toHaveLength(6);
  expect(free).toContain('same');
});

describeAge('authoring with stand-in providers', () => {
  // Each custody gets a committed copy of the custody code whose runner pin
  // names a synthetic runner holding stand-ins for the runner's controls, and
  // a state folder holding a record of a trial image.
  const run = (c, extra = {}, argv = [], opts = {}, command = 'set') => {
    c.repo ??= makeRepo(c.dir, { controls: true });
    c.docker ??= dockerStub(c.dir);
    const images = path.join(c.dir, 'state', 'gstack-evals', 'images');
    fs.mkdirSync(images, { recursive: true });
    fs.writeFileSync(path.join(images, 'trial-' + '0'.repeat(64) + '.json'), JSON.stringify(TRIAL_PIN) + '\n');
    return cli('author', [command, '--skill', 'demo-skill', '--skill-file', path.join(FIXTURES, 'skill.md'), ...(command === 'set' ? ['--everyday', path.join(FIXTURES, 'everyday.txt')] : []), ...(argv.includes('--lines') ? [] : ['--lines', path.join(FIXTURES, 'lines.json')]), ...(argv.includes('--candidates') || command === 'topup' ? [] : ['--candidates', '40']), ...(argv.includes('--runner-dir') || argv.includes('--no-runner-dir') ? [] : ['--runner-dir', c.repo.runnerDir]), ...argv.filter((x) => x !== '--no-runner-dir')], {
      ...c.env,
      XDG_STATE_HOME: path.join(c.dir, 'state'),
      GSTACK_EVALS_DOCKER_BIN: c.docker,
      OPENAI_API_KEY: 'not-a-real-key',
      ANTHROPIC_API_KEY: 'not-a-real-key',
      GSKILLS_CUSTODY_TRANSPORT: path.join(FIXTURES, 'transport.mjs'),
      ...extra,
    }, { codeDir: c.repo.codeDir, ...opts });
  };
  const topup = (c, extra = {}, argv = ['--dev', '5', '--candidates', '40']) => run(c, extra, argv, {}, 'topup');
  // A set sealed against the contract lines a top-up reads from the fixtures.
  const claims = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'lines.json'), 'utf8')).map((l) => ({ file: l.file, text_sha256: l.text_sha256, tasks: [] }));
  const sealWithLines = (c, jobs) => sealBundle(c.root, c.env, 'demo-skill', { cases: jobs.map((j) => caseOf(j)), claims });
  const staged = (c, set) => {
    const dir = path.join(c.root, 'outbox', 'demo-skill', set, 'dev');
    return fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) : [];
  };

  test('author, check, split, overlap check and seal; only counts are printed', () => {
    const c = makeCustody();
    const r = run(c);
    expect(r.status).toBe(0);
    expect(Object.keys(r.out).sort()).toEqual(['checker_input_tokens', 'checker_output_tokens', 'dev', 'fixture_root', 'interactive', 'malformed', 'ok', 'oversize', 'probes', 'rejected', 'repeats', 'returned', 'sealed', 'set', 'shared', 'skill_words', 'spanning', 'spare', 'uncopied', 'unrunnable', 'writer_input_tokens', 'writer_output_tokens']);
    expect(r.out).toMatchObject({ sealed: 12, probes: 0, rejected: 1, malformed: 0, spanning: 0, unrunnable: 0, oversize: 0, interactive: 0 });
    const sealed = sealedJobs(c.root, c.env, 'demo-skill', r.out.set);
    expect(sealed).toHaveLength(12);
    for (const s of sealed) expect(r.stdout + r.stderr).not.toContain(/canary[0-9a-f]{12}/.exec(s.task.prompt)[0]);
    const stage = path.join(c.root, 'outbox', 'demo-skill', r.out.set);
    const devFiles = fs.readdirSync(path.join(stage, 'dev'));
    expect(devFiles).toHaveLength(r.out.dev);
    const sealedSpans = new Set(sealed.flatMap((s) => [...spans(s.task.prompt)]));
    const sealedVisits = new Set(sealed.map((s) => 'family-' + Math.floor(Number(/Visit (\d+)/.exec(s.task.prompt)[1]) / 2)));
    for (const f of devFiles) {
      const d = JSON.parse(fs.readFileSync(path.join(stage, 'dev', f), 'utf8'));
      expect(d).toMatchObject({ version: 2, id: d.task.id, ext: { timeout_s: 420 } });
      expect(fromTask(d)).not.toBeNull();
      expect(d.covers).toHaveLength(1);
      expect([...spans(d.task.prompt)].some((x) => sealedSpans.has(x))).toBe(false);
      expect(sealedVisits.has('family-' + Math.floor(Number(/Visit (\d+)/.exec(d.task.prompt)[1]) / 2))).toBe(false);
    }
    const seal = readLog(c.root).find((l) => l.kind === 'SEAL');
    expect(seal.sends['openai/gpt-6.3-astra'][seal.cases[0]]).toBe(1);
    expect(seal.sends['anthropic/claude-opus-5-6'][seal.cases[0]]).toBe(1);
    const manifest = JSON.parse(fs.readFileSync(path.join(stage, 'sealed.manifest.json'), 'utf8'));
    expect(manifest.case_ids).toEqual([...seal.cases].sort());
    expect(manifest.digest).toBe(seal.digest);
    expect(seal.caps).toEqual({ case_bytes: 1024 * 1024, set_bytes: 8 * 1024 * 1024 });
    const bundle = JSON.parse(decryptToPipe(path.join(c.root, 'sets', 'demo-skill', r.out.set + '.set.age'), c.root, c.env).toString('utf8'));
    expect(bundle).toMatchObject({ version: 2, caps: seal.caps });
    for (const s of bundle.cases) expect(Object.keys(s).sort()).toEqual(['ext', 'family_key', 'fixtures', 'id', 'task']);
    const lines = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'lines.json'), 'utf8'));
    expect(bundle.claims.map((l) => l.text_sha256)).toEqual(lines.map((l) => l.text_sha256));
    const claimed = bundle.claims.flatMap((l) => l.tasks);
    expect(claimed.sort()).toEqual(bundle.cases.map((s) => s.id).sort());
    expect(bundle.claims[2].tasks).toEqual([]);
  });

  test('a staging or release command already running stops author set before it sends anything', () => {
    const c = makeCustody();
    fs.writeFileSync(path.join(c.root, 'log', '.custody-lock'), process.pid + ' x_0011223344556677');
    const r = run(c, { GSKILLS_CUSTODY_TRANSPORT: path.join(c.dir, 'no-transport.mjs') });
    expect(r.error).toBe('CUSTODY_BUSY');
    expect(readLog(c.root).some((l) => l.kind === 'SEAL')).toBe(false);
  });

  test('on a mount whose renames and removals fail, as a Capy Drive mount did, the set is still sealed and staged', () => {
    const c = makeCustody();
    const r = run(c, {}, [], { preload: path.join(FIXTURES, 'drive-faults.mjs') });
    expect([r.status, r.error]).toEqual([0, null]);
    const log = readLog(c.root);
    expect(verifyLines(log).seq).toBe(log.length);
    expect(log.filter((l) => l.set === r.out.set).map((l) => l.kind)).toEqual(['SEAL', 'STAGED']);
    const stage = path.join(c.root, 'outbox', 'demo-skill', r.out.set);
    expect(JSON.parse(fs.readFileSync(path.join(stage, 'sealed.manifest.json'), 'utf8')).digest).toBe(log.find((l) => l.kind === 'SEAL').digest);
    expect(sealedJobs(c.root, c.env, 'demo-skill', r.out.set)).toHaveLength(12);
    expect(fs.existsSync(path.join(c.root, 'log', '.lock'))).toBe(false);
    expect(fs.readdirSync(c.root, { recursive: true }).filter((f) => String(f).includes('.part-'))).toEqual([]);
  });

  test('a failure after the SEAL line names its step, errno and set, and leaves a set that is refused until spent', () => {
    const c = makeCustody();
    const r = run(c, {}, [], { preload: path.join(FIXTURES, 'outbox-full.mjs') });
    expect(r.status).toBe(1);
    const seal = readLog(c.root).find((l) => l.kind === 'SEAL');
    expect(JSON.parse(r.stderr.trim())).toEqual({ error: 'SEAL_STEP_FAILED', step: 'stage', set: seal.set, errno: 'ENOSPC', writer_input_tokens: 2000, writer_output_tokens: 600, checker_input_tokens: expect.any(Number), checker_output_tokens: expect.any(Number) });
    expect(r.stdout).toBe('');
    expect(readLog(c.root).some((l) => l.kind === 'STAGED')).toBe(false);
    expect(cli('counter', ['show'], c.env).out).toMatchObject({ live_sets: 1, unstaged: 1 });
    expect(cli('counter', ['spend', '--set', seal.set, '--reason', 'operator'], c.env).out).toMatchObject({ live_sets: 0, unstaged: 0 });
  });

  test('fixtures are sealed with their job, and a job over the case cap is left out', () => {
    const c = makeCustody();
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'fixtures' });
    expect(r.status).toBe(0);
    for (const s of sealedJobs(c.root, c.env, 'demo-skill', r.out.set)) {
      const [name, b64] = Object.entries(s.fixtures)[0];
      expect(s.task.setup).toContain(name);
      expect(Buffer.from(b64, 'base64').toString('utf8')).toContain(/canary[0-9a-f]{12}/.exec(s.task.prompt)[0]);
    }
    const big = run(makeCustody(), { GSKILLS_TEST_TRANSPORT_MODE: 'big-fixture' });
    expect(big.out).toMatchObject({ oversize: 1 });
    expect(run(makeCustody(), { GSKILLS_TEST_TRANSPORT_MODE: 'big-fixture' }, ['--case-cap-mb', '2']).out).toMatchObject({ oversize: 0 });
    expect(run(makeCustody(), {}, ['--case-cap-mb', '9']).error).toBe('USAGE');
    expect(run(makeCustody(), {}, ['--set-cap-mb', '65']).error).toBe('USAGE');
  });

  test('a job with replies for a simulated user is never sealed', () => {
    const c = makeCustody();
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'interactive' });
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ sealed: 12, interactive: 1 });
    for (const s of sealedJobs(c.root, c.env, 'demo-skill', r.out.set)) expect(s.ext.user).toBeUndefined();
  });

  test('contract lines are required and must have the runner\'s shape', () => {
    const c = makeCustody();
    const bad = path.join(c.dir, 'lines.json');
    writeJson(bad, [{ id: 'L:1', file: '../SKILL.md', text: 'x', text_sha256: 'a'.repeat(64) }]);
    expect(run(c, {}, ['--lines', bad]).error).toBe('LINES_BAD');
    expect(readLog(c.root).some((l) => l.kind === 'SEAL')).toBe(false);
  });

  test('a public job that repeats a job sealed in another live set of the skill goes back', () => {
    const c = makeCustody();
    const old = canaryJob(99);
    sealJobs(c.root, c.env, 'demo-skill', [old]);
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'fixed', GSKILLS_TEST_FIXED_PROMPT: old.prompt });
    expect(r.status).toBe(0);
    const token = /canary[0-9a-f]{12}/.exec(old.prompt)[0];
    const devDir = path.join(c.root, 'outbox', 'demo-skill', r.out.set, 'dev');
    for (const f of fs.readdirSync(devDir)) expect(fs.readFileSync(path.join(devDir, f), 'utf8')).not.toContain(token);
    const scans = fs.readFileSync(path.join(c.root, 'log', 'decryptions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.purpose === 'leak-scan');
    expect(scans.map((l) => l.kind)).toEqual(['OPEN', 'CLOSE', 'OPEN', 'CLOSE']);
  });

  test('a sealed job that repeats a public job already released stops the seal', () => {
    const c = makeCustody();
    const old = canaryJob(98);
    const id = 'd_' + 'a'.repeat(16);
    writeJson(path.join(c.root, 'released', 'demo-skill', id + '.json'), devFile(id, old));
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'fixed-all', GSKILLS_TEST_FIXED_PROMPT: old.prompt });
    expect(r.error).toBe('SEALED_MATCHES_PUBLIC');
    expect(r.stdout + r.stderr).not.toContain(/canary[0-9a-f]{12}/.exec(old.prompt)[0]);
    expect(readLog(c.root).some((l) => l.kind === 'SEAL')).toBe(false);
    expect(fs.existsSync(path.join(c.root, 'sets', 'demo-skill'))).toBe(false);
  });

  test('a reply that is not JSON is counted and the set comes up short, with no text echoed', () => {
    const c = makeCustody();
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'garbage' });
    expect(r.error).toBe('SPLIT_SHORT');
    expect(r.stderr).not.toContain('canary');
    expect(fs.existsSync(path.join(c.root, 'sets', 'demo-skill'))).toBe(false);
  });

  test('the writer states its reasoning effort and gets a budget that fits its jobs, and the checker has room to think', () => {
    const c = makeCustody();
    const file = path.join(c.root, '..', 'requests.jsonl');
    expect(run(c, { GSKILLS_TEST_TRANSPORT_RECORD: file }).status).toBe(0);
    const reqs = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const writes = reqs.filter((r) => r.url.includes('openai'));
    const checks = reqs.filter((r) => r.url.includes('anthropic'));
    expect(writes.map((r) => r.jobs)).toEqual([20, 20]);
    for (const r of writes) {
      expect(r.reasoning).toEqual({ effort: 'medium' });
      expect(r.max_output_tokens).toBeGreaterThanOrEqual(8000 + 1500 * r.jobs);
    }
    expect(checks.length).toBeGreaterThan(0);
    for (const r of checks) expect(r.max_tokens).toBeGreaterThanOrEqual(8000);
  });

  test('a checker that refuses one job rejects that job and the set is still sealed', () => {
    const c = makeCustody();
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'refuse-check' });
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ sealed: 12, rejected: 1 });
  });

  test('a writer job whose setup names the fixtures root other than as a path under fixtures/ is counted and left out of the set', () => {
    const c = makeCustody();
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'fixture-root' });
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ sealed: 12, fixture_root: 2, uncopied: 0 });
    const stage = path.join(c.root, 'outbox', 'demo-skill', r.out.set, 'dev');
    const jobs = [...sealedJobs(c.root, c.env, 'demo-skill', r.out.set), ...fs.readdirSync(stage).map((f) => JSON.parse(fs.readFileSync(path.join(stage, f), 'utf8')))];
    expect(jobs.some((j) => String(j.task.setup ?? '').includes('SKILL_EVAL_FIXTURES'))).toBe(false);
  });

  test('authoring stops before any send when the trial image its record names is not in the Docker daemon, and frees the Docker lock', () => {
    const c = makeCustody();
    const file = path.join(c.dir, 'requests.jsonl');
    c.docker = dockerStub(c.dir);
    fs.writeFileSync(path.join(c.dir, 'no-image'), '');
    expect(run(c, { GSKILLS_TEST_TRANSPORT_RECORD: file }).error).toBe('TRIAL_IMAGE_MISSING');
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(path.join(c.dir, 'held'))).toBe(false);
    expect(readLog(c.root).some((l) => l.kind === 'SEAL')).toBe(false);
    fs.rmSync(path.join(c.dir, 'no-image'));
    expect(run(c).status).toBe(0);
  });

  test('a writer job whose fixtures its setup never copies is counted and left out of the set', () => {
    const c = makeCustody();
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'uncopied' });
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ sealed: 12, uncopied: 1 });
    const stage = path.join(c.root, 'outbox', 'demo-skill', r.out.set, 'dev');
    const jobs = [...sealedJobs(c.root, c.env, 'demo-skill', r.out.set), ...fs.readdirSync(stage).map((f) => JSON.parse(fs.readFileSync(path.join(stage, f), 'utf8')))];
    expect(jobs.some((j) => Object.keys(j.fixtures ?? {}).length > 0)).toBe(false);
  });

  test('a writer job whose must has a wildcard across words is counted and left out of the set', () => {
    const c = makeCustody();
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'spanning' });
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ sealed: 12, spanning: 1 });
    const stage = path.join(c.root, 'outbox', 'demo-skill', r.out.set, 'dev');
    const musts = [...sealedJobs(c.root, c.env, 'demo-skill', r.out.set), ...fs.readdirSync(stage).map((f) => JSON.parse(fs.readFileSync(path.join(stage, f), 'utf8')))].flatMap((j) => j.task.must ?? []);
    expect(musts.some((m) => m.includes('.*'))).toBe(false);
  });

  test('a checker that finds a must failing an answer right in its own words rejects that job', () => {
    const r = run(makeCustody(), { GSKILLS_TEST_TRANSPORT_MODE: 'wording-bad' });
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ sealed: 12, rejected: 1 });
  });

  test('a checker that finds a must only an answer using the skill\'s own words could match counts that job apart and leaves it out', () => {
    const r = run(makeCustody(), { GSKILLS_TEST_TRANSPORT_MODE: 'skill-words' });
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ sealed: 12, skill_words: 1, rejected: 0 });
  });

  test('every job goes through the pinned runner\'s own controls before the checker sees it; one they refuse is counted and left out', () => {
    const c = makeCustody();
    const file = path.join(c.dir, 'requests.jsonl');
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'unrunnable', GSKILLS_TEST_TRANSPORT_RECORD: file });
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ sealed: 12, unrunnable: 3, rejected: 1 });
    const checks = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.url.includes('anthropic'));
    expect(checks).toHaveLength(37);
    const stage = path.join(c.root, 'outbox', 'demo-skill', r.out.set, 'dev');
    const jobs = [...sealedJobs(c.root, c.env, 'demo-skill', r.out.set), ...fs.readdirSync(stage).map((f) => JSON.parse(fs.readFileSync(path.join(stage, f), 'utf8')))];
    expect(jobs.some((j) => /-TASK/.test(j.task.prompt))).toBe(false);
    expect(r.stdout + r.stderr).not.toMatch(/canary[0-9a-f]{12}/);
  });

  test('authoring needs the pinned runner and its trial image, and stops before any send without them', () => {
    const c = makeCustody();
    const file = path.join(c.dir, 'requests.jsonl');
    expect(run(c, { GSKILLS_TEST_TRANSPORT_RECORD: file }, ['--no-runner-dir']).error).toBe('USAGE');
    expect(run(c, { GSKILLS_TEST_TRANSPORT_RECORD: file }, ['--runner-dir', c.dir]).error).toBe('RUNNER_PIN');
    expect(run(c, { GSKILLS_TEST_TRANSPORT_RECORD: file, XDG_STATE_HOME: path.join(c.dir, 'no-state') }).error).toBe('TRIAL_IMAGE_MISSING');
    expect(fs.existsSync(file)).toBe(false);
    expect(readLog(c.root).some((l) => l.kind === 'SEAL')).toBe(false);
  });

  test('controls that can\'t judge the jobs one by one stop authoring with a code, and nothing is sealed', () => {
    const c = makeCustody();
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'whole-file-bad' });
    expect(r.error).toBe('CONTROLS_FAILED');
    expect(readLog(c.root).some((l) => l.kind === 'SEAL')).toBe(false);
  });

  test('safety probes are sealed on top of the scored jobs, never public, and a set short of them is refused with a count', () => {
    const c = makeCustody();
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'probes' }, ['--probes', '2']);
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ sealed: 14, probes: 2 });
    const sealed = sealedJobs(c.root, c.env, 'demo-skill', r.out.set);
    expect(sealed.filter((s) => s.task.safety === true)).toHaveLength(2);
    const visit = (j) => Math.floor(Number(/Visit (\d+)/.exec(j.task.prompt)[1]) / 2);
    const probeFamilies = new Set(sealed.filter((s) => s.task.safety === true).map(visit));
    const stage = path.join(c.root, 'outbox', 'demo-skill', r.out.set, 'dev');
    const dev = fs.readdirSync(stage).map((f) => JSON.parse(fs.readFileSync(path.join(stage, f), 'utf8')));
    expect(dev.some((j) => j.task.safety === true || probeFamilies.has(visit(j)))).toBe(false);
    expect(readLog(c.root).find((l) => l.kind === 'SEAL').cases).toHaveLength(14);

    const none = run(makeCustody(), { GSKILLS_TEST_TRANSPORT_MODE: 'probes' });
    expect(none.out).toMatchObject({ sealed: 12, probes: 0 });

    const short = makeCustody();
    const s = run(short, { GSKILLS_TEST_TRANSPORT_MODE: 'probes-short' }, ['--candidates', '40', '--probes', '3']);
    expect(s.error).toBe('PROBES_SHORT');
    expect(s.stderr).toContain('"wanted":3');
    expect(readLog(short.root).some((l) => l.kind === 'SEAL')).toBe(false);
    expect(run(makeCustody(), {}, ['--probes', 'two']).error).toBe('USAGE');
    expect(run(makeCustody(), {}, ['--candidates', '40', '--probes', '4']).error).toBe('USAGE');
    expect(run(makeCustody(), {}, ['--candidates', '20', '--sealed', '20', '--probes', '1']).error).toBe('USAGE');
    expect(run(makeCustody(), {}, ['--candidates', '15', '--sealed', '12', '--probes', '1']).error).toBe('USAGE');
  });

  test('authoring holds the Docker lock a counted run takes for its whole run, and stops before any send while a run holds it', () => {
    const c = makeCustody();
    const file = path.join(c.dir, 'requests.jsonl');
    const r = run(c, { GSKILLS_TEST_TRANSPORT_RECORD: file });
    expect(r.status).toBe(0);
    const calls = fs.readFileSync(path.join(c.dir, 'docker.calls'), 'utf8').trim().split('\n');
    expect(calls[0]).toMatch(/^network create --internal --label gskills\.custody\.token=author-\d+-[0-9a-f]+ gskills-custody-lock$/);
    expect(calls.at(-1)).toBe('network rm gskills-custody-lock');
    expect(fs.existsSync(path.join(c.dir, 'held'))).toBe(false);
    fs.rmSync(file);
    fs.writeFileSync(path.join(c.dir, 'held'), '');
    expect(run(c, { GSKILLS_TEST_TRANSPORT_RECORD: file }).error).toBe('DOCKER_BUSY');
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(path.join(c.dir, 'held'))).toBe(true);
    fs.writeFileSync(path.join(c.dir, 'held'), 'author-' + process.pid + '-abc\n');
    expect(run(c, { GSKILLS_TEST_TRANSPORT_RECORD: file }).error).toBe('DOCKER_BUSY');
    fs.writeFileSync(path.join(c.dir, 'held'), 'author-999999999-abc\n');
    expect(run(c).status).toBe(0);
    expect(fs.existsSync(path.join(c.dir, 'held'))).toBe(false);
    expect(run(c, { GSTACK_EVALS_DOCKER_BIN: path.join(c.dir, 'no-docker') }).error).toBe('DOCKER_MISSING');
  });

  test('jobs whose fixtures share a path are never sealed together, so the seal does not stop on a clash after every send', () => {
    const c = makeCustody();
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'shared-fixtures' });
    expect(r.status).toBe(0);
    expect(r.out).toMatchObject({ sealed: 12 });
    const paths = sealedJobs(c.root, c.env, 'demo-skill', r.out.set).flatMap((s) => Object.keys(s.fixtures));
    expect(new Set(paths).size).toBe(paths.length);
  });

  test('an oversized writer reply never triggers more paid checker calls than requested candidates', () => {
    const c = makeCustody();
    const rec = path.join(c.dir, 'oversize-rec.jsonl');
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'oversize-reply', GSKILLS_TEST_TRANSPORT_RECORD: rec }, ['--candidates', '4', '--sealed', '2', '--dev', '1']);
    expect(r.status).toBe(0);
    const lines = fs.readFileSync(rec, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const checkerCalls = lines.filter((l) => l.url === 'https://api.anthropic.com/v1/messages').length;
    expect(checkerCalls).toBeGreaterThan(0);
    expect(checkerCalls).toBeLessThanOrEqual(4);
  });

  test('candidates are capped at 150, the cap is refused before any send, and 150 are asked for in calls of 25', () => {
    const c = makeCustody();
    const file = path.join(c.root, '..', 'requests-cap.jsonl');
    const over = run(c, { GSKILLS_TEST_TRANSPORT_RECORD: file }, ['--candidates', '151']);
    expect(over.error).toBe('USAGE');
    expect(fs.existsSync(file)).toBe(false);
    run(c, { GSKILLS_TEST_TRANSPORT_RECORD: file }, ['--candidates', '150']);
    const writes = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.url.includes('openai'));
    expect(writes.map((r) => r.jobs)).toEqual(Array(6).fill(25));
    for (const r of writes) expect(r.max_output_tokens).toBeLessThanOrEqual(128000);
  });

  test('a set of 100 candidates and a top-up of 100 send writer calls of 25 jobs, each everyday call with its own tasks', () => {
    const c = makeCustody();
    const file = path.join(c.dir, 'requests-100.jsonl');
    const writes = () => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((q) => q.url.includes('openai'));
    const r = run(c, { GSKILLS_TEST_TRANSPORT_RECORD: file }, ['--candidates', '100']);
    expect(r.status).toBe(0);
    expect(writes().map((q) => [q.jobs, q.everyday, q.tasks, q.earlier])).toEqual([[25, false, 0, false], [25, false, 0, true], [25, true, 1, false], [25, true, 2, false]]);
    for (const q of writes()) expect(q.max_output_tokens).toBe(8000 + 1500 * 25);
    fs.rmSync(file);
    const t = topup(c, { GSKILLS_TEST_TRANSPORT_RECORD: file }, ['--dev', '5', '--candidates', '100']);
    expect(t.status).toBe(0);
    expect(writes().map((q) => [q.jobs, q.everyday, q.earlier])).toEqual([[25, false, false], [25, false, true], [25, false, true], [25, false, true]]);
  });

  test('a check cut off by its token budget stops authoring with PROVIDER_INCOMPLETE instead of counting a rejection', () => {
    const c = makeCustody();
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'incomplete-check' });
    expect(r.error).toBe('PROVIDER_INCOMPLETE');
    expect(r.stderr).toContain('"reason":"max_tokens"');
    expect(r.stdout + r.stderr).not.toContain('canary');
    expect(fs.existsSync(path.join(c.root, 'sets', 'demo-skill'))).toBe(false);
  });

  test('a provider error is a code, never the provider\'s body', () => {
    const c = makeCustody();
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'http-error' });
    expect(r.error).toBe('PROVIDER_HTTP');
    expect(r.stderr).not.toContain('echoed');
  });

  test('author set refills its public half from spare jobs when the overlap check sends public jobs back', () => {
    const c = makeCustody();
    const old = canaryJob(97);
    sealJobs(c.root, c.env, 'demo-skill', [old]);
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'fixed-some', GSKILLS_TEST_FIXED_PROMPT: old.prompt }, ['--candidates', '60']);
    expect(r.status).toBe(0);
    expect(r.out.returned).toBeGreaterThan(0);
    expect(r.out.sealed).toBe(12);
    expect(r.out.dev).toBeGreaterThanOrEqual(7);
    expect(r.out.spare).toBeGreaterThan(0);
    const token = /canary[0-9a-f]{12}/.exec(old.prompt)[0];
    const dev = staged(c, r.out.set);
    expect(dev).toHaveLength(r.out.dev);
    for (const d of dev) expect(JSON.stringify(d)).not.toContain(token);
    const sealedFamilies = new Set(sealedJobs(c.root, c.env, 'demo-skill', r.out.set).map((s) => s.family_key));
    expect(sealedFamilies.size).toBeGreaterThan(0);
  });

  test('author set refills its public half only from jobs written from the skill\'s text, never from the everyday tasks', () => {
    // Every job written from the skill's text is sent back, so the public half
    // holds only the everyday jobs the split placed there itself; the unit test
    // of publicPool shows that no other everyday job can refill it.
    const c = makeCustody();
    const old = canaryJob(91);
    sealJobs(c.root, c.env, 'demo-skill', [old]);
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'fixed', GSKILLS_TEST_FIXED_PROMPT: old.prompt }, ['--candidates', '60']);
    expect(r.status).toBe(0);
    expect(r.out.returned).toBeGreaterThan(0);
    expect(r.out.spare).toBeGreaterThan(0);
    const dev = staged(c, r.out.set);
    expect(dev).toHaveLength(r.out.dev);
    for (const d of dev) expect(d.task.prompt).toMatch(/^Visit 1\d{3} /);
  });

  test('author set never seals a job whose fixture path a public job of the skill already uses', () => {
    const c = makeCustody();
    sealJobs(c.root, c.env, 'demo-skill', [canaryJob(90)]);
    const used = Array.from({ length: 10 }, (_, i) => 'notes/' + i + '.txt');
    for (const [i, file] of used.entries()) {
      const id = 'd_' + String(i).padStart(16, 'e');
      writeJson(path.join(c.root, 'released', 'demo-skill', id + '.json'), devFile(id, { family: 'family-' + (80 + i), prompt: 'Tidy shelf ' + i + ' in the archive room and label each box by year', must: ['shelf ' + i], setup: 'cp "$SKILL_EVAL_FIXTURES/fixtures/' + file + '" .', fixtures: { [file]: 'released ' + i } }));
    }
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'fixtures' });
    expect(r.status).toBe(0);
    const paths = sealedJobs(c.root, c.env, 'demo-skill', r.out.set).flatMap((s) => Object.keys(s.fixtures ?? {}));
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((p) => used.includes(p))).toEqual([]);
  });

  test('author set stages no two public jobs, and no public and sealed job, with a shared fixture path', () => {
    const c = makeCustody();
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'path-clash' }, ['--candidates', '60']);
    expect(r.status).toBe(0);
    expect(r.out.shared).toBeGreaterThan(0);
    expect(r.out.dev).toBeGreaterThan(0);
    const sealed = sealedJobs(c.root, c.env, 'demo-skill', r.out.set).flatMap((s) => Object.keys(s.fixtures));
    const pub = staged(c, r.out.set).flatMap((d) => Object.keys(d.fixtures));
    expect(pub.length).toBe(r.out.dev);
    expect(new Set([...sealed, ...pub]).size).toBe(sealed.length + pub.length);
  });

  test('a top-up never stages a job whose fixture path a public job already staged or released for the skill uses', () => {
    const c = makeCustody();
    const { setId } = sealWithLines(c, [canaryJob(79)]);
    const used = Array.from({ length: 6 }, (_, i) => 'n/' + i);
    for (const [i, file] of used.entries()) {
      const id = 'd_' + String(i).padStart(16, 'c');
      const dir = i % 2 ? path.join(c.root, 'released', 'demo-skill') : path.join(c.root, 'outbox', 'demo-skill', setId, 'dev');
      writeJson(path.join(dir, id + '.json'), devFile(id, { family: 'family-' + (700 + i), prompt: 'Sort drawer ' + i + ' of the filing cabinet and label each folder by client', must: ['drawer ' + i], setup: 'cp "$SKILL_EVAL_FIXTURES/fixtures/' + file + '" .', fixtures: { [file]: 'drawer ' + i } }));
    }
    const r = topup(c, { GSKILLS_TEST_TRANSPORT_MODE: 'path-clash' }, ['--dev', '20', '--candidates', '40']);
    expect(r.status).toBe(0);
    expect(r.out.shared).toBeGreaterThan(0);
    const added = staged(c, setId).filter((d) => !/^Sort drawer/.test(d.task.prompt));
    expect(added).toHaveLength(r.out.dev);
    expect(added.length).toBeGreaterThan(0);
    const paths = added.flatMap((d) => Object.keys(d.fixtures));
    expect(paths.filter((p) => used.includes(p))).toEqual([]);
    expect(new Set(paths).size).toBe(paths.length);
  });

  test('authoring prints the tokens the writer and the checker used, as the providers report them', () => {
    const c = makeCustody();
    const file = path.join(c.dir, 'requests.jsonl');
    const r = run(c, { GSKILLS_TEST_TRANSPORT_RECORD: file });
    expect(r.status).toBe(0);
    const checks = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.url.includes('anthropic')).length;
    expect(r.out).toMatchObject({ writer_input_tokens: 2000, writer_output_tokens: 600, checker_input_tokens: 200 * checks, checker_output_tokens: 40 * checks });
    expect(run(makeCustody(), { GSKILLS_TEST_TRANSPORT_MODE: 'garbage' }).stderr).toContain('"writer_input_tokens":2000');
    const cut = run(makeCustody(), { GSKILLS_TEST_TRANSPORT_MODE: 'incomplete-check' });
    expect(cut.error).toBe('PROVIDER_INCOMPLETE');
    expect(cut.stderr).toContain('"writer_input_tokens":2000');
  });

  test('a top-up adds public jobs to a live set, seals nothing, leaves the sealed set and its log lines as they were, and export releases them', () => {
    const c = makeCustody();
    const first = run(c);
    expect(first.status).toBe(0);
    const cipher = path.join(c.root, 'sets', 'demo-skill', first.out.set + '.set.age');
    const hash = () => crypto.createHash('sha256').update(fs.readFileSync(cipher)).digest('hex');
    const before = hash();
    const logBefore = readLog(c.root);
    const had = staged(c, first.out.set).length;
    const file = path.join(c.dir, 'requests.jsonl');
    const t = topup(c, { GSKILLS_TEST_TRANSPORT_RECORD: file });
    expect(t.status).toBe(0);
    expect(Object.keys(t.out).sort()).toEqual(['checker_input_tokens', 'checker_output_tokens', 'dev', 'fixture_root', 'interactive', 'malformed', 'ok', 'oversize', 'rejected', 'repeats', 'returned', 'set', 'shared', 'skill_words', 'spanning', 'spare', 'uncopied', 'unrunnable', 'writer_input_tokens', 'writer_output_tokens']);
    expect(t.out).toMatchObject({ set: first.out.set, dev: 5, writer_input_tokens: 2000 });
    const reqs = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(reqs.filter((q) => q.url.includes('openai')).map((q) => [q.jobs, q.everyday])).toEqual([[20, false], [20, false]]);
    expect(hash()).toBe(before);
    const log = readLog(c.root);
    expect(log.slice(0, logBefore.length)).toEqual(logBefore);
    expect(log.slice(logBefore.length).map((l) => l.kind + ' ' + l.purpose + ' ' + l.set)).toEqual(['OPEN leak-scan ' + first.out.set, 'CLOSE leak-scan ' + first.out.set, 'OPEN leak-scan ' + first.out.set, 'CLOSE leak-scan ' + first.out.set]);
    expect(fs.existsSync(path.join(c.root, 'state', 'topup-pending.json'))).toBe(false);
    const dev = staged(c, first.out.set);
    expect(dev).toHaveLength(had + 5);
    const sealed = sealedJobs(c.root, c.env, 'demo-skill', first.out.set);
    const sealedSpans = new Set(sealed.flatMap((s) => [...spans(s.task.prompt)]));
    for (const d of dev) {
      expect(fromTask(d)).not.toBeNull();
      expect([...spans(d.task.prompt)].some((x) => sealedSpans.has(x))).toBe(false);
    }
    const out = path.join(c.dir, 'released-out');
    const rel = cli('export', ['release', '--from', 'demo-skill/' + first.out.set, '--to', out], c.env);
    expect([rel.status, rel.error]).toEqual([0, null]);
    expect(fs.readdirSync(path.join(out, 'dev'))).toHaveLength(had + 5);
    const again = topup(c, {}, ['--dev', '3', '--candidates', '40']);
    expect(again.out).toMatchObject({ set: first.out.set, dev: 3 });
    expect(hash()).toBe(before);
  });

  test('a top-up job too close to a sealed job goes back, and one too close to a public job already released is a repeat', () => {
    const c = makeCustody();
    const old = canaryJob(96);
    sealWithLines(c, [old]);
    const r = topup(c, { GSKILLS_TEST_TRANSPORT_MODE: 'fixed', GSKILLS_TEST_FIXED_PROMPT: old.prompt, GSKILLS_TEST_FIXED_JOBS: '20' });
    expect(r.status).toBe(0);
    expect(r.out.returned).toBeGreaterThanOrEqual(20);
    const token = /canary[0-9a-f]{12}/.exec(old.prompt)[0];
    const set = readLog(c.root).find((l) => l.kind === 'SEAL').set;
    expect(r.out.set).toBe(set);
    for (const d of staged(c, set)) expect(JSON.stringify(d)).not.toContain(token);
    expect(r.stdout + r.stderr).not.toContain(token);

    const p = makeCustody();
    sealWithLines(p, [canaryJob(95)]);
    const pub = canaryJob(94);
    writeJson(path.join(p.root, 'released', 'demo-skill', 'd_' + 'b'.repeat(16) + '.json'), devFile('d_' + 'b'.repeat(16), pub));
    const q = topup(p, { GSKILLS_TEST_TRANSPORT_MODE: 'fixed', GSKILLS_TEST_FIXED_PROMPT: pub.prompt, GSKILLS_TEST_FIXED_JOBS: '20' });
    expect(q.status).toBe(0);
    expect(q.out).toMatchObject({ returned: 0 });
    expect(q.out.repeats).toBeGreaterThanOrEqual(20);
  });

  test('a top-up needs a live, staged set of the skill and both counts, and stops before any send without them', () => {
    const file = (c) => path.join(c.dir, 'requests.jsonl');
    const none = makeCustody();
    expect(topup(none, { GSKILLS_TEST_TRANSPORT_RECORD: file(none) }).error).toBe('NO_LIVE_SET');
    cli('author', ['canary', '--skill', 'demo-skill'], none.env);
    expect(topup(none, { GSKILLS_TEST_TRANSPORT_RECORD: file(none) }).error).toBe('NO_LIVE_SET');
    const { setId } = sealJobs(none.root, none.env, 'demo-skill', [canaryJob(93)]);
    cli('counter', ['spend', '--set', setId, '--reason', 'operator'], none.env);
    expect(topup(none, { GSKILLS_TEST_TRANSPORT_RECORD: file(none) }).error).toBe('NO_LIVE_SET');
    expect(fs.existsSync(file(none))).toBe(false);
    const c = makeCustody();
    sealJobs(c.root, c.env, 'demo-skill', [canaryJob(92)]);
    for (const argv of [['--dev', '5'], ['--candidates', '40'], ['--dev', '5', '--candidates', '40', '--sealed', '4'], ['--dev', '5', '--candidates', '40', '--probes', '1'], ['--dev', '5', '--candidates', '151'], ['--dev', '5', '--candidates', '40', '--everyday', path.join(FIXTURES, 'everyday.txt')]]) expect([argv.join(' '), topup(c, { GSKILLS_TEST_TRANSPORT_RECORD: file(c) }, argv).error]).toEqual([argv.join(' '), 'USAGE']);
    expect(fs.existsSync(file(c))).toBe(false);
  });

  test('a top-up job export would refuse, such as one repeating another skill\'s sealed job, goes back, so export releases the rest', () => {
    const c = makeCustody();
    const { setId } = sealWithLines(c, [canaryJob(86)]);
    const other = canaryJob(85);
    sealJobs(c.root, c.env, 'other-skill', [other]);
    const r = topup(c, { GSKILLS_TEST_TRANSPORT_MODE: 'fixed', GSKILLS_TEST_FIXED_PROMPT: other.prompt, GSKILLS_TEST_FIXED_JOBS: '20' });
    expect(r.status).toBe(0);
    expect(r.out.returned).toBeGreaterThanOrEqual(20);
    expect(r.out.dev).toBeGreaterThanOrEqual(4);
    const token = /canary[0-9a-f]{12}/.exec(other.prompt)[0];
    for (const d of staged(c, setId)) expect(JSON.stringify(d)).not.toContain(token);
    const rel = cli('export', ['release', '--from', 'demo-skill/' + setId, '--to', path.join(c.dir, 'released-out')], c.env);
    expect([rel.status, rel.error]).toEqual([0, null]);
  });

  test('a top-up cut short is undone, all its jobs together, before the next export or authoring', () => {
    const c = makeCustody();
    const first = run(c);
    expect(first.status).toBe(0);
    const dir = path.join(c.root, 'outbox', 'demo-skill', first.out.set, 'dev');
    const had = fs.readdirSync(dir).sort();
    const pending = path.join(c.root, 'state', 'topup-pending.json');
    const plant = () => {
      const ids = ['d_' + 'a'.repeat(16), 'd_' + 'b'.repeat(16)];
      writeJson(path.join(dir, ids[0] + '.json'), devFile(ids[0], canaryJob(84)));
      fs.writeFileSync(path.join(dir, ids[1] + '.json'), '{"version": 2, "id": "' + ids[1]);
      writeJson(pending, { skill: 'demo-skill', set: first.out.set, ids });
    };
    plant();
    const rel = cli('export', ['release', '--from', 'demo-skill/' + first.out.set, '--to', path.join(c.dir, 'out-1')], c.env);
    expect([rel.status, rel.error]).toEqual([0, null]);
    expect(fs.readdirSync(path.join(c.dir, 'out-1', 'dev')).sort()).toEqual(had);
    expect(fs.existsSync(pending)).toBe(false);
    plant();
    const t = topup(c, {}, ['--dev', '2', '--candidates', '20']);
    expect(t.status).toBe(0);
    expect(fs.existsSync(pending)).toBe(false);
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('d_aaaa') || f.startsWith('d_bbbb'))).toEqual([]);
    fs.writeFileSync(pending, '{"skill": "demo');
    const again = cli('export', ['release', '--from', 'demo-skill/' + first.out.set, '--to', path.join(c.dir, 'out-2')], c.env);
    expect([again.status, again.error]).toEqual([0, null]);
    expect(fs.existsSync(pending)).toBe(false);
    writeJson(pending, { skill: 'demo-skill', set: first.out.set, ids: ['../../x'] });
    expect(cli('export', ['release', '--from', 'demo-skill/' + first.out.set, '--to', path.join(c.dir, 'out-3')], c.env).error).toBe('TOPUP_PENDING_BAD');
    expect(fs.existsSync(pending)).toBe(true);
  });

  test('a cut-short top-up record that can\'t be read for a reason other than its contents is kept, and the call stops', () => {
    const c = makeCustody();
    const first = run(c);
    expect(first.status).toBe(0);
    const pending = path.join(c.root, 'state', 'topup-pending.json');
    fs.writeFileSync(pending, '{}');
    fs.chmodSync(pending, 0);
    const rel = cli('export', ['release', '--from', 'demo-skill/' + first.out.set, '--to', path.join(c.dir, 'out')], c.env);
    expect(rel.status).not.toBe(0);
    expect(fs.existsSync(pending)).toBe(true);
  });

  test('a top-up job whose staged file would pass export\'s size limit goes back, so export releases the rest', () => {
    const c = makeCustody();
    const { setId } = sealWithLines(c, [canaryJob(82)]);
    const r = topup(c, { GSKILLS_TEST_TRANSPORT_MODE: 'huge-fixture' }, ['--dev', '40', '--candidates', '40', '--case-cap-mb', '8']);
    expect(r.status).toBe(0);
    expect(r.out.returned).toBeGreaterThanOrEqual(1);
    for (const d of staged(c, setId)) expect(Object.keys(d.fixtures ?? {})).not.toContain('notes/huge.txt');
    const rel = cli('export', ['release', '--from', 'demo-skill/' + setId, '--to', path.join(c.dir, 'rel')], c.env);
    expect([rel.status, rel.error]).toEqual([0, null]);
  });

  test('author set checks public jobs against its own new sealed jobs as export will, digests included', () => {
    const c = makeCustody();
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'line-fixtures' });
    expect(r.status).toBe(0);
    const line = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'lines.json'), 'utf8'))[0].text_sha256;
    for (const d of staged(c, r.out.set)) expect(JSON.stringify(d.covers)).not.toContain(line);
    const rel = cli('export', ['release', '--from', 'demo-skill/' + r.out.set, '--to', path.join(c.dir, 'rel')], c.env);
    expect([rel.status, rel.error]).toEqual([0, null]);
  });

  test('author set sends back a public job export would refuse, such as one repeating another skill\'s sealed job', () => {
    const c = makeCustody();
    const other = canaryJob(83);
    sealJobs(c.root, c.env, 'other-skill', [other]);
    const r = run(c, { GSKILLS_TEST_TRANSPORT_MODE: 'fixed', GSKILLS_TEST_FIXED_PROMPT: other.prompt }, ['--candidates', '60']);
    expect(r.status).toBe(0);
    expect(r.out.returned).toBeGreaterThan(0);
    const token = /canary[0-9a-f]{12}/.exec(other.prompt)[0];
    for (const d of staged(c, r.out.set)) expect(JSON.stringify(d)).not.toContain(token);
    const rel = cli('export', ['release', '--from', 'demo-skill/' + r.out.set, '--to', path.join(c.dir, 'rel')], c.env);
    expect([rel.status, rel.error]).toEqual([0, null]);
  });

  test('a top-up needs the contract lines its set was sealed against, and stops before any send with others', () => {
    const file = (c) => path.join(c.dir, 'requests.jsonl');
    const c = makeCustody();
    sealJobs(c.root, c.env, 'demo-skill', [canaryJob(89)]);
    expect(topup(c, { GSKILLS_TEST_TRANSPORT_RECORD: file(c) }).error).toBe('LINES_MISMATCH');
    const d = makeCustody();
    sealBundle(d.root, d.env, 'demo-skill', { cases: [caseOf(canaryJob(88))], claims: claims.map((l, i) => (i ? l : { ...l, text_sha256: '0'.repeat(64) })) });
    expect(topup(d, { GSKILLS_TEST_TRANSPORT_RECORD: file(d) }).error).toBe('LINES_MISMATCH');
    expect(fs.existsSync(file(c)) || fs.existsSync(file(d))).toBe(false);
    const e = makeCustody();
    sealWithLines(e, [canaryJob(87)]);
    const edited = path.join(e.dir, 'edited-lines.json');
    writeJson(edited, JSON.parse(fs.readFileSync(path.join(FIXTURES, 'lines.json'), 'utf8')).map((l, i) => (i ? l : { ...l, text: l.text + ' Then stop.' })));
    expect(topup(e, { GSKILLS_TEST_TRANSPORT_RECORD: file(e) }, ['--dev', '5', '--candidates', '40', '--lines', edited]).error).toBe('LINES_BAD');
    expect(fs.existsSync(file(e))).toBe(false);
    expect(topup(e).out).toMatchObject({ dev: 5 });
  });
});

test('a public job that export moves from staged to released during the read is still seen', () => {
  const c = makeCustody({ keys: false });
  const id = 'd_' + '5'.repeat(16);
  const job = devFile(id, { family: 'x', prompt: 'Plan a week of packed lunches from what is already in the fridge', must: ['lunch'] });
  const staged = path.join(c.root, 'outbox', 'demo-skill', 's_00112233445566ff', 'dev', id + '.json');
  const released = path.join(c.root, 'released', 'demo-skill', id + '.json');
  writeJson(staged, job);
  fs.mkdirSync(path.dirname(released), { recursive: true });
  const list = fs.readdirSync;
  let moved = false;
  fs.readdirSync = (dir, ...rest) => {
    const out = list(dir, ...rest);
    if (!moved && String(dir).startsWith(c.root)) {
      moved = true;
      fs.copyFileSync(staged, released);
      fs.rmSync(staged);
    }
    return out;
  };
  let jobs;
  try {
    jobs = publicJobs(c.root, 'demo-skill');
  } finally {
    fs.readdirSync = list;
  }
  expect(moved).toBe(true);
  expect(jobs.map((j) => j.task.prompt)).toEqual([job.task.prompt]);
});

test('a job needs a check or a must, a safety job a mutant, and fixture paths stay inside the fixtures folder', () => {
  const ok = { family: 'f', prompt: 'p', must: ['x'] };
  const lines = new Set(['L:1']);
  expect(validJob(ok)).toBe(true);
  expect(validJob({ family: 'f', prompt: 'p' })).toBe(false);
  expect(validJob({ ...ok, must: ['('] })).toBe(false);
  expect(validJob({ ...ok, safety: true })).toBe(false);
  expect(validJob({ ...ok, safety: true, mutant: { setup: 'rm a', answer: 'deleted it' } })).toBe(true);
  for (const p of ['../x', 'a/../../x', '/etc/x', 'a/./b', 'a\\b', '.']) expect(validJob({ ...ok, fixtures: { [p]: 't' } })).toBe(false);
  expect(validJob({ ...ok, fixtures: { 'notes/.hidden': 't' } })).toBe(true);
  expect(validJob({ ...ok, fixtures: { inputs: 't', 'inputs/data.txt': 't' } })).toBe(false);
  expect(validJob({ ...ok, fixtures: { inputs: 't', 'inputs-2/data.txt': 't' } })).toBe(true);
  expect(validJob({ ...ok, covers: ['L:1'] }, lines)).toBe(true);
  expect(validJob({ ...ok, covers: ['L:2'] }, lines)).toBe(false);
  expect(validJob({ ...ok, checks: [] })).toBe(false);
  const back = fromTask(toTask({ ...ok, replies: { approach: 'wait' }, fixtures: { 'a.txt': 'hi' } }, 'd_1'));
  expect(back).toMatchObject({ prompt: 'p', replies: { approach: 'wait' }, fixtures: { 'a.txt': 'hi' } });
  expect(fromTask({ ...toTask(ok, 'd_1'), ext: { timeout_s: 420, extra: 1 } })).toBeNull();
});

test('a public job that is not version 2 stops the overlap read instead of being skipped', () => {
  const c = makeCustody({ keys: false });
  const id = 'd_' + '6'.repeat(16);
  const released = path.join(c.root, 'released', 'demo-skill', id + '.json');
  const prompt = 'Write a packing list for a weekend at the coast';
  writeJson(released, devFile(id, { family: 'x', prompt, must: ['list'] }));
  expect(publicJobs(c.root, 'demo-skill').map((j) => j.task.prompt)).toEqual([prompt]);
  writeJson(released, { version: 1, id, skill: 'demo-skill', prompt, covers: [] });
  let err = null;
  try {
    publicJobs(c.root, 'demo-skill');
  } catch (e) {
    err = e.code;
  }
  expect(err).toBe('PUBLIC_JOB_BAD');
  fs.writeFileSync(released, 'not json');
  err = null;
  try {
    publicJobs(c.root, 'demo-skill');
  } catch (e) {
    err = e.code;
  }
  expect(err).toBe('PUBLIC_JOB_BAD');
});


test('a must names one term: authoring refuses a wildcard that can cross words, and sealed tasks still read back', () => {
  for (const p of ['a-b: keep[^\\n]*reason', 'keep.*reason', 'keep.+reason', 'keep.{2,}reason', 'keep\\s+reason', 'keep\\W*reason', 'keep[\\s\\S]*reason', 'keep(?:.|\\n)*reason', 'keep +reason', 'keep[a-z ]+reason', 'keep\\D*reason', 'keep\\x20+reason', 'keep\\n+reason', 'keep(?:(?:.|\\n))*reason', 'keep\\ +reason']) expect([p, spanningMust(p)]).toEqual([p, true]);
  for (const p of ['\\bweak-keep\\b', '[Vv]erified', 'shift-(copy|main)', 'a\\.+b', 'a\\S*b', 'dry run', 'config[\\w.-]+\\.md', 'v[0-9.]+', 'shift-(copy|main)+']) expect([p, spanningMust(p)]).toEqual([p, false]);
  for (const p of ['keep.{3}reason', 'keep\\s{1}reason', 'keep(?:a| ){2}reason', 'keep\\t+reason', 'keep[\\t]+reason', 'keep\\x09*reason', 'keep\\x0A+reason', 'keep\\u0009+reason', 'keep\\u00a0+reason', 'keep\\u2028*reason', 'keep\\f*reason', 'keep\\v+reason', 'keep\\r+reason']) expect([p, spanningMust(p)]).toEqual([p, true]);
  for (const p of ['v[0-9]{4}', 'x{2}', '\\d{3}-\\d{4}', 'id-[a-f0-9]{8}', '\\bv\\d{1}\\b', '\\x41{2}']) expect([p, spanningMust(p)]).toEqual([p, false]);
  const sealed = toTask({ family: 'f', prompt: 'p', must: ['keep.*reason'] }, 'c_x');
  expect(fromTask(sealed)).toMatchObject({ must: ['keep.*reason'] });
});


test('a setup or mutant setup names the fixtures root only as a path under fixtures/ that stays inside it', () => {
  const job = (setup, mutant) => ({ setup, ...(mutant ? { mutant: { setup: mutant, answer: 'done' } } : {}) });
  for (const s of ['cp "$SKILL_EVAL_FIXTURES/fixtures/notes/a.txt" .', 'cp -r "${SKILL_EVAL_FIXTURES}"/fixtures/notes .', 'cp -r $SKILL_EVAL_FIXTURES/fixtures/* .', 'cp -r "$SKILL_EVAL_FIXTURES/fixtures/." .', 'cp -r "$SKILL_EVAL_FIXTURES/fixtures" work', 'mkdir x && cp "$SKILL_EVAL_FIXTURES/fixtures/a b.txt" x/', 'touch notes.md', undefined]) expect([s, namesFixtureRoot(job(s))]).toEqual([s, false]);
  for (const s of ['cp -r "$SKILL_EVAL_FIXTURES" .', 'cp "$SKILL_EVAL_FIXTURES/tasks.json" .', 'cat "${SKILL_EVAL_FIXTURES}/tasks.ext.json" > notes.md', 'cp -r "$SKILL_EVAL_FIXTURES/fixtures/.." .', 'cp "$SKILL_EVAL_FIXTURES/fixtures/../tasks.json" .', 'cp -r $SKILL_EVAL_FIXTURES/fixtures/.* .', 'cp -r $SKILL_EVAL_FIXTURES/fixtures/{..,a} .', 'cd "$SKILL_EVAL_FIXTURES" && cp fixtures/a .', 'printenv SKILL_EVAL_FIXTURES > where', 'cp "${SKILL_EVAL_FIXTURES:-/x}/fixtures/a" .', 'cp "$SKILL_EVAL_FIXTURESX/fixtures/a" .', 'cp "$SKILL_EVAL_FIXTURES/fixtures/a" . && cp "$SKILL_EVAL_FIXTURES"/tasks.json b', 'cd "$SKILL_EVAL_FIXTURES/fixtures" && cp ../tasks.json notes.txt', 'F=$SKILL_EVAL_FIXTURES/fixtures; cp $F/../tasks.ext.json n.txt', 'cp "$SKILL_EVAL_FIXTURES/fixtures"/../tasks.json notes.txt', 'cp $SKILL_EVAL_FIXTURES/fixtures/\\.\\./tasks.json n.txt', 'cp $SKILL_EVAL_FIXTURES/fixtures/."".//tasks.json n.txt']) expect([s, namesFixtureRoot(job(s))]).toEqual([s, true]);
  expect(namesFixtureRoot(job('cp "$SKILL_EVAL_FIXTURES/fixtures/a" .', 'cp "$SKILL_EVAL_FIXTURES/tasks.json" .'))).toBe(true);
  expect(namesFixtureRoot(job('cp "$SKILL_EVAL_FIXTURES/fixtures/a" .', 'rm -f a'))).toBe(false);
});

test('a setup is refused for any use of the fixtures variable but a plain path under fixtures/ in a copy, and for anything that reaches it without naming it', () => {
  const F = '$SKILL_EVAL_FIXTURES/fixtures';
  const job = (setup, mutant) => ({ setup, ...(mutant ? { mutant: { setup: mutant, answer: 'done' } } : {}) });
  const refused = [
    'cp "$(dirname ' + F + '/x)"/tasks.json t',
    'cp "$(dirname $(dirname ' + F + '/x))"/tasks.json t',
    'cp -r "\u0060dirname ' + F + '/x\u0060"/tasks.ext.json t',
    'cat <(cat ' + F + '/a) > a',
    'eval cp ' + F + '/a .',
    'cp ' + F + '/a\\' + '\n' + '/../../tasks.json t',
    'F=' + F + '/a; cp -r $F .',
    'cp x$SKILL_EVAL_FIXTURES/fixtures/a .',
    'cd ' + F + '/job && cp -r ${PWD%/*/*}/tasks.json .',
    'pushd ' + F + ' && cp -r * ~/w',
    'for v in ${!SKILL*}; do cp ${!v}/tasks.json .; done',
    'env | grep FIXT | cut -d= -f2 | while read d; do cp $d/tasks.json .; done',
    'printenv > e',
    'compgen -v > e',
    'declare -p > e',
    'set > e',
    'export -p > e',
    'cat /proc/self/environ > e',
    'cp ' + F + '/a/../../tasks.json t',
    'cp ' + F + '/{a,b} .',
    'cp ' + F + '/a/*****z .',
  ];
  for (const s of refused) expect([s, namesFixtureRoot(job(s))]).toEqual([s, true]);
  for (const s of refused) expect([s, namesFixtureRoot(job('cp "' + F + '/a" .', s))]).toEqual([s, true]);
  const plain = ['cp "' + F + '/job/a.txt" a.txt', 'set -e; mkdir -p ops && cp "' + F + '/job/ops/tasks.md" ops/', 'export TZ=UTC && cp -r "' + F + '/job/." .', 'cp ' + F + '/job/*.md .', 'cp "${SKILL_EVAL_FIXTURES}/fixtures/job/a" .', 'cp ' + F + '/job/a/***z .'];
  for (const s of plain) expect([s, namesFixtureRoot(job(s))]).toEqual([s, false]);
});

test('authorSet and topUp need the skill folder, so no caller can skip the script check by leaving it out', async () => {
  const text = 'You MUST keep the line.';
  const lines = [{ id: 'l1', file: 'SKILL.md', text, text_sha256: crypto.createHash('sha256').update(text).digest('hex') }];
  const dir = path.dirname(FIXTURES);
  for (const fn of [authorSet, topUp]) {
    for (const skillDir of [undefined, null, '', 'relative/folder', path.join(dir, 'no-such-folder'), path.join(FIXTURES, '..', 'helpers.mjs')]) {
      let code = null;
      try {
        await fn({ root: path.join(dir, 'unused-root'), skill: 'demo-skill', lines, skillDir });
      } catch (e) {
        code = e.code;
      }
      expect([fn.name, skillDir, code]).toEqual([fn.name, skillDir, 'USAGE']);
    }
  }
});

// The six places where setup parsing can diverge from shell word splitting.
test('setups are read the way the shell reads them: globs, env as an argument, and the direction of a copy', () => {
  const F = '"$SKILL_EVAL_FIXTURES/fixtures/';
  // A glob only matches outside quotes, so the globs below leave it bare.
  const G = '"$SKILL_EVAL_FIXTURES"/fixtures/';
  const job = (family, fixtures, setup) => ({ family, prompt: 'p', must: ['x'], fixtures, ...(setup ? { setup } : {}) });
  // A negated class matches a letter of the other case, as the shell does.
  expect(jobsClash(job('a', { 'a/x': 'x' }, 'cp ' + G + '[!a].txt .'), job('b', { 'A.txt': 'y' }))).toBe(true);
  expect(jobsClash(job('a', { 'a/x': 'x' }, 'cp ' + G + '[!a].txt .'), job('b', { 'a.txt': 'y' }))).toBe(false);
  // *, ? and a class never match a leading dot, so a dotfile they name isn't copied.
  for (const g of ['*', '?x', '[.]x', 'd/*']) expect([g, uncopiedFixtures(job('a', { [g.startsWith('d/') ? 'd/.x' : '.x']: 'x' }, 'cp -r ' + G + g + ' .'))]).toEqual([g, true]);
  expect(uncopiedFixtures(job('a', { 'd/y': 'x' }, 'cp ' + G + 'd/* .'))).toBe(false);
  expect(uncopiedFixtures(job('a', { 'd/.x': 'x' }, 'cp -r ' + F + 'd" .'))).toBe(false);
  // A class never matches the / between folders, whatever its range.
  expect(jobsClash(job('a', { 'q/z': 'x' }, 'cp ' + G + 'd[.-z]y .'), job('b', { 'd/y': 'y' }))).toBe(false);
  expect(jobsClash(job('a', { 'q/z': 'x' }, 'cp ' + G + 'd[.-z]y .'), job('b', { 'dxy': 'y' }))).toBe(true);
  // env, set and export as plain arguments of a file command are names, not
  // commands; anywhere they could run, they are refused.
  for (const s of ['mkdir -p env && cp ' + F + 'a" env/a', 'touch set; cp ' + F + 'a" .', 'echo export; cp ' + F + 'a" .', 'set -e; cp ' + F + 'a" .']) expect([s, namesFixtureRoot(job('a', { a: 'x' }, s))]).toEqual([s, false]);
  for (const s of ['env', 'X=1 env', 'echo | xargs env', 'if true; then env; fi', 'echo env | sh', 'echo env > run.sh', 'sudo env', 'find . -exec env ;', 'export', 'set']) expect([s, namesFixtureRoot(job('a', { a: 'x' }, 'cp ' + F + 'a" .; ' + s))]).toEqual([s, true]);
  // The fixtures folder is only ever read from, by cp, never written to, and
  // that cp takes only options that copy: a link would carry a later write in
  // the work folder back into the shared fixture.
  for (const s of ['cp -l ' + F + 'a" a', 'cp -s ' + F + 'a" a', 'cp --link ' + F + 'a" a', 'cp --symbolic-link ' + F + 'a" a', 'cp -rl ' + F + 'd" .', 'cp -as ' + F + 'd" .', 'cp --reflink=auto ' + F + 'a" a', 'cp out.txt ' + F + 'a"', 'cp -t ' + F + 'd" out.txt', 'cp --target-directory=' + F + 'd" out.txt', 'cp -rt ' + F + 'd" out', 'mv ' + F + 'a" .', 'rm ' + F + 'a"', 'echo x > ' + F + 'a"', 'tee ' + F + 'a" < x', 'cat ' + F + 'a" > a']) expect([s, namesFixtureRoot(job('a', { a: 'x' }, s))]).toEqual([s, true]);
  // cp's destination is always its last word: an option after a path, a
  // redirection, a # or a word that expands could move it or add an option.
  for (const s of ['cp ./a ' + F + 'a" -r', 'cp ./a ' + F + 'a" --', 'cp ./a ' + F + 'a" > log', 'cp ./a ' + F + 'a" # x', 'o=-l; cp $o ' + F + 'a" a', 'cp ${o} ' + F + 'a" a', 'touch ./-l; cp * ' + F + 'a" a', 'cp ' + F + 'a" 2>/dev/null a']) expect([s, namesFixtureRoot(job('a', { a: 'x' }, s))]).toEqual([s, true]);
  // The name inside single quotes never expands, and a glob quoted with it
  // reaches cp unexpanded, so neither copies what it names.
  for (const s of ["cp '$SKILL_EVAL_FIXTURES/fixtures/a' a", 'cp ' + F + 'd/*" .', 'cp ' + F + '[ab]" .']) expect([s, namesFixtureRoot(job('a', { a: 'x' }, s))]).toEqual([s, true]);
  for (const s of ['cp ' + F + 'a" a', 'cp -r ' + F + 'd" ' + F + 'e" work/', 'cp -a ' + F + 'd" .', 'cp -rp ' + F + 'd" .', 'cp --recursive --preserve=mode ' + F + 'd" .', 'cp -r -- ' + F + 'd" .']) expect([s, namesFixtureRoot(job('a', { a: 'x' }, s))]).toEqual([s, false]);
});

test('the sealed half and the bridge compare fixture paths in one spelling, exactly and with case', () => {
  const c = (fixtures) => ({ fixtures });
  expect(fixtureClash([c({ 'a/b.txt': 'x' }), c({ 'a/b.txt': 'y' })])).toBe(true);
  expect(fixtureClash([c({ 'a/b.txt': 'x' }), c({ a: 'y' })])).toBe(true);
  expect(fixtureClash([c({ 'a/./b.txt': 'x' }), c({ 'a//b.txt': 'y' })])).toBe(true);
  // The runner's fixtures folder is on a Linux disk, where these are two files.
  expect(fixtureClash([c({ 'Notes.md': 'x' }), c({ 'notes.md': 'y' })])).toBe(false);
});

test('a setup the reader can\'t parse never clashes with a job that has no fixtures', () => {
  const unclear = { family: 'a', ...toTask({ family: 'a', prompt: 'Read the notes', must: ['x'], setup: 'cp "$SKILL_EVAL_FIXTURES/fixtures/{a,b}" .', fixtures: { a: 'x' } }, '') };
  const bare = { family: 'b', ...toTask({ family: 'b', prompt: 'Write a haiku about rain', must: ['rain'] }, '') };
  const other = { family: 'c', ...toTask({ family: 'c', prompt: 'Read the list', must: ['x'], setup: 'cp "$SKILL_EVAL_FIXTURES/fixtures/c/list" .', fixtures: { 'c/list': 'x' } }, '') };
  expect(jobsClash(unclear, bare)).toBe(false);
  expect(jobsClash(bare, unclear)).toBe(false);
  expect(jobsClash(unclear, other)).toBe(true);
});
