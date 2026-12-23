import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as core from '../dist/resolver/index.js';
import { __setEmbedTransportForTests, __setPickerTransportForTests, __setVectorFloorForTests } from '@gskills/core/testing';

const { buildSkillIndex, hasCatalogCommerceIntent, matchOptInSetDescriptor, resolveSkills } = core;
const REPO_SKILLS = fileURLToPath(new URL('../../../skills', import.meta.url));

const skill = (slug, description, triggers, extra = '') =>
  [slug, `---\nname: ${slug}\ndescription: ${description}\ntriggers:\n${triggers.map((t) => `  - ${t}`).join('\n')}\n${extra}---\n# ${slug}\n${description}\n`];
const SYNTHETIC = [
  skill('converter-notes', 'Design buck converters and regulated power supply circuits, inductor sizing and output ripple.', ['buck converter', 'power supply design', 'inductor sizing']),
  skill('oscillator-notes', 'Design 555 timer oscillator and pulse circuits.', ['555 timer', 'oscillator circuit'], 'anti_triggers:\n  - buy a *\n'),
  skill('camera-optics-notes', 'Digital camera sensor size, medium format and full frame optics.', ['medium format digital camera', 'full frame sensor']),
  skill('chair-mechanism-notes', 'Folding chair linkages, hinge clearance and stability.', ['folding chair', 'hinge clearance']),
  skill('telescope-notes', 'Collimate a telescope mirror and check star tests.', ['telescope collimation', 'telescope mirror']),
  skill('verse-notes', 'Write a poem in a fixed metre.', ['write a poem', 'poem metre']),
];

let root;
const homes = {};
const runtime = (home, extra = {}) => ({
  hostVersion: '1.2.0',
  rebuildCommandPrefix: ['gskills'],
  paths: { stateRoot: home, configFile: path.join(home, 'config.json') },
  ...extra,
});

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-turn-act-'));
  const dirs = { synthetic: path.join(root, 'synthetic'), chair: path.join(root, 'chair') };
  const write = (dir, [slug, text]) => {
    fs.mkdirSync(path.join(dir, slug), { recursive: true });
    fs.writeFileSync(path.join(dir, slug, 'SKILL.md'), text);
  };
  for (const s of SYNTHETIC) write(dirs.synthetic, s);
  write(dirs.chair, SYNTHETIC.find(([slug]) => slug === 'chair-mechanism-notes'));
  const catalogs = { synthetic: [dirs.synthetic], real: [REPO_SKILLS], mixed: [REPO_SKILLS, dirs.chair] };
  for (const [name, skillDirs] of Object.entries(catalogs)) {
    homes[name] = path.join(root, `${name}-home`);
    fs.mkdirSync(homes[name], { recursive: true });
    await buildSkillIndex({ catalog: 'c', dirs: skillDirs }, { runtime: runtime(homes[name]) });
  }
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const resolve = async (home, input, opts = {}) => (await resolveSkills(
  { harness: 'openclaw', top_k: 5, ...(typeof input === 'string' ? { message: input } : input) },
  { runtime: runtime(homes[home]), catalogs: ['c'], offline: true, env: {}, ...opts },
)).output;
const ids = async (home, input, opts) => (await resolve(home, input, opts)).suggestions.map((s) => s.id);

// "red" rows fail before the turn-act classifier. "control" rows pass before and after it.
const NOTHING = [
  ['control', 'buy a buck converter power supply'],
  ['control', 'buy a 555 timer oscillator'],
  ['control', 'buy a folding chair'],
  ['red', 'buy a used medium format digital camera'],
  ['red', 'I am looking at a used medium format digital camera. The seller wants $3,200 and it has a short warranty. Is that a fair price?'],
  ['red', 'Is $3,200 fair for a used medium format digital camera?'],
  ['red', 'which folding chair should I buy for camping?'],
  ['red', 'what is a good folding chair to get for camping?'],
  ['red', 'buy two folding chairs'],
  ['red', "I'm buying a folding chair with a nice design"],
  ['red', "I'm in the market for a medium format digital camera"],
  ['red', 'Is $90 a good price for a folding chair with decent build quality?'],
  ['red', 'thinking of getting a telescope mirror, used, around $300. worth it?'],
  ['red', 'Is this $540 telescope mirror overpriced?'],
  ['control', 'Compare folding chairs with hinge clearance and tell me which one to buy'],
];
for (const [tag, message] of NOTHING) {
  test(`${tag}: a pure purchase shows no skill: ${message}`, async () => {
    assert.deepEqual(await ids('synthetic', message), []);
  });
}

