import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { buildSkillIndex, resolveSkills } from '../dist/resolver/index.js';

let root, runtime;
const SKILLS = {
  'lamp-repair': ['Bring a broken lamp back to life', ['my desk lamp died', 'rewire my desk lamp'], ['bulb should I buy', 'lamp shade']],
  'quote-card': ['Make a quote card image from a line of text', ['make a quote card', 'turn this line into a quote card'], ['credit card', 'price quote', 'line and print']],
  'invoice-sorter': ['Sort invoices into folders by month', ['sort my invoices', 'file the invoices by month'], []],
  'bike-repair': ['Fix a bicycle brake or gear', ['fix my bike brakes', 'adjust the bike gears'], ['brake pads for * car']],
};
before(async () => {
  root = mkdtempSync(join(tmpdir(), 'exclusion-parts-'));
  runtime = { hostId: 'gskills', hostVersion: '1.0.0', rebuildCommandPrefix: ['gskills'], allowedRebuildPrefixes: ['gskills'], paths: { stateRoot: join(root, 'state'), configFile: join(root, 'state', 'config.json'), claudeUserSettings: join(root, 'c.json'), claudeManagedSettings: [], claudeUserSkillsDir: join(root, 'u'), codexHooksFile: join(root, 'h.json'), codexConfigFile: join(root, 'x.toml'), codexManagedHooks: [] } };
  mkdirSync(join(root, 'state'));
  for (const [id, [description, triggers, anti]] of Object.entries(SKILLS)) {
    mkdirSync(join(root, 'skills', id), { recursive: true });
    writeFileSync(join(root, 'skills', id, 'SKILL.md'), `---\nname: ${id}\ndescription: ${description}\ntriggers:\n${triggers.map(t => `  - ${JSON.stringify(t)}\n`).join('')}${anti.length ? `anti_triggers:\n${anti.map(t => `  - ${JSON.stringify(t)}\n`).join('')}` : ''}---\n\n# ${id}\n`);
  }
  await buildSkillIndex({ catalog: 'parts', harness: 'codex', dirs: [join(root, 'skills')] }, { runtime });
});
after(() => rmSync(root, { recursive: true, force: true }));
const ids = async message => (await resolveSkills({ message, harness: 'codex' }, { runtime, catalogs: ['parts'], router: false })).output.suggestions.map(s => s.id);

test('an exclusion in one request does not hide a skill another request asks for', async () => {
  for (const said of [
    'Make a quote card from this line. Then check my credit card statement.',
    'Check my credit card statement. Make a quote card from this line.',
    'Make a quote card from this line and cancel my credit card',
  ]) assert.ok((await ids(said)).includes('quote-card'), said);
});

test('an exclusion still hides the skill when nothing else asks for it', async () => {
  for (const said of [
    'Make a credit card quote card',
    'Make a card for my credit card',
    'My credit card expired. The quote card was nice.',
    'Check my credit card. Sort my invoices.',
    'Check my credit card. Yesterday I made a quote card.',
    'Check my credit card, so later I can make a quote card.',
    'Check my credit card, so someone can make a quote card.',
    'Check my credit card. Last Friday I made a quote card.',
    'Can I make a quote card if I have a credit card?',
    'Check my credit card in case I need to make a quote card.',
    'Which brake pads for my car should I fix my bike brakes with?',
  ]) assert.ok(!(await ids(said)).some(id => id === 'quote-card' || id === 'bike-repair'), said);
});

test('an exclusion that runs across two parts still counts', async () => {
  const joined = 'Make a quote card from this line and print the page';
  assert.ok(!(await ids(joined)).includes('quote-card'));
  assert.ok((await ids(joined.replace('print', 'send'))).includes('quote-card'));
  assert.ok(!(await ids('Make a quote card from this line - and print the page. The heading is "line and print".')).includes('quote-card'));
  assert.ok(!(await ids(joined + '. The heading is "line and print".')).includes('quote-card'));
});

test('what follows a colon belongs to the request before it', async () => {
  for (const said of ['I need a price quote: make a quote card', 'I need a price quote:\nmake a quote card', 'I need a price quote: specifically: make a quote card', 'I need a price quote: specifically, make a quote card']) {
    assert.ok(!(await ids(said)).includes('quote-card'), said);
  }
  assert.ok((await ids('Two jobs: make a quote card, and check my credit card')).includes('quote-card'));
});

test('a request that points back is read with the sentence before it', async () => {
  assert.ok((await ids('My desk lamp died. Bring it back, and clean the lamp shade too')).includes('lamp-repair'));
  assert.ok(!(await ids('My desk lamp died. Clean the lamp shade')).includes('lamp-repair'));
  assert.ok(!(await ids('My desk lamp died. Sort my invoices, and clean the lamp shade')).includes('lamp-repair'));
  assert.deepEqual(await ids('My desk lamp died. My bike brakes broke. Fix them. Clean the lamp shade.'), ['bike-repair']);
  assert.ok(!(await ids('The lamp shade on my desk lamp died. Bring it back')).includes('lamp-repair'));
});

test('a question asks for something even when it opens like background', async () => {
  assert.ok((await ids('Check my credit card. Is there a way to make a quote card?')).includes('quote-card'));
  assert.ok((await ids('My credit card expired. Would it be possible to make a quote card?')).includes('quote-card'));
});

test('a request has to pass the same checks it would pass alone', async () => {
  const strict = async message => (await resolveSkills({ message, harness: 'codex', min_match_strength: 'name' }, { runtime, catalogs: ['parts'], router: false })).output.suggestions.map(s => s.id);
  assert.deepEqual(await strict('Check my credit card. Make an image of a tree.'), []);
  assert.ok(!(await ids('Check my credit card. Use $invoice-sorter to make a quote card.')).includes('quote-card'));
});

test('many colons do not add ranking work', async () => {
  const message = 'Check my credit card: ' + Array.from({ length: 300 }, (_, i) => `make x${i}`).join(': ');
  assert.ok(!(await ids(message)).includes('quote-card'));
});

test('a skill named in the message is not explained as hidden', async () => {
  const { explain } = await resolveSkills({ message: 'My desk lamp died ($lamp-repair). Which bulb should I buy?', harness: 'codex' }, { runtime, catalogs: ['parts'], router: false, explainTarget: 'lamp-repair' });
  assert.equal(explain.in_block, true);
  assert.equal(explain.veto, undefined);
});

test('an exclusion for a purchase still counts when the purchase is the only request', async () => {
  assert.ok((await ids('My desk lamp died')).includes('lamp-repair'));
  assert.ok(!(await ids('My desk lamp died. Which bulb should I buy?')).includes('lamp-repair'));
  const vague = await resolveSkills({ message: 'go ahead', previous_user_message: 'My desk lamp died. Which bulb should I buy?', harness: 'codex' }, { runtime, catalogs: ['parts'], router: false });
  assert.deepEqual(vague.output.suggestions, []);
  const later = await resolveSkills({ message: 'Condense it.', previous_user_message: 'My desk lamp died. Which bulb should I buy?', harness: 'codex' }, { runtime, catalogs: ['parts'], router: false });
  assert.ok(later.output.suggestions.some(s => s.id === 'lamp-repair'));
  assert.ok((await ids('My desk lamp died. Rewire my desk lamp. Which bulb should I buy?')).includes('lamp-repair'));
});
