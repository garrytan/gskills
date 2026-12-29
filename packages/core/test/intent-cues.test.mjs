import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { buildSkillIndex, resolveSkills } from '../dist/resolver/index.js';

const skill = (slug, description, triggers = []) =>
  [slug, `---\nname: ${slug}\ndescription: ${description}\n${triggers.length ? `triggers:\n${triggers.map((t) => `  - ${t}`).join('\n')}\n` : ''}---\n# ${slug}\n${description}\n`];
const COMMON = [
  skill('invoice-pdf', 'Render an invoice as a PDF.', ['invoice pdf']),
  skill('festival-guide', 'Build a festival guide with tickets and stages.', ['festival guide']),
  skill('voice-drafts', 'Draft posts that sound like one person.', ['make this sound like']),
  skill('web-snapshot', 'Take an offline copy of a web page.', ['offline copy of a page']),
  skill('meeting-prep', 'Prepare for a meeting with a short brief.', ['prepare for my meeting']),
  skill('release-notes', 'Write release notes from merged changes.', ['release notes']),
  skill('recipe-cards', 'Turn recipes into printable cards.', ['recipe cards']),
  skill('budget-table', 'Make a budget table from expenses.', ['budget table']),
];
const NAMED = [
  skill('daily-task-manager', 'Add, complete, defer and review tasks.', ['add task', 'defer task']),
  skill('knowledge-query', 'Answer questions from the knowledge base.', ['look up']),
  skill('capture', 'Save any thought.', ['capture this']),
  skill('web-research', 'Research a topic on the web with citations.', ['web research']),
];

let root;
const runtime = (name) => ({ hostVersion: '1.0.0', rebuildCommandPrefix: ['gskills'], paths: { stateRoot: path.join(root, `${name}-home`), configFile: path.join(root, `${name}-home`, 'config.json') } });
before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-intent-cues-'));
  for (const [name, skills] of [['with', [...COMMON, ...NAMED]], ['without', COMMON]]) {
    fs.mkdirSync(path.join(root, `${name}-home`), { recursive: true });
    for (const [slug, text] of skills) {
      fs.mkdirSync(path.join(root, name, slug), { recursive: true });
      fs.writeFileSync(path.join(root, name, slug, 'SKILL.md'), text);
    }
    await buildSkillIndex({ catalog: 'c', dirs: [path.join(root, name)] }, { runtime: runtime(name) });
  }
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const ids = async (name, message) => (await resolveSkills({ message, harness: 'openclaw', top_k: 5 }, { runtime: runtime(name), catalogs: ['c'], offline: true, env: {} })).output.suggestions.map((s) => s.id);

const EVERYDAY = [
  ['Remind me at 4 on Thursday to call the plumber.', 'daily-task-manager'],
  ['Mark the passport errand done.', 'daily-task-manager'],
  ['What did we decide about the garden fence?', 'knowledge-query'],
  ['Log that the parcel came today.', 'capture'],
  ['Find studies on how shade changes tomato yields.', 'web-research'],
];
for (const [message, id] of EVERYDAY) {
  test(`everyday words find the skill named for them: ${message}`, async () => {
    assert.equal((await ids('with', message))[0], id);
  });
  test(`a catalog without such a skill stays quiet: ${message}`, async () => {
    assert.deepEqual(await ids('without', message), []);
  });
}

for (const [message, id] of [
  ['Save an offline copy of this page before it changes.', 'web-snapshot'],
  ['Prepare for my meeting tomorrow.', 'meeting-prep'],
]) {
  test(`the message's own words win over a phrasing: ${message}`, async () => {
    assert.equal((await ids('with', message))[0], id);
  });
}

for (const message of ['Log into the staging site.', 'Read this and add it to my notes.']) {
  test(`not a phrasing: ${message}`, async () => {
    const got = await ids('with', message);
    assert.ok(!got.includes('capture') && !got.includes('knowledge-query'), got.join(', '));
  });
}

test('a question about words needs a stronger match than work on the same words', async () => {
  assert.deepEqual(await ids('with', "What does 'festival' mean?"), []);
  assert.deepEqual(await ids('with', 'Which sounds nicer, a festival or a fair?'), []);
  assert.equal((await ids('with', 'Build a guide for our festival.'))[0], 'festival-guide');
});

test('a phrasing check on hostile text stays fast', async () => {
  const t = performance.now();
  for (const message of [`find ${'a '.repeat(290)}`, `my ${"x'".repeat(290)}`, `mark ${'b '.repeat(290)}`, `what is ${'mea '.repeat(140)}`]) await ids('with', message);
  assert.ok(performance.now() - t < 500);
});