const SHOWN = [
  ['control', 'design a buck converter power supply', ['converter-notes']],
  ['control', 'design a 555 timer oscillator', ['oscillator-notes']],
  ['red', 'size the inductor for a buck converter power supply under $5 in parts', ['converter-notes']],
  ['control', 'size the inductor for a buck converter power supply', ['converter-notes']],
  ['control', 'troubleshoot output ripple on my cheap $20 buck converter power supply', ['converter-notes']],
  ['control', 'derate the buck converter power supply for high altitude', ['converter-notes']],
  ['control', 'I bought a buck converter power supply last week, help me debug the output ripple', ['converter-notes']],
  ['control', 'How do I get a 555 timer oscillator to work at 100 Hz?', ['oscillator-notes']],
  ['control', 'I need a buck converter power supply', ['converter-notes']],
  ['control', 'best medium format digital camera', ['camera-optics-notes']],
  ['control', 'use $converter-notes to decide which power supply to buy', ['converter-notes']],
];
for (const [tag, message, want] of SHOWN) {
  test(`${tag}: work and unsure turns keep their skill: ${message}`, async () => {
    assert.deepEqual(await ids('synthetic', message), want);
  });
}

const MIXED = [
  ['red', 'design a buck converter power supply, and buy a folding chair', 'design a buck converter power supply'],
  ['red', 'buy a folding chair, and design a buck converter power supply', 'design a buck converter power supply'],
  ['red', 'Should I buy the folding chair for $80? Also collimate my telescope mirror.', 'collimate my telescope mirror'],
  ['red', 'Write a poem about rain. Is $80 a fair price for a folding chair?', 'Write a poem about rain.'],
];
for (const [tag, message, work] of MIXED) {
  test(`${tag}: a mixed turn matches its work part: ${message}`, async () => {
    const got = await ids('synthetic', message);
    assert.ok(got.length > 0);
    assert.deepEqual(got, await ids('synthetic', work));
  });
}

test('red: a purchase clause does not trip the working skill\'s own exclusions', async () => {
  const work = 'design a 12V to 5V buck converter power supply with 20 mV ripple';
  const want = await ids('mixed', work);
  assert.ok(want.includes('art-of-electronics'), want.join());
  for (const message of [`${work}, and buy a folding chair`, `buy a folding chair, and ${work}`]) {
    assert.deepEqual(await ids('mixed', message), want, message);
  }
});

