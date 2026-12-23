import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSkillIndex,
  resolveSkills,
  stripContrastiveNonActionClauses,
} from '../dist/resolver/index.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRuntime(stateRoot, extra = {}) {
  return {
    host: 'gskills',
    hostVersion: '1.2.0',
    paths: {
      stateRoot,
      configFile: path.join(stateRoot, 'config.json'),
      skillsDir: path.join(stateRoot, 'skills'),
    },
    rebuildCommandPrefix: ['gskills'],
    ...extra,
  };
}

function writeSkill(dir, id, frontmatter, body = '') {
  const skillDir = path.join(dir, id);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---\n${frontmatter.trim()}\n---\n${body}\n`, 'utf8');
}

function addPaddingSkills(dir, count = 40) {
  const domains = [
    'astronomy', 'botany', 'ceramics', 'geology', 'horticulture',
    'linguistics', 'metallurgy', 'numismatics', 'oceanography', 'paleontology',
  ];
  for (let i = 0; i < count; i++) {
    const dom = domains[i % domains.length];
    const id = `pad-${dom}-${String(i).padStart(2, '0')}`;
    writeSkill(
      dir,
      id,
      `name: ${id}\ndescription: Specialized ${dom} catalog helper number ${i} for archival indexing`,
      `# ${id}\nUse this skill for ${dom} catalog tasks ${i}.`,
    );
  }
}

