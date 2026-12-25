import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chooseSets } from '../../../lib/install/sets.mjs';
import { buildSkillIndex, resolveSkills } from '../dist/resolver/index.js';
import { runtime } from './runtime.mjs';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const SKILLS = join(ROOT, 'skills');

async function catalog(t, input) {
  const dir = mkdtempSync(join(tmpdir(), 'core-phrase-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = runtime(join(dir, 'state'));
  await buildSkillIndex({ catalog: 'test', harness: 'codex', ...input(dir) }, { runtime: host, offline: true });
  return async (message) => {
    const { output } = await resolveSkills({ message, harness: 'codex' }, { runtime: host, catalogs: ['test'], router: false, offline: true });
    return output.suggestions.filter((s) => s.match_strength !== 'composed').map((s) => s.id);
  };
}

const only = (names) => (dir) => {
  for (const name of names) cpSync(join(SKILLS, name), join(dir, 'skills', name), { recursive: true });
  return { dirs: [join(dir, 'skills')] };
};

function defaultWithoutGbrain() {
  const { sets } = JSON.parse(readFileSync(join(ROOT, 'sets.json'), 'utf8'));
  const { skills } = JSON.parse(readFileSync(join(ROOT, 'brain-modes.json'), 'utf8'));
  return chooseSets(sets, null, { profile: 'standalone' }).names
    .flatMap((set) => sets[set].skills)
    .filter((name) => skills[name].brain_mode !== 'required');
}

const json = (skills) => () => ({ fromJson: JSON.stringify(skills), fromJsonStdin: true });

test('a complete trigger beats partial overlap with a longer sibling name', async (t) => {
  const suggest = await catalog(t, json([
    { id: 'garden-plan', name: 'garden-plan', description: 'Draws beds, paths and planting dates for a plot, with a long list of notes on soil, shade, watering, spacing and what to grow next to what.', triggers: ['plan this garden'] },
    { id: 'garden-plan-review', name: 'garden-plan-review', description: 'Reviews a finished garden plan.', triggers: ['garden plan review', 'review the garden plan', 'what did the garden plan miss'] },
    { id: 'bread', name: 'bread', description: 'Bakes sourdough loaves.', triggers: ['bake bread'] },
    { id: 'kite', name: 'kite', description: 'Builds paper kites.', triggers: ['fold a kite'] },
  ]));
  assert.equal((await suggest('Plan this garden'))[0], 'garden-plan');
  assert.equal((await suggest('Review my finished garden plan'))[0], 'garden-plan-review');
});

test('book mirror requests list the right skill first and never Git cleanup', async (t) => {
  const suggest = await catalog(t, () => ({ dirs: [SKILLS] }));
  for (const [message, first] of [
    ['Mirror this book', 'book-mirror'],
    ['Make a book mirror for one of these books.', 'book-mirror'],
    ['Make a book mirror PDF with beautiful typography.', 'book-mirror'],
    ['Turn this book into a personal chapter-by-chapter mirror.', 'book-mirror'],
    ['Synthesize my finished book mirror.', 'book-mirror-synthesis'],
  ]) {
    const ids = await suggest(message);
    assert.equal(ids[0], first, message);
    assert.ok(!ids.includes('git-history-scrub'), message);
  }
  assert.equal((await suggest('Please scrub a leaked secret from this git repo history.'))[0], 'git-history-scrub');
  assert.deepEqual(await suggest('Make a QR code for https://example.org'), ['qr-code']);
  assert.deepEqual(await suggest('Thanks!'), []);
});

test('without the book skills, one shared word does not bring in Git cleanup', async (t) => {
  const suggest = await catalog(t, only(readdirSync(SKILLS).filter((name) => !name.startsWith('book-mirror'))));
  for (const message of ['Mirror this book', 'Make a book mirror for one of these books.', 'Synthesize my finished book mirror.']) {
    assert.ok(!(await suggest(message)).includes('git-history-scrub'), message);
  }
});

test('a default install without GBrain suggests nothing for a book mirror, and Git cleanup only for its own request', async (t) => {
  const names = defaultWithoutGbrain();
  assert.ok(names.includes('git-history-scrub') && !names.some((name) => name.startsWith('book-mirror')));
  const suggest = await catalog(t, only(names));
  for (const message of [
    'Mirror this book',
    'Make a book mirror for one of these books.',
    'Make a book reflection for one of these books.',
    'Synthesize my finished book mirror.',
    'Can you make a mirror of my book?',
    'Thanks!',
  ]) assert.deepEqual(await suggest(message), [], message);
  assert.ok(!(await suggest('Make a book mirror PDF with beautiful typography.')).includes('git-history-scrub'));
  assert.equal((await suggest('Please scrub a leaked secret from this git repo history.'))[0], 'git-history-scrub');
  assert.deepEqual(await suggest('Make a QR code for https://example.org'), ['qr-code']);
});
