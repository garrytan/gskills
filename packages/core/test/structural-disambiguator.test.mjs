import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSkillIndex,
  createInprocResolverWorker,
  extractStructuralQueryGroups,
  isStructurallyWeakSupport,
  openCatalog,
  pickApplicabilityEnv,
  resolveSkills,
  resolveStructuralDisambiguatorEnabled,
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

test('parser follow-up 1 (default-on): rejected serial comma lists keep unhyphenated imperative-headed compound nouns attached regardless of GSKILLS_STRUCTURAL_DISAMBIGUATOR', async () => {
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

  // End-to-end resolver check across default (unset), explicit off, and all major hosts: parser fix works by default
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
      for (const env of [{}, { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'off' }]) {
        const res = await resolveSkills(
          { message: 'We decided against qr code, render pdf, and slide deck.', harness, top_k: 5 },
          { runtime: rt, catalogs: ['c'], offline: true, env },
        );
        assert.deepEqual(res.output.suggestions, [], `rejected unhyphenated skill names must abstain by default on ${harness}`);
        assert.equal(res.output.no_skill, true);
        assert.equal(res.output.vetoes?.some(v => v.reason === 'structural_weak_support') ?? false, false, 'parser fix must not depend on structural disambiguator');
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parser follow-up 2 (default-on): subjectless perfect-aspect rejections strip cleanly by default while questions and attributive participles remain intact', async () => {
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

  // End-to-end resolver check across hosts with structural disambiguator unset and explicit off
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
      for (const env of [{}, { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'off' }]) {
        const resDecl = await resolveSkills(
          { message: 'Have already ruled out qr-code.', harness, top_k: 5 },
          { runtime: rt, catalogs: ['c'], offline: true, env },
        );
        assert.deepEqual(resDecl.output.suggestions, [], `subjectless perfect-aspect rejection must abstain by default on ${harness}`);
        assert.equal(resDecl.output.no_skill, true);
        assert.equal(resDecl.output.vetoes?.some(v => v.reason === 'structural_weak_support') ?? false, false);
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('structural disambiguator is strictly opt-in across ALL hosts regardless of min_match_strength', () => {
  // Applicability off ALWAYS wins even with explicit env=on or explicitOption=true
  assert.equal(resolveStructuralDisambiguatorEnabled({
    appActive: false,
    explicitOption: true,
    harness: 'openclaw',
    minMatchStrength: 'description',
    env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on' },
  }), false);

  // Default (unset) MUST be false across ALL hosts and ALL min_match_strength floors (including openclaw + description)
  for (const h of ['openclaw', 'claude-code', 'codex', 'hermes', 'gemini', 'muse', 'pi', 'cursor', 'qm', undefined]) {
    assert.equal(resolveStructuralDisambiguatorEnabled({ appActive: true, harness: h }), false, `default unset must be OFF for harness=${String(h)}`);
    for (const floor of ['named', 'picked', 'name', 'triggers', 'description', 'body', 'vector']) {
      assert.equal(resolveStructuralDisambiguatorEnabled({
        appActive: true,
        harness: h,
        minMatchStrength: floor,
        env: {},
      }), false, `default unset must be OFF for harness=${String(h)} floor=${floor}`);
    }
  }

  // Explicit off / invalid values stay OFF
  for (const val of ['', 'off', '0', 'false', 'OFF', 'auto']) {
    assert.equal(resolveStructuralDisambiguatorEnabled({
      appActive: true,
      harness: 'openclaw',
      minMatchStrength: 'description',
      env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: val },
    }), false);
  }

  // Explicit env opt-in enables on ANY host
  for (const val of ['on', '1', 'true', 'ON']) {
    for (const h of ['openclaw', 'claude-code', 'codex', 'hermes']) {
      assert.equal(resolveStructuralDisambiguatorEnabled({
        appActive: true,
        harness: h,
        env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: val },
      }), true);
    }
  }

  // Explicit option overrides env (both enabling and disabling)
  assert.equal(resolveStructuralDisambiguatorEnabled({
    appActive: true,
    explicitOption: true,
    harness: 'claude-code',
    env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'off' },
  }), true);
  assert.equal(resolveStructuralDisambiguatorEnabled({
    appActive: true,
    explicitOption: 'on',
    harness: 'openclaw',
    env: {},
  }), true);
  assert.equal(resolveStructuralDisambiguatorEnabled({
    appActive: true,
    explicitOption: false,
    harness: 'openclaw',
    env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on' },
  }), false);
});

test('structural disambiguator: default-OFF byte-identical across openclaw/claude-code/codex; opt-in vetoes weak homonyms with exemptions and rollback', async () => {
  const root = tmpDir('gskills-struct-disamb-');
  try {
    const skillsDir = path.join(root, 'skills');
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    writeSkill(
      skillsDir,
      'cantilever-load-calc',
      `name: cantilever-load-calc
description: Calculate cantilever wall bracket bending moment and anchor screw shear reactions
triggers:
  - cantilever wall bracket
  - anchor screw shear`,
      '# cantilever-load-calc\nPerform finite-element shear and bending load verification on structural aluminum brackets.',
    );
    writeSkill(
      skillsDir,
      'webhook',
      `name: webhook
description: Configure webhook signing secrets
triggers:
  - webhook`,
      '# webhook\nValidate webhook signatures.',
    );
    addPaddingSkills(skillsDir, 45);

    const rt = makeRuntime(home);
    await buildSkillIndex({ catalog: 'c', dirs: [skillsDir] }, { runtime: rt });

    // Short single-term uncorroborated homonym collision ("bracket predictions" -> cantilever-load-calc in ambiguity band)
    const homonymQuery = 'bracket predictions';

    // 1. Default (unset) is OFF and byte-identical to GSKILLS_STRUCTURAL_DISAMBIGUATOR=off on ALL hosts (including openclaw + min_match_strength: description)
    for (const [harness, min_match_strength] of [['openclaw', undefined], ['openclaw', 'description'], ['claude-code', undefined], ['codex', undefined]]) {
      const defRes = await resolveSkills(
        { message: homonymQuery, harness, ...(min_match_strength ? { min_match_strength } : {}), top_k: 5 },
        { runtime: rt, catalogs: ['c'], offline: true, env: {} },
      );
      const offRes = await resolveSkills(
        { message: homonymQuery, harness, ...(min_match_strength ? { min_match_strength } : {}), top_k: 5 },
        { runtime: rt, catalogs: ['c'], offline: true, env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'off' } },
      );
      assert.ok(defRes.output.suggestions.some(s => s.id === 'cantilever-load-calc'), `default-OFF must keep baseline candidate on ${harness}`);
      assert.equal(defRes.output.vetoes?.some(v => v.reason === 'structural_weak_support') ?? false, false);
      assert.deepEqual({ ...defRes.output, meta: null }, { ...offRes.output, meta: null }, `default unset must be byte-identical to explicit off on ${harness}`);
    }

    // 2. Explicit opt-in via GSKILLS_STRUCTURAL_DISAMBIGUATOR=on vetoes on openclaw, claude-code, AND codex with explain & block_parity
    for (const harness of ['openclaw', 'claude-code', 'codex']) {
      const optIn = await resolveSkills(
        { message: homonymQuery, harness, top_k: 5 },
        { runtime: rt, catalogs: ['c'], offline: true, env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on' }, explainTarget: 'cantilever-load-calc' },
      );
      assert.deepEqual(optIn.output.suggestions, [], `GSKILLS_STRUCTURAL_DISAMBIGUATOR=on must veto weak homonym on ${harness}`);
      assert.equal(optIn.output.block, '');
      assert.equal(optIn.output.block_reason, 'domain_abstained');
      assert.equal(optIn.output.no_skill_reason, 'domain_abstained');
      assert.ok(optIn.output.vetoes?.some(v => v.id === 'cantilever-load-calc' && v.reason === 'structural_weak_support'));
      assert.equal(optIn.explain?.veto?.reason, 'structural_weak_support');
    }

    // 3. Explicit programmatic option (structuralDisambiguator: true) also activates opt-in disambiguator
    const optInOption = await resolveSkills(
      { message: homonymQuery, harness: 'openclaw', top_k: 5 },
      { runtime: rt, catalogs: ['c'], offline: true, env: {}, structuralDisambiguator: true },
    );
    assert.deepEqual(optInOption.output.suggestions, []);
    assert.equal(optInOption.output.block_reason, 'domain_abstained');

    // 4. Instant rollback via GSKILLS_APPLICABILITY_LAYER=off overrides both env=on and structuralDisambiguator: true
    const appOff = await resolveSkills(
      { message: homonymQuery, harness: 'openclaw', top_k: 5 },
      { runtime: rt, catalogs: ['c'], offline: true, structuralDisambiguator: true, env: { GSKILLS_APPLICABILITY_LAYER: 'off', GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on' } },
    );
    assert.ok(appOff.output.suggestions.some(s => s.id === 'cantilever-load-calc'));
    assert.equal(appOff.output.vetoes, undefined);

    // 5. Corroborated legitimate query keeps the skill even with opt-in ON
    const ocReal = await resolveSkills(
      { message: 'check cantilever wall bracket bending moment and anchor screw shear loads', harness: 'openclaw', top_k: 5 },
      { runtime: rt, catalogs: ['c'], offline: true, env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on' } },
    );
    assert.equal(ocReal.output.suggestions[0]?.id, 'cantilever-load-calc');

    // 6. Explicit mention ($cantilever-load-calc) is ALWAYS exempt even with opt-in ON
    const ocExplicit = await resolveSkills(
      { message: 'use $cantilever-load-calc for our spring championship basketball schedule', harness: 'openclaw', top_k: 5 },
      { runtime: rt, catalogs: ['c'], offline: true, env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on' } },
    );
    assert.equal(ocExplicit.output.suggestions[0]?.id, 'cantilever-load-calc');
    assert.equal(ocExplicit.output.suggestions[0]?.match_strength, 'named');

    // 7. Pure character n-gram compound-spacing query ("web hook") is exempt from lexical-posting veto even with opt-in ON
    const ocNgram = await resolveSkills(
      { message: 'web hook', harness: 'openclaw', top_k: 3 },
      { runtime: rt, catalogs: ['c'], offline: true, env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on' } },
    );
    assert.equal(ocNgram.output.suggestions[0]?.id, 'webhook');
    assert.equal(ocNgram.output.block_reason, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('structural disambiguator (opt-in): composed-child cleanup, zero optional-child resurrection, strict OptIn-ON ⊆ Default-OFF monotonicity, and block_parity', async () => {
  const root = tmpDir('gskills-struct-compose-');
  try {
    const skillsDir = path.join(root, 'skills');
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    writeSkill(
      skillsDir,
      'shared-helper',
      `name: shared-helper
description: Reference metrology handbook for laboratory calibration standards`,
      '# shared-helper\nMetrology standards.',
    );
    writeSkill(
      skillsDir,
      'weak-parent',
      `name: weak-parent
description: Compute aluminum enclosure bracket tolerances for CNC milling
composes:
  - skill: shared-helper
    mode: required`,
      '# weak-parent\nBracket tolerance check.',
    );
    writeSkill(
      skillsDir,
      'strong-parent',
      `name: strong-parent
description: Calculate basketball tournament seeding schedule and round robin matchups
triggers:
  - tournament seeding schedule
composes:
  - skill: weak-parent
    mode: optional`,
      '# strong-parent\nTournament seeding.',
    );
    addPaddingSkills(skillsDir, 45);

    const rt = makeRuntime(home);
    await buildSkillIndex({ catalog: 'c', dirs: [skillsDir] }, { runtime: rt });

    // Query strongly matches strong-parent and weakly collides with weak-parent ("bracket")
    const q = 'build a basketball tournament seeding schedule bracket for eight weekend teams';
    const baseRes = await resolveSkills(
      { message: q, harness: 'openclaw', top_k: 5 },
      { runtime: rt, catalogs: ['c'], offline: true, env: {} },
    );
    const optInRes = await resolveSkills(
      { message: q, harness: 'openclaw', top_k: 5 },
      { runtime: rt, catalogs: ['c'], offline: true, env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on' } },
    );

    assert.equal(optInRes.output.suggestions[0]?.id, 'strong-parent');
    // weak-parent must be vetoed AND must not resurrect as an optional child; orphaned shared-helper must also be absent
    assert.equal(optInRes.output.suggestions.some(s => s.id === 'weak-parent'), false, 'vetoed weak-parent must not appear or resurrect as optional child');
    assert.equal(optInRes.output.suggestions.some(s => s.id === 'shared-helper'), false, 'orphaned required child of vetoed parent must be dropped');
    assert.equal(optInRes.output.block.includes('weak-parent'), false, 'block must not mention dropped parent');
    assert.equal(optInRes.output.block.includes('shared-helper'), false, 'block must not mention dropped child');
    assert.ok(optInRes.output.block.includes('strong-parent'), 'block must preserve surviving parent');

    // Strict subsequence monotonicity: OptIn-ON ⊆ Default-OFF
    const baseIds = baseRes.output.suggestions.map(s => s.id);
    const optInIds = optInRes.output.suggestions.map(s => s.id);
    let bi = 0;
    for (const pid of optInIds) {
      while (bi < baseIds.length && baseIds[bi] !== pid) bi++;
      assert.ok(bi < baseIds.length, `expected ${pid} in strict subsequence of ${JSON.stringify(baseIds)}`);
      bi++;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('structural disambiguator: pickApplicabilityEnv allowlist, handle cache isolation, worker opt-in propagation, and OpenClaw deep-root invariance', async () => {
  // pickApplicabilityEnv forwards GSKILLS_STRUCTURAL_DISAMBIGUATOR while stripping secrets
  const sliced = pickApplicabilityEnv({
    GSKILLS_APPLICABILITY_LAYER: 'on',
    GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on',
    OPENAI_API_KEY: 'DUMMY_SECRET',
    ANTHROPIC_API_KEY: 'DUMMY_SECRET',
  });
  assert.deepEqual(sliced, {
    GSKILLS_APPLICABILITY_LAYER: 'on',
    GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on',
  });

  // Extract query groups collapses CamelCase subtokens into one parent word group
  const groups = extractStructuralQueryGroups('check ParseError and bracket');
  assert.equal(groups.length, 3);
  assert.ok(groups[1].stems.includes('parseerror'));
  assert.ok(groups[1].stems.includes('error'));
  assert.equal(isStructurallyWeakSupport({ match_strength: 'description' }, {
    ratio: 0.65, nQ: 0, nMeta: 0, nAny: 0, fullNameHit: false, bestMultiPhraseCov: 0,
    mSupCov: 0, mCov: 0, aCov: 0, aSupCov: 0, topMetaDf: 1, secondAnyIdfNorm: 0, fmSignals: 0, ngramSim: 0,
  }), false, 'zero-token queries (e.g. CJK/symbols) must never be falsely vetoed');

  const root = tmpDir('gskills-struct-env-');
  const shortSkills = path.join(root, 's');
  const deepSkills = path.join(root, 'deep-workspace-prefix-exceeding-eighty-characters-to-verify-openclaw-path-invariance', 'skills');
  const homeShort = path.join(root, 'hs');
  const homeDeep = path.join(root, 'hd');
  fs.mkdirSync(homeShort, { recursive: true });
  fs.mkdirSync(homeDeep, { recursive: true });

  const buildInto = (dir) => {
    writeSkill(
      dir,
      'cantilever-load-calc',
      'name: cantilever-load-calc\ndescription: Calculate cantilever wall bracket bending moment and screw shear reactions\ntriggers:\n  - cantilever wall bracket',
      '# cantilever-load-calc\nStructural bracket calculator.',
    );
    addPaddingSkills(dir, 48);
  };
  buildInto(shortSkills);
  buildInto(deepSkills);

  const workerDefault = createInprocResolverWorker({
    runtime: makeRuntime(homeShort),
    catalogs: ['c'],
    harness: 'openclaw',
    env: { OPENAI_API_KEY: 'DUMMY_SECRET' },
  });
  const workerOptIn = createInprocResolverWorker({
    runtime: makeRuntime(homeShort),
    catalogs: ['c'],
    harness: 'openclaw',
    env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on', OPENAI_API_KEY: 'DUMMY_SECRET' },
  });

  try {
    await buildSkillIndex({ catalog: 'c', dirs: [shortSkills] }, { runtime: makeRuntime(homeShort) });
    await buildSkillIndex({ catalog: 'c', dirs: [deepSkills] }, { runtime: makeRuntime(homeDeep) });

    const q = 'bracket predictions';

    // Warm handle switches cleanly between default OFF and GSKILLS_STRUCTURAL_DISAMBIGUATOR=on
    const handle = openCatalog(['c'], { runtime: makeRuntime(homeShort) });
    try {
      const hDef = await handle.resolve({ message: q, harness: 'openclaw', top_k: 5 }, { offline: true, env: {} });
      const hOn = await handle.resolve({ message: q, harness: 'openclaw', top_k: 5 }, { offline: true, env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on' } });
      assert.ok(hDef.output.suggestions.some(s => s.id === 'cantilever-load-calc'));
      assert.deepEqual(hOn.output.suggestions, []);
    } finally {
      handle.close();
    }

    // Worker stays default-OFF when unset and propagates GSKILLS_STRUCTURAL_DISAMBIGUATOR=on across env isolation boundary
    for (const worker of [workerDefault, workerOptIn]) {
      const ready = await worker.selfTest(q, { deadlineMs: 2000 });
      assert.equal(ready.ok, true);
    }
    const wDef = await workerDefault.resolve({ message: q, harness: 'openclaw', session_id: 'w-def' });
    const wOn = await workerOptIn.resolve({ message: q, harness: 'openclaw', session_id: 'w-on' });
    assert.equal(wDef.failedOpen, false);
    assert.equal(wOn.failedOpen, false);
    assert.ok(wDef.block.includes('cantilever-load-calc'), 'worker default-OFF must keep baseline suggestion');
    assert.equal(wOn.block, '', 'worker with GSKILLS_STRUCTURAL_DISAMBIGUATOR=on must veto weak homonym');

    // Deep-root (>80-char) invariance holds under both default-OFF and opt-in ON
    assert.ok(deepSkills.length > 80);
    for (const env of [{}, { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on' }]) {
      const rShort = await resolveSkills({ message: q, harness: 'openclaw', top_k: 5 }, { runtime: makeRuntime(homeShort), catalogs: ['c'], offline: true, env });
      const rDeep = await resolveSkills({ message: q, harness: 'openclaw', top_k: 5 }, { runtime: makeRuntime(homeDeep), catalogs: ['c'], offline: true, env });
      assert.deepEqual(rShort.output.suggestions.map(s => s.id), rDeep.output.suggestions.map(s => s.id));
      assert.equal(rShort.output.block_reason, rDeep.output.block_reason);
      assert.deepEqual(rShort.output.vetoes, rDeep.output.vetoes);
    }
  } finally {
    await workerDefault.close();
    await workerOptIn.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Round-1 review regression (opt-in): composition cleanup preserves required prerequisites of surviving optional branches (A -> opt B -> req C)', async () => {
  const root = tmpDir('gskills-struct-opt-closure-');
  try {
    const skillsDir = path.join(root, 'skills');
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    writeSkill(
      skillsDir,
      'prereq-c',
      `name: prereq-c
description: Mandatory verification protocol for cryptographic checksum signatures`,
      '# prereq-c\nVerification protocol.',
    );
    writeSkill(
      skillsDir,
      'opt-b',
      `name: opt-b
description: Optional telemetry exporter for structured JSON audit logs
composes:
  - skill: prereq-c
    mode: required`,
      '# opt-b\nOptional telemetry exporter.',
    );
    writeSkill(
      skillsDir,
      'root-a',
      `name: root-a
description: Orchestrate basketball tournament seeding schedule and round robin pairings
triggers:
  - tournament seeding schedule
composes:
  - skill: opt-b
    mode: optional`,
      '# root-a\nTournament seeding.',
    );
    writeSkill(
      skillsDir,
      'weak-d',
      `name: weak-d
description: Compute aluminum enclosure bracket tolerances for CNC sheet metal milling
triggers:
  - cantilever wall bracket`,
      '# weak-d\nBracket tolerances.',
    );
    addPaddingSkills(skillsDir, 45);

    const rt = makeRuntime(home);
    await buildSkillIndex({ catalog: 'c', dirs: [skillsDir] }, { runtime: rt });

    // Query strongly hits root-a (two corroborating terms) and weakly collides with weak-d ("bracket") inside the relative score window
    const q = 'build a basketball tournament seeding bracket for eight weekend teams';
    const baseRes = await resolveSkills(
      { message: q, harness: 'claude-code', top_k: 5 },
      { runtime: rt, catalogs: ['c'], offline: true, env: {} },
    );
    const optInRes = await resolveSkills(
      { message: q, harness: 'claude-code', top_k: 5 },
      { runtime: rt, catalogs: ['c'], offline: true, env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on' } },
    );

    // Baseline includes root-a, opt-b, prereq-c, and weak-d
    assert.ok(baseRes.output.suggestions.some(s => s.id === 'root-a'));
    assert.ok(baseRes.output.suggestions.some(s => s.id === 'opt-b'));
    assert.ok(baseRes.output.suggestions.some(s => s.id === 'prereq-c'));
    assert.ok(baseRes.output.suggestions.some(s => s.id === 'weak-d'));

    // Opt-in prunes weak-d while keeping root-a, opt-b, AND opt-b's required prerequisite prereq-c intact
    assert.equal(optInRes.output.suggestions.some(s => s.id === 'weak-d'), false, 'weak-d must be pruned');
    assert.ok(optInRes.output.suggestions.some(s => s.id === 'root-a'), 'surviving root-a must stay');
    assert.ok(optInRes.output.suggestions.some(s => s.id === 'opt-b'), 'surviving optional child opt-b must stay');
    const cSug = optInRes.output.suggestions.find(s => s.id === 'prereq-c');
    assert.ok(cSug, 'required prerequisite prereq-c of surviving opt-b must NOT be discarded');
    assert.equal(cSug.compose_mode, 'required');
    assert.deepEqual(cSug.composed_for, ['opt-b']);
    assert.ok(optInRes.output.block.includes('prereq-c'), 'rendered block must preserve prereq-c');
    assert.ok(
      optInRes.output.block.includes('Load required composed skills alongside their parent before acting.'),
      'rendered block must preserve required-load instruction',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Round-1 review regression (opt-in): pruning a candidate never newly activates continuity or resurrects an unselected prior task', async () => {
  const root = tmpDir('gskills-struct-cont-');
  try {
    const skillsDir = path.join(root, 'skills');
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    writeSkill(
      skillsDir,
      'prior-task-a',
      `name: prior-task-a
description: Inspect remote cloud infrastructure deployment health and rollout status
triggers:
  - deployment rollout health`,
      '# prior-task-a\nDeployment rollout inspection.',
    );
    writeSkill(
      skillsDir,
      'bracket-calc-b',
      `name: bracket-calc-b
description: Aluminum bracket milling tolerances
triggers:
  - bracket tolerances`,
      '# bracket-calc-b\nAluminum bracket milling.',
    );
    addPaddingSkills(skillsDir, 45);

    const rt = makeRuntime(home);
    await buildSkillIndex({ catalog: 'c', dirs: [skillsDir] }, { runtime: rt });

    // Seed two identical sessions (one for default-OFF, one for opt-in ON) with active task prior-task-a
    for (const sid of ['s-base', 's-optin']) {
      const t1 = await resolveSkills(
        { message: 'check deployment rollout health on staging', harness: 'openclaw', session_id: sid, actor_id: 'owner-1', top_k: 5 },
        { runtime: rt, catalogs: ['c'], offline: true, env: {} },
      );
      assert.equal(t1.output.suggestions[0]?.id, 'prior-task-a');
      t1.commit();
    }

    // Turn 2: same-actor anaphoric follow-up where partial name/trigger word ("bracket") weakly matches bracket-calc-b (ratio < 1.0)
    // Default-OFF selects bracket-calc-b (strong match_strength='name'|'triggers' prevents continuity for prior-task-a)
    const turn2Msg = 'continue that basketball tournament bracket';
    const baseT2 = await resolveSkills(
      { message: turn2Msg, harness: 'openclaw', session_id: 's-base', actor_id: 'owner-1', top_k: 5 },
      { runtime: rt, catalogs: ['c'], offline: true, env: {} },
    );
    const optInT2 = await resolveSkills(
      { message: turn2Msg, harness: 'openclaw', session_id: 's-optin', actor_id: 'owner-1', top_k: 5 },
      { runtime: rt, catalogs: ['c'], offline: true, env: { GSKILLS_STRUCTURAL_DISAMBIGUATOR: 'on' } },
    );

    assert.equal(baseT2.output.suggestions[0]?.id, 'bracket-calc-b', 'baseline turn 2 must select bracket-calc-b');
    assert.equal(baseT2.output.suggestions.some(s => s.id === 'prior-task-a'), false, 'baseline turn 2 must NOT select prior-task-a');

    // Opt-in prunes bracket-calc-b and MUST abstain (strict subsequence of baseline) instead of resurrecting prior-task-a via continuity
    assert.deepEqual(
      optInT2.output.suggestions.map(s => s.id),
      [],
      `opt-in must abstain rather than resurrect prior-task-a, got ${JSON.stringify(optInT2.output.suggestions.map(s => s.id))}`,
    );
    assert.equal(optInT2.output.block, '');
    assert.notEqual(optInT2.output.active_task?.reason, 'contextual_followup');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
