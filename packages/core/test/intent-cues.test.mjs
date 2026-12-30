import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { buildSkillIndex, resolveSkills, scheduledJobRequest } from '../dist/resolver/index.js';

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
const AGENT = [
  skill('outcome-audit', 'Check whether an agent really finished what it says is done.', ['did it really work']),
  skill('task-keeper', 'Keep a big piece of work in one folder.', ['one folder for this work']),
];

let root;
const runtime = (name) => ({ hostVersion: '1.0.0', rebuildCommandPrefix: ['gskills'], paths: { stateRoot: path.join(root, `${name}-home`), configFile: path.join(root, `${name}-home`, 'config.json') } });
before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-intent-cues-'));
  for (const [name, skills] of [['with', [...COMMON, ...NAMED]], ['without', COMMON], ['agent', [...COMMON, ...NAMED, ...AGENT]]]) {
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

for (const message of ['Did my jobs do what they were for?', 'Did my nightly tasks do what they were supposed to do?', 'Are my automations achieving anything?']) {
  test(`about what an agent's jobs left: ${message}`, async () => {
    assert.equal((await ids('agent', message))[0], 'outcome-audit');
    assert.deepEqual(await ids('without', message), []);
  });
}

for (const message of ['Did the kids do what they were supposed to do?', 'Did the plumber do what he was paid for?', 'Did my job applications do anything useful?']) {
  test(`not about an agent's jobs: ${message}`, async () => {
    assert.ok(!(await ids('agent', message)).includes('outcome-audit'));
  });
}

test("a timed job on OpenClaw is matched by its request, not by the text around it", async () => {
  const job = (text) => `[cron:3b359bac-6ed3 my [daily] agent task] ${text}\nCurrent time: Tuesday\nReference UTC: 2026-12-29 12:00 UTC\n\nThis is an unattended scheduled run. Report the outcome of the task.`;
  assert.equal(scheduledJobRequest(job('Build a guide\nfor our festival.')), 'Build a guide\nfor our festival.');
  assert.deepEqual(await ids('agent', job('Build a guide for our festival.')), await ids('agent', 'Build a guide for our festival.'));
  for (const text of ['Current time: now', '[cron: x] hi', 'plain\nCurrent time: now']) assert.equal(scheduledJobRequest(text), text);
});

test('a reminder brings no skill that only has "task" in its name', async () => {
  const got = await ids('agent', 'Remind me on Thursday to call the plumber');
  assert.equal(got[0], 'daily-task-manager');
  assert.ok(!got.includes('task-keeper'));
});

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