test('parser follow-up 1: rejected serial comma lists keep unhyphenated imperative-headed compound nouns attached', async () => {
  // Middle and final unhyphenated compound nouns inside rejected 3-item lists stay attached
  const r1 = stripContrastiveNonActionClauses('We decided against qr code, render pdf, and slide deck.');
  assert.equal(r1.text, '', 'middle unhyphenated "render pdf" must stay inside rejected list');
  assert.ok(r1.prohibited.includes('render pdf'));

  const r2 = stripContrastiveNonActionClauses('We decided against qr code, slide deck, and render pdf.');
  assert.equal(r2.text, '', 'final unhyphenated "and render pdf" must stay inside rejected list');
  assert.ok(r2.prohibited.includes('render pdf'));

  const r3 = stripContrastiveNonActionClauses('We decided against qr code, export pdf, and create diagram, so please write a plain summary instead.');
  assert.equal(r3.text, 'so please write a plain summary instead', 'positive contrastive tail after rejected 3-item list must survive');

  const r4 = stripContrastiveNonActionClauses('We decided against qr code, slide deck, and render pdf, just write a summary.');
  assert.equal(r4.text, 'just write a summary', 'polite imperative tail after rejected 3-item list must survive');

  const r5 = stripContrastiveNonActionClauses('We decided against qr code, draft email, and send it.');
  assert.equal(r5.text, 'and send it', 'pronoun-object imperative ("and send it") must still split as positive task');

  // Genuine 2-clause rejection + positive imperative still splits cleanly
  const r6 = stripContrastiveNonActionClauses('We decided against qr code, please write a plain summary.');
  assert.equal(r6.text, 'please write a plain summary');

  const r7 = stripContrastiveNonActionClauses('We decided against qr code, write the quarterly report.');
  assert.equal(r7.text, 'write the quarterly report');

  const r8 = stripContrastiveNonActionClauses('We decided against qr code, send it now.');
  assert.equal(r8.text, 'send it now');

  // Round-1 review regression: 3-word verb-object-adverb positive imperative tails must NOT be swallowed as bare compound nouns
  const r9 = stripContrastiveNonActionClauses('We decided against qr code, render PDF locally, and export HTML remotely.');
  assert.ok(r9.text.includes('render PDF locally'), 'positive command "render PDF locally" must survive');
  assert.ok(r9.text.includes('export HTML remotely'), 'positive command "export HTML remotely" must survive');
  assert.ok(!r9.text.toLowerCase().includes('qr code'), 'rejected qr code clause must be stripped');

  const r10 = stripContrastiveNonActionClauses('We decided against qr code, render locally, and export remotely.');
  assert.ok(r10.text.includes('render locally'), '2-word verb+adverb "render locally" must survive');
  assert.ok(r10.text.includes('export remotely'), '2-word verb+adverb "export remotely" must survive');

  // End-to-end resolver check across all major hosts
  const root = tmpDir('gskills-parser-list-');
  try {
    const skillsDir = path.join(root, 'skills');
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    writeSkill(skillsDir, 'qr-code', 'name: qr-code\ndescription: Generate QR code SVG and PNG barcodes\ntriggers:\n  - qr code');
    writeSkill(skillsDir, 'render-pdf', 'name: render-pdf\ndescription: Render PDF documents from markdown with print layout\ntriggers:\n  - render pdf');
    writeSkill(skillsDir, 'slide-deck', 'name: slide-deck\ndescription: Build presentation slide deck files\ntriggers:\n  - slide deck');
    addPaddingSkills(skillsDir, 25);

    const rt = makeRuntime(home);
    await buildSkillIndex({ catalog: 'c', dirs: [skillsDir] }, { runtime: rt });

    // End-to-end Round-1 review regression: positive verb-object-adverb tails after rejected item still route to render-pdf by default
    const posTailRes = await resolveSkills(
      { message: 'We decided against qr code, render PDF locally, and export HTML remotely.', harness: 'openclaw', top_k: 5 },
      { runtime: rt, catalogs: ['c'], offline: true, env: {} },
    );
    assert.ok(
      posTailRes.output.suggestions.some(s => s.id === 'render-pdf'),
      `expected render-pdf to route on positive verb-object-adverb tail, got ${JSON.stringify(posTailRes.output.suggestions.map(s => s.id))}`,
    );
    assert.equal(posTailRes.output.suggestions.some(s => s.id === 'qr-code'), false, 'rejected qr-code must remain suppressed');

    for (const harness of ['openclaw', 'claude-code', 'codex']) {
      const res = await resolveSkills(
        { message: 'We decided against qr code, render pdf, and slide deck.', harness, top_k: 5 },
        { runtime: rt, catalogs: ['c'], offline: true, env: {} },
      );
      assert.deepEqual(res.output.suggestions, [], `rejected unhyphenated skill names must abstain by default on ${harness}`);
      assert.equal(res.output.no_skill, true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parser follow-up 2: subjectless perfect-aspect rejections strip cleanly by default while questions and attributive participles remain intact', async () => {
  const s1 = stripContrastiveNonActionClauses('Have already ruled out qr-code.');
  assert.equal(s1.text, '', 'subjectless "Have already ruled out ..." must strip');

  const s2 = stripContrastiveNonActionClauses('Has already shelved render-pdf, please summarize the notes instead.');
  assert.equal(s2.text, 'please summarize the notes instead');

  const s3 = stripContrastiveNonActionClauses('Have ruled out qr-code; draft a plain text reply.');
  assert.equal(s3.text, 'draft a plain text reply');

  const s4 = stripContrastiveNonActionClauses('Already ruled out qr-code, so just keep plain markdown.');
  assert.equal(s4.text, 'so just keep plain markdown');

  const s5 = stripContrastiveNonActionClauses('Decided against render-pdf.');
  assert.equal(s5.text, '');

  // Questions and inverted subject-auxiliary forms must NOT be stripped as declarative rejections
  const q1 = stripContrastiveNonActionClauses('Have ruled out qr-code?');
  assert.equal(q1.text, 'Have ruled out qr-code?', 'question mark must block declarative stripping');

  const q2 = stripContrastiveNonActionClauses('Have we already ruled out qr-code?');
  assert.equal(q2.text, 'Have we already ruled out qr-code?');

  const q3 = stripContrastiveNonActionClauses('Have we already ruled out qr-code');
  assert.equal(q3.text, 'Have we already ruled out qr-code', 'inverted "Have we ..." without ? must not strip');

  const a1 = stripContrastiveNonActionClauses('The rejected pages need a clean summary.');
  assert.equal(a1.text, 'The rejected pages need a clean summary.', 'attributive participle must not strip');

  // End-to-end resolver check across hosts
  const root = tmpDir('gskills-parser-perf-');
  try {
    const skillsDir = path.join(root, 'skills');
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    writeSkill(skillsDir, 'qr-code', 'name: qr-code\ndescription: Generate QR code SVG and PNG barcodes\ntriggers:\n  - qr code\n  - qr-code');
    addPaddingSkills(skillsDir, 25);

    const rt = makeRuntime(home);
    await buildSkillIndex({ catalog: 'c', dirs: [skillsDir] }, { runtime: rt });
    for (const harness of ['openclaw', 'claude-code', 'codex']) {
      const resDecl = await resolveSkills(
        { message: 'Have already ruled out qr-code.', harness, top_k: 5 },
        { runtime: rt, catalogs: ['c'], offline: true, env: {} },
      );
      assert.deepEqual(resDecl.output.suggestions, [], `subjectless perfect-aspect rejection must abstain by default on ${harness}`);
      assert.equal(resDecl.output.no_skill, true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