const REAL_KEPT = [
  ['control', 'Who sells the STM32G431 with authorized distributor stock?', 'hardware-supply-chain'],
  ['control', 'Who stocks this MPN with the shortest factory leadtime?', 'hardware-supply-chain'],
  ['control', 'Is $49/month a fair price for our Pro tier given LTV:CAC and CAC payback?', 'pricing-model'],
  ['control', 'Is our $99 SaaS tier overpriced given churn and LTV:CAC?', 'pricing-model'],
  ['control', 'Weighted scoring of three vendors at $10k, $15k and $22k: which is best?', 'decision-matrix'],
  ['control', 'Is the $300k liability cap in this MSA fair?', 'contract-review'],
  ['control', 'Is this contract clause reasonable, or is the $50,000 liability cap too low?', 'contract-review'],
  ['control', 'Which NDA is better for us, the one with the $1M penalty or the mutual one?', 'nda-triage'],
  ['control', 'Fact check: is the claim that the merger is worth $4B right?', 'fact-check'],
  ['control', 'Which is cheaper, a 4-layer or 6-layer PCB stackup for controlled impedance?', 'printed-circuits-coombs'],
  ['control', 'PCB fab quote is $400 for 10 boards, is that too high or should I change the stackup?', 'kicad-atopile-pcb'],
  ['control', 'Is $0.12 per unit reasonable for injection molding this part at 10k?', 'injection-molding-malloy'],
  ['control', 'Which is better for a $20 BOM: a buck converter or an LDO?', 'art-of-electronics'],
  ['control', 'Should we buy a motor controller or design our own hardware for v0.1?', 'hardware-supply-chain'],
  ['control', 'Should I buy a heatsink or machine my own for a 40 W MOSFET?', 'incropera-thermal-design'],
  ['control', 'Should I buy a heatsink for this 15W regulator? Calculate the junction temperature', 'incropera-thermal-design'],
  ['red', 'Buy a 12V to 5V buck converter power supply and calculate its output ripple', 'art-of-electronics'],
  ['control', 'I need launch copy that gets founders to buy our product', 'launch-positioning-coach'],
  ['control', 'Should I get a citation for every claim in this paper?', 'academic-verify'],
  ['control', 'Should I get the text out of this PDF with OCR or parsing?', 'pdf-ingest'],
  ['control', 'Should we get rid of the ground plane split on this PCB?', 'printed-circuits-coombs'],
  ['control', 'Order a table of contents by page for this PDF book', 'book-mirror'],
  ['control', 'shop drawings for the steel frame with GD&T', 'technical-drawing-giesecke'],
  ['control', 'Should I go for a t-test or a Mann-Whitney test on this data?', 'statistical-analysis'],
  ['control', 'What is a good way to get 5V from a 12V buck converter power supply?', 'art-of-electronics'],
  ['control', 'What is the best way to get a transcript of this YouTube video?', 'transcribe'],
  ['red', 'How do I get a stable output on a 12V to 5V buck converter power supply under $5?', 'art-of-electronics'],
  ['control', 'Should I buy a chair? I need you to review my NDA.', 'nda-triage'],
  ['control', 'I need you to review my NDA. Should I buy a chair?', 'contract-review'],
  ['control', 'Should I buy a chair? Find the clauses that violate our NDA playbook.', 'nda-triage'],
  ['control', 'Should I buy a chair? Check the NDA.', 'nda-triage'],
  ['control', 'Should I buy a chair? My launch copy is vague.', 'launch-positioning-coach'],
  ['control', 'What is the best way to get this 12V to 5V buck converter power supply to stop oscillating?', 'art-of-electronics'],
  ['control', 'What is the best way to get this YouTube video transcribed?', 'transcribe'],
  ['control', 'Should I buy an SSD? My NDA needs review.', 'nda-triage'],
  ['control', 'My NDA needs review. Should I buy an SSD?', 'nda-triage'],
  ['control', 'Should I buy a camera? My NDA needs a review of the $5000 liability cap.', 'contract-review'],
  ['control', 'Should I buy a microphone for the `transcribe` skill? Review my NDA.', 'transcribe'],
  ['control', 'Should I buy a microphone for skill transcribe? Review my NDA.', 'transcribe'],
  ['control', 'I need a summary of the meeting transcript at C:\\overpriced\\call.txt', 'meeting-ingestion'],
  ['control', 'I need a summary of the meeting transcript at HTTPS://example.com/overpriced/recording.txt', 'meeting-ingestion'],
  ['control', 'Can you check if our contract requires us to buy liability insurance?', 'contract-review'],
  ['control', 'Should I buy an NDA template? My existing NDA needs a review before I sign.', 'nda-triage'],
  ['control', 'Tell me which scanner to buy and extract text and images from this PDF.', 'pdf-ingest'],
  ['control', 'Make a slide deck explaining why we should buy a new server.', 'slide-deck'],
  ['control', 'Check my spreadsheet to see if I should buy a house.', 'spreadsheet-author'],
  ['control', 'Build a spreadsheet to check whether I should buy a house.', 'spreadsheet-author'],
  ['control', 'I need a slide deck about buying used cars.', 'slide-deck'],
  ['control', "I'd like a slide deck about the best camera to buy.", 'slide-deck'],
  ['control', "I'm working on a slide deck so we can decide what to buy.", 'slide-deck'],
  ['control', 'I need a slide deck to help us decide which software to buy.', 'slide-deck'],
  ['control', 'I need a summary of the meeting transcript where we discussed which laptops to buy.', 'meeting-ingestion'],
  ['control', 'I need a spreadsheet listing the parts to buy for the PCB.', 'spreadsheet-author'],
  ['control', 'Find the spreadsheet listing the parts to buy for the PCB.', 'spreadsheet-author'],
  ['control', "I need a slide deck on why we're buying a new server.", 'slide-deck'],
  ['control', "I need a spreadsheet listing the components we'll buy for this PCB.", 'spreadsheet-author'],
  ['control', 'Can you find me the slide deck listing the parts to buy?', 'slide-deck'],
  ['control', 'I need a slide deck listing the equipment we plan to buy with the grant.', 'slide-deck'],
  ['control', 'For the board meeting, I need a slide deck listing the equipment we plan to buy with the grant.', 'slide-deck'],
  ['control', "This slide deck on why we're buying a new server needs a rewrite.", 'slide-deck'],
  ['control', "In the slide deck explain why we're buying a new server.", 'slide-deck'],
  ['control', 'Can you figure out whether I should order the rows in my Excel spreadsheet by date or by customer?', 'spreadsheet-author'],
  ['control', 'Can you figure out which formula in my Excel spreadsheet is double-counting the $500 payment?', 'spreadsheet-author'],
  ['control', 'Can you find my spreadsheet about whether $3,200 is a fair price for a used camera?', 'spreadsheet-author'],
  ['control', "I need a summary of the meeting transcript where we agreed we're buying new servers.", 'meeting-ingestion'],
  ['control', 'Ordering rows in my Excel spreadsheet by date breaks all the formulas.', 'spreadsheet-author'],
  ['control', 'Where is the slide deck about why we want to buy a server?', 'slide-deck'],
  ['control', 'Is there a skill for a spreadsheet to decide which laptop to buy?', 'spreadsheet-author'],
  ['control', 'Can you check which parts I need to buy for this PCB design?', 'hardware-supply-chain'],
  ['control', 'Should I buy a PDF editor? My scanned PDF needs to be converted into searchable text.', 'pdf-ingest'],
  ['control', 'The output got cut off halfway. Should I buy a folding chair?', 'exec-output-discipline'],
  ['control', 'Should we buy a 4-layer PCB or build in-house?', 'kicad-atopile-pcb'],
  ['control', 'Should we buy a motor controller or design custom hardware for v0.1?', 'hardware-supply-chain'],
  ['control', 'I need launch copy that persuades the reader to buy our product', 'launch-positioning-coach'],
  ['control', 'Which NDA is better for us, the one with the $5000 penalty or the mutual one?', 'nda-triage'],
  ['control', 'Should I buy this PDF book? Can you summarize it?', 'book-mirror'],
  ['control', 'I need a full page screenshot of https://example.com/overpriced/compare-prices', 'web-screenshot'],
  ['control', 'Summarize the PDF report /tmp/overpriced/report.pdf', 'book-mirror'],
  ['control', 'Should I buy this kit per $art-of-electronics? Transcribe this YouTube video.', 'art-of-electronics'],
  ['red', 'Size the inductor for a 12V to 5V buck converter power supply under $5', 'art-of-electronics'],
];
for (const [tag, message, want] of REAL_KEPT) {
  test(`${tag}: work that sounds like shopping keeps its skill: ${message}`, async () => {
    const got = await ids('real', message);
    assert.ok(got.includes(want), `want ${want}, got ${got.join() || 'nothing'}`);
  });
}

test('red: a work request beside a seller question keeps its skill', async () => {
  for (const message of [
    'Who sells a good replacement telescope mirror? The old one is hazy too, so give me a checklist for telescope collimation.',
    'Where can I get a good deal on a folding chair? For now, walk me through telescope collimation on my own mirror.',
  ]) assert.ok((await ids('synthetic', message)).includes('telescope-notes'), message);
});

const DESIGN = 'Design a buck converter power supply with low ripple';
test('red: the current message decides before the previous one', async () => {
  for (const message of ['Is $3200 fair?', 'should I buy it?']) {
    assert.deepEqual(await ids('synthetic', { message, previous_user_message: DESIGN }), [], message);
  }
});
test('red: work after a purchase takes its subject from the previous message', async () => {
  assert.deepEqual(
    await ids('synthetic', { message: 'ok now debug it', previous_user_message: 'buy a 555 timer oscillator' }),
    ['oscillator-notes'],
  );
});
test('red: a follow-up to a mixed turn reads only its work part', async () => {
  const previous_user_message = 'Design a 12V to 5V buck converter power supply. Should I buy a camera?';
  const got = await ids('real', { message: 'why?', previous_user_message });
  assert.ok(got.includes('art-of-electronics'), got.join() || 'nothing');
});
test('control: a follow-up finds a subject named only in the purchase part of the previous turn', async () => {
  const previous_user_message = 'Should I buy a heatsink for this 15W regulator? Calculate the junction temperature';
  const got = await ids('real', { message: 'why?', previous_user_message });
  assert.ok(got.includes('incropera-thermal-design'), got.join() || 'nothing');
});
test('control: shopping stays shopping when it is phrased as a check or adds a requirement', async () => {
  for (const message of [
    'Can you check where to buy a full-frame CMOS image sensor?',
    'Can you check if I should buy a folding chair with hinge clearance?',
    'I want to buy a camera. My only requirement is a full-frame CMOS image sensor.',
    'I want to buy a microphone so I can transcribe my meetings.',
    'Buying a camera with a full-frame CMOS image sensor for under $500.',
    'Can you work out where to buy a buck converter power supply?',
    'Can you help me figure out where to buy a buck converter power supply?',
    'Purchasing a camera with a full-frame CMOS image sensor for under $500.',
    'Which NDA review tool should I buy for under $500?',
    'I want to buy a microphone, so I can transcribe my meetings.',
    'I want to buy a camera for about $500 with a full-frame CMOS image sensor.',
    'I am working on a film and need to buy a camera with a full-frame CMOS image sensor.',
  ]) assert.deepEqual(await ids('real', message), [], message);
});
test('control: work beside a purchase still takes its subject from the previous message', async () => {
  const home = path.join(root, 'small-home');
  const dir = path.join(root, 'small');
  for (const slug of ['transcribe', 'nda-triage']) fs.cpSync(path.join(REPO_SKILLS, slug), path.join(dir, slug), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  homes.small = home;
  await buildSkillIndex({ catalog: 'c', dirs: [dir] }, { runtime: runtime(home) });
  for (const [message, previous_user_message, want] of [
    ['Do it. Should I buy a kayak?', 'Transcribe this recording', 'transcribe'],
    ['Should I buy a kayak? Do it now.', 'Review this NDA', 'nda-triage'],
    ['Explain it. Should I buy a kayak?', 'Review this NDA', 'nda-triage'],
  ]) assert.deepEqual(await ids('small', { message, previous_user_message }), [want], message);
});
test('control: a bare "do it" does not hide what a later command points back to', async () => {
  assert.ok((await ids('real', 'Should I buy this Excel spreadsheet template? Do it, then review it.')).includes('spreadsheet-author'));
});
test('red: a bare "do it" after a purchase message is still about the purchase', async () => {
  assert.equal(core.classifyTurnAct('Do it.').act, 'unknown');
  assert.deepEqual(await ids('synthetic', { message: 'Do it.', previous_user_message: 'Should I buy a folding chair with good hinge clearance?' }), []);
});
test('red: a purchase alone takes nothing from the previous message', async () => {
  assert.deepEqual(await ids('synthetic', { message: 'Should I buy a kayak?', previous_user_message: 'Write a poem in a fixed metre' }), []);
});

test('control: an unsure follow-up still reads the previous message', async () => {
  assert.deepEqual(await ids('synthetic', { message: 'and the second one?', previous_user_message: DESIGN }), ['converter-notes']);
});

test('red: a price limit alone does not exclude a skill from work', async () => {
  const entry = { id: 'x', failure_modes: [], anti_triggers: ['under $'] };
  const evaluate = (text) => core.evaluateSkillApplicability(entry, text, { explicit: false, directNameOrTriggerHit: true }).vetoed;
  assert.equal(evaluate('size the inductor for a buck converter under $5'), false);
  assert.equal(evaluate('Buy a chair. Design a buck converter under $15.'), false);
});
test('control: a price limit still excludes a skill from shopping', () => {
  const entry = { id: 'x', failure_modes: [], anti_triggers: ['under $'] };
  assert.equal(core.evaluateSkillApplicability(entry, 'folding chair under $50', { explicit: false, directNameOrTriggerHit: true }).vetoed, true);
});

const HINTS = {
  schema_version: 1,
  sets: [{
    set: 'hardware', description: 'Hardware checks', representative_skill: 'chair-mechanism-notes',
    failure_modes: [{ id: 'pinch', signals: ['hinge linkage', 'latch stop', 'folding chairs', 'hinge clearance'], invariant: 'Check pinch clearance' }],
    anti_triggers: ['buy a *'],
  }],
};
test('red: a purchase never offers an optional set', () => {
  for (const message of [
    'I am buying a chair with a hinge linkage and a latch stop',
    'I found a folding chair with a hinge linkage and a latch stop. Should I buy it?',
    'I found a folding chair with a hinge linkage and a latch stop. Should I buy it? Translate a poem into French.',
    'Translate a poem into French. I found a folding chair with a hinge linkage and a latch stop. Should I buy it?',
  ]) assert.equal(matchOptInSetDescriptor(HINTS, message), null, message);
});
test('control: work offers an optional set, alone or beside a purchase', () => {
  for (const message of [
    'Design a hinge linkage with a latch stop',
    'Design a hinge linkage with a latch stop. Should I buy a chair too?',
  ]) assert.equal(matchOptInSetDescriptor(HINTS, message)?.set, 'hardware', message);
});

test('control: work that points back to the thing being bought still offers an optional set', () => {
  for (const message of [
    'Should I buy a chair with a hinge linkage and a latch stop? Analyze it.',
    'I want to buy a chair with a hinge linkage and a latch stop. Check its design.',
  ]) assert.equal(matchOptInSetDescriptor(HINTS, message)?.set, 'hardware', message);
});

test('red: checking something beside a purchase still counts as work for an optional set', () => {
  assert.equal(matchOptInSetDescriptor(HINTS, 'Check the hinge linkage and the latch stop. Should I buy a chair too?')?.set, 'hardware');
});

test('red: the model picker reads only the work part of a mixed turn', async () => {
  const home = homes.synthetic;
  const seen = [];
  const config = path.join(home, 'picker.json');
  fs.writeFileSync(config, JSON.stringify({ skills: { resolver: { router: true, router_model: 'anthropic:claude-haiku-5-5' } } }));
  __setPickerTransportForTests(async (...args) => {
    seen.push(JSON.stringify(args));
    return { text: JSON.stringify({ needed: true, skills: ['converter-notes'] }), refused: false, usage: { input: 40, cacheRead: 0, cacheWrite: 0, output: 10 } };
  });
  try {
    await resolveSkills(
      { message: 'design a buck converter power supply, and buy a folding chair', harness: 'openclaw' },
      { runtime: { ...runtime(home), paths: { stateRoot: home, configFile: config } }, catalogs: ['c'], offline: false, router: true, env: { ANTHROPIC_API_KEY: 'test-key-not-real' } },
    );
  } finally {
    __setPickerTransportForTests(null);
  }
  assert.equal(seen.length > 0, true, 'picker was not called');
  assert.equal(seen.some((s) => s.includes('buy a folding chair')), false);
  assert.equal(seen.every((s) => s.includes('design a buck converter power supply')), true);
});

test('red: the embedding query reads only the work part of a mixed turn', async () => {
  const home = path.join(root, 'vector-home');
  fs.mkdirSync(home, { recursive: true });
  const rt = runtime(home);
  fs.writeFileSync(rt.paths.configFile, JSON.stringify({ embedding_model: 'openai:text-embedding-3-small' }));
  const env = { OPENAI_API_KEY: 'test-key-not-real' };
  const queries = [];
  __setVectorFloorForTests(0);
  __setEmbedTransportForTests(async (request) => {
    if (request.inputType === 'query') queries.push(...request.texts);
    return request.texts.map(() => [1, 0, 0]);
  });
  try {
    await buildSkillIndex({ catalog: 'c', dirs: [path.join(root, 'synthetic')] }, { runtime: rt, env });
    await resolveSkills(
      { message: 'design a buck converter power supply, and buy a folding chair', harness: 'openclaw' },
      { runtime: rt, catalogs: ['c'], env },
    );
  } finally {
    __setEmbedTransportForTests(null);
    __setVectorFloorForTests(null);
  }
  assert.deepEqual(queries, ['design a buck converter power supply']);
});

test('control: a mixed turn keeps a work match found only by its embedding', async () => {
  const home = path.join(root, 'vector-only-home');
  fs.mkdirSync(home, { recursive: true });
  const rt = runtime(home);
  fs.writeFileSync(rt.paths.configFile, JSON.stringify({ embedding_model: 'openai:text-embedding-3-small' }));
  const env = { OPENAI_API_KEY: 'test-key-not-real' };
  __setVectorFloorForTests(0.9);
  __setEmbedTransportForTests(async (request) =>
    request.texts.map((t) => (request.inputType === 'query' || t.startsWith('nda-triage\n') ? [1, 0, 0] : [0, 1, 0])));
  try {
    await buildSkillIndex({ catalog: 'c', dirs: [REPO_SKILLS] }, { runtime: rt, env });
    for (const message of ['Vet this secrecy pact.', 'Should I buy a camera? Vet this secrecy pact.']) {
      const { output } = await resolveSkills({ message, harness: 'openclaw' }, { runtime: rt, catalogs: ['c'], env });
      assert.equal(output.vectors?.used, true, message);
      assert.ok(output.suggestions.some((x) => x.id === 'nda-triage'), message);
    }
  } finally {
    __setEmbedTransportForTests(null);
    __setVectorFloorForTests(null);
  }
});

test('control: a seller question keeps a sourcing skill found only by its embedding', async () => {
  const home = path.join(root, 'vector-seller-home');
  fs.mkdirSync(home, { recursive: true });
  const rt = runtime(home);
  fs.writeFileSync(rt.paths.configFile, JSON.stringify({ embedding_model: 'openai:text-embedding-3-small' }));
  const env = { OPENAI_API_KEY: 'test-key-not-real' };
  __setVectorFloorForTests(0.9);
  __setEmbedTransportForTests(async (request) =>
    request.texts.map((t) => (request.inputType === 'query' || t.startsWith('hardware-supply-chain\n') ? [1, 0, 0] : [0, 1, 0])));
  try {
    await buildSkillIndex({ catalog: 'c', dirs: [REPO_SKILLS] }, { runtime: rt, env });
    const shown = async (message) => (await resolveSkills({ message, harness: 'openclaw' }, { runtime: rt, catalogs: ['c'], env })).output.suggestions.map((x) => x.id);
    assert.ok((await shown('Who carries this microcontroller?')).includes('hardware-supply-chain'));
    assert.deepEqual(await shown('Who carries this folding chair?'), []);
  } finally {
    __setEmbedTransportForTests(null);
    __setVectorFloorForTests(null);
  }
});

test('red: a purchase does not use up the one optional-set hint of a session', async () => {
  const home = path.join(root, 'hint-home');
  fs.mkdirSync(home, { recursive: true });
  const notes = path.join(root, 'notes');
  fs.mkdirSync(path.join(notes, 'note-helper'), { recursive: true });
  fs.writeFileSync(path.join(notes, 'note-helper', 'SKILL.md'), '---\nname: note-helper\ndescription: Organize meeting notes.\n---\n# note-helper\n');
  const rt = runtime(home, { optInSetsDescriptor: HINTS, optInSetCommands: { hardware: { command: 'gskills add hardware' } } });
  await buildSkillIndex({ catalog: 'c', dirs: [notes] }, { runtime: rt });
  const turn = async (message) => {
    const result = await resolveSkills(
      { message, harness: 'openclaw', session_id: 'hint-session' },
      { runtime: rt, catalogs: ['c'], offline: true, env: {}, audience: 'owner', callerScope: { authority_id: 'owner', owner_private: true } },
    );
    await result.commit();
    return result.output.opt_in_hint?.set;
  };
  assert.equal(await turn('I am buying a chair with a hinge linkage and a latch stop'), undefined);
  assert.equal(await turn('Design a hinge linkage with a latch stop'), 'hardware');
});

test('control: a purchase question keeps the constraints of the active task', async () => {
  const turn = async (message, extra = {}) => {
    const result = await resolveSkills(
      { message, harness: 'openclaw', session_id: 'constraint-session', ...extra },
      { runtime: runtime(homes.synthetic), catalogs: ['c'], offline: true, env: {}, audience: 'owner', callerScope: { authority_id: 'owner', owner_private: true } },
    );
    await result.commit();
    return result.output;
  };
  const first = await turn('Design a buck converter power supply; read_only, no_purchase');
  assert.deepEqual(first.active_constraints, ['read_only', 'no_purchase']);
  const key = core.sessionKey('on', 'openclaw', 'constraint-session');
  assert.equal(await core.confirmSessionTaskRead(homes.synthetic, key, 'converter-notes', { actorId: 'owner', audience: 'owner' }), true);
  const second = await turn('Should I buy it after the warranty check?', { previous_user_message: 'Design a buck converter power supply; read_only, no_purchase' });
  assert.deepEqual(second.active_constraints, ['read_only', 'no_purchase']);
  assert.equal(core.getSessionActiveTask(homes.synthetic, key)?.skill_id, 'converter-notes');
});

test('control: the applicability rollback ignores the turn act', async () => {
  const env = { GSKILLS_APPLICABILITY_LAYER: 'off' };
  assert.deepEqual(await ids('synthetic', 'buy a folding chair', { env }), ['chair-mechanism-notes']);
});

test('red: hostile text stays fast', () => {
  for (const text of [
    `${' '.repeat(3900)}buy it`, `buy${' '.repeat(3900)}a chair`, 'is '.repeat(600) + 'cheaper '.repeat(260), 'buy a or '.repeat(430),
    'make one '.repeat(430), 'which '.repeat(650), '$1'.repeat(1900), '$1,'.repeat(1300), 'a '.repeat(8000), 'should i get '.repeat(300),
    `${'x-'.repeat(1000)}x a ${'\ufdfa'.repeat(1996)}`, 'x-'.repeat(1990), '/a/'.repeat(1300), 'we make '.repeat(490),
    `held${'\uff51'.repeat(3996)}`,
  ]) {
    core.classifyTurnAct(text);
    const times = [1, 2, 3].map(() => {
      const t0 = performance.now();
      core.classifyTurnAct(text);
      return performance.now() - t0;
    });
    const ms = Math.min(...times);
    assert.ok(ms < 100, `${JSON.stringify(text.slice(0, 20))} took ${ms.toFixed(1)} ms`);
  }
});

test('red: clause splitting keeps lines apart and keeps procurement terms in the work part', () => {
  const lines = core.classifyTurnAct('Calculate the hinge load\nWhich chair should I buy?');
  assert.deepEqual([lines.act, lines.residual], ['mixed', 'Calculate the hinge load']);
  const orders = core.classifyTurnAct('Audit the purchase orders. Should I buy a chair?');
  assert.deepEqual([orders.act, orders.residual], ['mixed', 'Audit the purchase orders']);
});

test('red: a statement counts as background only when it is about the thing being bought', () => {
  const act = (text) => core.classifyTurnAct(text).act;
  for (const separate of ['My launch copy is vague.', 'The weekly digest is useless, it is all newsletters.', 'When is my next call today?']) {
    assert.equal(act(`Should I buy a folding chair? ${separate}`), 'mixed', separate);
    assert.equal(act(`${separate} Should I buy a folding chair?`), 'mixed', separate);
  }
  assert.equal(act('Should I buy a 3D printer? My spec needs a review.'), 'mixed');
  assert.equal(act('Should I buy a 3D printer? My only spec is a quiet fan.'), 'acquire');
  for (const background of ['It has a stiff hinge.', 'My old folding chair broke.', 'The seller wants $80.', 'They come in two sizes.']) {
    assert.equal(act(`Should I buy a folding chair? ${background}`), 'acquire', background);
    assert.equal(act(`${background} Should I buy a folding chair?`), 'acquire', background);
  }
  assert.equal(act('I am looking at a telescope mirror. Is $300 a fair price?'), 'acquire');
});

test('red: a purchase counts only when the clause itself asks for it', () => {
  const act = (text) => core.classifyTurnAct(text).act;
  for (const work of [
    'I need a PDF of the meeting notes about buying a new server',
    'My launch copy on how to buy a server is vague',
    'Which tier should the photos for the server we decided to buy go in?',
    'The output got cut off so I can decide whether to buy a server',
    'Which meetings should I cut next week about buying a new server?',
  ]) assert.notEqual(act(work), 'acquire', work);
  for (const purchase of [
    'For my camping trip I want to buy a folding chair', 'Recommend a folding chair to buy', 'Can you help me pick out a folding chair to purchase?', 'What is the best folding chair to buy for camping?', 'I need advice about the best folding chair to buy', "I'm thinking about buying a folding chair",
    'I found a folding chair with a stiff hinge and I want to buy it', 'Which folding chair is worth buying?', 'Is it a good idea to buy a folding chair?',
  ]) assert.equal(act(purchase), 'acquire', purchase);
});

test('red: the exported purchase check agrees with the classifier on mixed requests', () => {
  const text = 'I want to buy a folding chair. The output got cut off halfway.';
  assert.equal(core.classifyTurnAct(text).act, 'mixed');
  assert.equal(hasCatalogCommerceIntent(text), false);
});

test('red: work joined to a purchase in one sentence is still work', () => {
  const residual = (text) => { const t = core.classifyTurnAct(text); return [t.act, t.residual]; };
  assert.deepEqual(residual('Should I buy a chair, and transcribe yesterday\'s call'), ['mixed', 'transcribe yesterday\'s call']);
  assert.deepEqual(residual('Should I buy a chair and summarize yesterday\'s call'), ['mixed', 'summarize yesterday\'s call']);
  assert.deepEqual(residual('Should I buy a chair and set up staged extraction'), ['mixed', 'set up staged extraction']);
  assert.deepEqual(residual('My launch copy is vague, and should I buy a folding chair?'), ['mixed', 'My launch copy is vague']);
  for (const list of ['Compare folding chairs with hinge clearance, and tell me which one to buy', 'Should I buy a chair, a desk, and a lamp?', 'Should I buy a saw and file set?', 'Should I buy a chair and desk for my office?', 'The chair is $80, and it squeaks a little, so should I buy it?']) {
    assert.equal(core.classifyTurnAct(list).act, 'acquire', list);
  }
});

test('red: a joined part that is not clearly a purchase keeps the word-level check', () => {
  const joined = [
    'weekly meeting rollup please', 'follow up on that meeting with the vendor team', 'is this job running too often?',
    'bulk import the customer spreadsheet into the database', 'you ran the same command twice and got the same error, stop retrying',
    'the output got cut off halfway', 'eli5 this paper', 'firecrawl https://example.com/app',
  ];
  for (const rest of joined) {
    for (const text of [`Should I buy a chair and ${rest}`, `Which laptop should I buy and ${rest}`, `Is $80 a fair price for a folding chair and ${rest}`]) {
      assert.notEqual(core.classifyTurnAct(text).act, 'acquire', text);
    }
  }
  for (const text of [
    'Should I buy a chair and desk lamp?', 'Should I buy a chair and a desk under $300?', 'Should I buy a chair and matching folding chair cushions for camping?',
    "I've been renting chairs for years and I'm thinking about buying a used folding chair.",
    'Looking at a used folding chair, is that a good deal?', 'Are those $159 chairs plus the cushion plan worth it?',
  ]) {
    assert.equal(core.classifyTurnAct(text).act, 'acquire', text);
  }
});

test('red: an unclear joined part does not cancel clear work beside it', async () => {
  for (const text of ['I want to buy a microphone and a pair of headphones. Transcribe this recording.', 'I want to buy a microphone so I can record podcasts. Transcribe this recording.']) {
    assert.equal(core.classifyTurnAct(text).act, 'mixed', text);
    assert.ok((await ids('real', text)).includes('transcribe'), text);
  }
  const product = 'I want to buy a laptop and software to edit video clips for social media. Review this software license agreement.';
  assert.equal(core.classifyTurnAct(product).residual, 'Review this software license agreement');
  assert.equal((await ids('real', product))[0], 'contract-review');
  assert.equal((await ids('real', 'I want to buy a laptop and software to edit video clips for social media. My NDA has risky clauses.'))[0], 'nda-triage');
  assert.equal((await ids('real', 'Is $800 a fair price for this laptop and where can I get software to edit video clips for social media? Review this software license agreement.'))[0], 'contract-review');
  for (const second of ['a set of jumper wires', 'this set of jumper wires', 'the set of jumper wires in my cart', 'a set of jumper wires please']) {
    assert.equal((await ids('real', `Should I buy an electronics kit and ${second}? Design a buck converter power supply.`))[0], 'art-of-electronics', second);
  }
});

const JOINED = ['bulk import the customer spreadsheet into the database', 'system load check before I kick off the build', 'follow up on that meeting with the vendor team'];
test('control: work joined to a purchase by "and" keeps its skill', async () => {
  for (const rest of JOINED) {
    const [want] = await ids('real', rest);
    assert.ok(want, rest);
    for (const text of [`Should I buy a chair and ${rest}`, `Should I buy a chair, and ${rest}`, `Is $80 a fair price for a folding chair and ${rest}`]) {
      assert.ok((await ids('real', text)).includes(want), text);
    }
  }
});

test('red: links and paths are restored in the work part', () => {
  for (const text of ['Should I buy a chair? Summarize /tmp/overpriced/report.pdf and held7x', 'Summarize held7x and /tmp/overpriced/report.pdf. Should I buy a chair?']) {
    const turn = core.classifyTurnAct(text);
    assert.equal(turn.act, 'mixed', text);
    assert.match(turn.residual, /^Summarize (?:\/tmp\/overpriced\/report\.pdf and held7x|held7x and \/tmp\/overpriced\/report\.pdf)$/);
  }
  assert.equal(core.classifyTurnAct('Should I buy a chair from https://example.org/chair? Summarize held0x.pdf').residual, 'Summarize held0x.pdf');
  assert.equal(core.classifyTurnAct('Should I buy a chair from https://example.org/chair? Summarize \uff48\uff45\uff4c\uff440x.pdf').residual, 'Summarize held0x.pdf');
});

test('control: other people buying and procurement terms are not shopping', () => {
  for (const text of ['write copy that makes visitors want to buy the plan', 'audit the purchase orders and PO numbers', 'the media buy report needs a chart']) {
    assert.equal(hasCatalogCommerceIntent(text), false, text);
  }
});
