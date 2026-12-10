import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  buildSkillIndex,
  catalogStatus,
  INDEX_COMPATIBILITY_DOCS,
  openCatalog,
  RANKER_VERSION,
  resolveSkills,
  SUPPORTED_READ_RANKER_VERSIONS,
} from '@gskills/core/resolver';
import { encodeIndex, IndexReader } from '@gskills/core/resolver/index-format';
import { runSkillResolverLane } from '@gskills/core/hook-lane';
import {
  __setEmbedTransportForTests,
  __setPickerTransportForTests,
  __setVectorFloorForTests,
} from '@gskills/core/testing';
import {
  buildDocNgramBuckets,
  emitNgramBuckets,
  fnv1aUtf8CodePoints,
  MAX_NGRAM_TEXT_CHARS,
  NGRAM_BETA,
  NGRAM_BUCKETS,
  NGRAM_FLOOR,
  ngramBucketIdf,
  ngramSkillText,
  sliceCodePoints,
} from '../dist/resolver/ngram.js';
import { maxIdf, rankIndex } from '../dist/resolver/rank.js';
import { ResolverError } from '../dist/resolver/errors.js';
import { runtime } from './runtime.mjs';

/** Build a genuine v3 binary index + receipt by stripping additive v4 n-gram sections from a freshly built v4 catalog. */
function convertCatalogToV3(stateRoot, catalogName, { ownerPrefix = 'gskills', bodyWeight = 0.35 } = {}) {
  const catDir = join(stateRoot, 'skill-index', catalogName);
  const raw = readFileSync(join(catDir, 'index.bin'));
  const hLen = raw.readUInt32LE(8);
  const hdr = JSON.parse(raw.subarray(44, 44 + hLen).toString('utf8'));
  const oldBase = (44 + hLen + 7) & ~7;
  const v3End = hdr.sections.ngramOff[0];
  const body = raw.subarray(oldBase, v3End);
  hdr.ranker.version = 3;
  hdr.ranker.params.w.body = bodyWeight;
  delete hdr.n_ngram_postings;
  for (const k of ['ngramOff', 'ngramDoc', 'ngramTf', 'ngramNorm']) delete hdr.sections[k];

  const shift = (base) => {
    const out = { ...hdr, sections: {} };
    for (const [k, [off, len]] of Object.entries(hdr.sections)) out.sections[k] = [off - oldBase + base, len];
    return out;
  };
  let hBytes = Buffer.from(JSON.stringify(shift(oldBase)));
  let newBase = (44 + hBytes.length + 7) & ~7;
  for (let i = 0; i < 4; i++) {
    hBytes = Buffer.from(JSON.stringify(shift(newBase)));
    const nextBase = (44 + hBytes.length + 7) & ~7;
    if (nextBase === newBase) break;
    newBase = nextBase;
  }
  const v3Bin = Buffer.alloc(newBase + body.length);
  raw.copy(v3Bin, 0, 0, 8);
  v3Bin.writeUInt32LE(hBytes.length, 8);
  createHash('sha256').update(hBytes).digest().copy(v3Bin, 12);
  hBytes.copy(v3Bin, 44);
  body.copy(v3Bin, newBase);
  writeFileSync(join(catDir, 'index.bin'), v3Bin);

  const rec = JSON.parse(readFileSync(join(catDir, 'receipt.json'), 'utf8'));
  rec.ranker.version = 3;
  rec.ranker.params.w.body = bodyWeight;
  rec.index.size = v3Bin.length;
  rec.index.index_hash = createHash('sha256').update(v3Bin).digest('hex');
  if (Array.isArray(rec.build?.rebuild_argv) && rec.build.rebuild_argv.length > 0) {
    rec.build.rebuild_argv[0] = ownerPrefix;
  }
  writeFileSync(join(catDir, 'receipt.json'), JSON.stringify(rec, null, 2));
  return { binPath: join(catDir, 'index.bin'), receipt: rec };
}

/** Patch header JSON in a v4 index.bin and recompute SHA-256 while preserving section bytes. */
function rewriteIndexHeader(binPath, mutateHeader) {
  const raw = readFileSync(binPath);
  const hLen = raw.readUInt32LE(8);
  const hdr = JSON.parse(raw.subarray(44, 44 + hLen).toString('utf8'));
  const oldBase = (44 + hLen + 7) & ~7;
  const body = raw.subarray(oldBase);
  mutateHeader(hdr, oldBase);
  const shift = (base) => {
    const out = structuredClone(hdr);
    if (out.sections) {
      for (const [k, span] of Object.entries(out.sections)) {
        if (Array.isArray(span) && typeof span[0] === 'number') {
          out.sections[k] = [span[0] - oldBase + base, span[1]];
        }
      }
    }
    return out;
  };
  let hBytes = Buffer.from(JSON.stringify(shift(oldBase)));
  let newBase = (44 + hBytes.length + 7) & ~7;
  for (let i = 0; i < 4; i++) {
    hBytes = Buffer.from(JSON.stringify(shift(newBase)));
    const nextBase = (44 + hBytes.length + 7) & ~7;
    if (nextBase === newBase) break;
    newBase = nextBase;
  }
  const out = Buffer.alloc(newBase + body.length);
  raw.copy(out, 0, 0, 8);
  out.writeUInt32LE(hBytes.length, 8);
  createHash('sha256').update(hBytes).digest().copy(out, 12);
  hBytes.copy(out, 44);
  body.copy(out, newBase);
  writeFileSync(binPath, out);
  return out;
}

function makeHost(root, overrides = {}) {
  return {
    ...runtime(root),
    hostId: 'gskills',
    hostVersion: '1.1.0',
    rebuildCommandPrefix: ['gskills'],
    allowedRebuildPrefixes: ['gskills'],
    ...overrides,
  };
}

function writeSkillJson(dir, name, list) {
  const p = join(dir, name + '.json');
  writeFileSync(p, JSON.stringify(list));
  return p;
}

test('ngram.ts: FNV-1a determinism, surrogate-safe 32768 cap, NFKC, field priority, stopwords, and compound joins', () => {
  assert.equal(RANKER_VERSION, 4);
  assert.deepEqual([...SUPPORTED_READ_RANKER_VERSIONS], [3, 4]);
  assert.equal(NGRAM_BUCKETS, 4096);
  assert.equal(NGRAM_BETA, 2.0);
  assert.equal(NGRAM_FLOOR, 0.15);
  assert.equal(MAX_NGRAM_TEXT_CHARS, 32_768);

  // Exact UTF-8 FNV-1a matching TextEncoder
  const sample = 'web_hook🚀';
  const cps = [...sample].map(ch => ch.codePointAt(0));
  const utf8 = new TextEncoder().encode(sample);
  let ref = 0x811c9dc5;
  for (const byte of utf8) ref = Math.imul(ref ^ byte, 0x01000193) >>> 0;
  assert.equal(fnv1aUtf8CodePoints(cps, 0, cps.length), ref);

  // Surrogate-safe 32,768 code-point truncation (emoji straddling boundary never bisected)
  const prefix = 'a'.repeat(32_767);
  const withEmoji = prefix + '🚀' + 'tail';
  const sliced = sliceCodePoints(withEmoji, MAX_NGRAM_TEXT_CHARS);
  assert.equal(sliced.truncated, true);
  assert.equal([...sliced.text].length, 32_768);
  assert.equal(sliced.text.endsWith('🚀'), true);
  // Check zero lone surrogates
  for (let i = 0; i < sliced.text.length; i++) {
    const cu = sliced.text.charCodeAt(i);
    if (cu >= 0xd800 && cu <= 0xdbff) {
      const next = sliced.text.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, 'lone high surrogate detected');
      i++;
    } else {
      assert.ok(cu < 0xdc00 || cu > 0xdfff, 'lone low surrogate detected');
    }
  }

  // NFKC normalization: ligature & fullwidth match ASCII buckets identically
  const collect = (s) => { const m = new Map(); emitNgramBuckets(s, b => m.set(b, (m.get(b) ?? 0) + 1)); return m; };
  assert.deepEqual(collect('ﬁle ＰＤＦ'), collect('file pdf'));

  // Stopword-only query emits zero n-grams
  assert.equal(collect('the and for with to of in on a an is').size, 0);

  // Compound adjacent-word join bridges "web hook" <-> "webhook" and "screen shot" <-> "screenshot"
  const webHook = collect('web hook');
  const webhook = collect('webhook');
  let shared = 0;
  for (const b of webHook.keys()) if (webhook.has(b)) shared++;
  assert.ok(shared >= 6, 'expected adjacent-word join buckets shared between "web hook" and "webhook", got ' + shared);

  // Field priority order: name -> triggers -> routing -> description -> whenToUse (never body)
  const longDesc = 'descword '.repeat(5000); // > 32,768 chars
  const st = ngramSkillText({
    name: 'alpha-skill',
    triggers: ['trig-alpha'],
    routing: ['route-beta'],
    description: longDesc,
    whenToUse: 'whentouse-tail',
  });
  assert.equal(st.truncated, true);
  assert.ok(st.text.startsWith('alpha-skill trig-alpha route-beta '));
  assert.ok(!st.text.includes('whentouse-tail'));

  // Bucket IDF strictly positive even at N=1, bdf=1 and bdf=0
  assert.ok(ngramBucketIdf(1, 1) > 0);
  assert.ok(ngramBucketIdf(0, 10) > ngramBucketIdf(1, 10));
  assert.ok(ngramBucketIdf(1, 10) > ngramBucketIdf(5, 10));

  // buildDocNgramBuckets saturates Uint16 and computes finite norm
  const counts = new Uint16Array(NGRAM_BUCKETS);
  const touched = new Uint32Array(NGRAM_BUCKETS);
  const built = buildDocNgramBuckets('transcribe audio memo', counts, touched);
  assert.ok(built.count > 0 && Number.isFinite(built.norm) && built.norm > 0);
});

test('dual-read v3|v4 + linked-profile safety + standalone auto-upgrade + bounded retry cooldown', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rv4-dual-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const linkedRoot = join(root, 'linked');
  const standaloneRoot = join(root, 'standalone');
  const userJson = writeSkillJson(root, 'user', [
    { id: 'pdf-maker', name: 'pdf-maker', description: 'Render markdown documents to PDF files', triggers: ['make a pdf document'], body: 'PDF generation guide.' },
    { id: 'qr-gen', name: 'qr-gen', description: 'Create QR codes for URLs', triggers: ['generate qr code'], body: 'QR code tool.' },
  ]);
  const projJson = writeSkillJson(root, 'proj', [
    { id: 'proj-migrate', name: 'proj-migrate', description: 'Database migration checklist for this repo', triggers: ['run database migration'], body: 'Run migrations safely.' },
  ]);

  // Build v4 then convert both catalogs to GBrain-owned v3 in linkedRoot
  const gbrainBuildHost = makeHost(linkedRoot, { hostId: 'gbrain', rebuildCommandPrefix: ['gbrain'], allowedRebuildPrefixes: ['gbrain'] });
  await buildSkillIndex({ catalog: 'codex-user', fromJson: userJson, harness: 'codex' }, { runtime: gbrainBuildHost, env: {} });
  await buildSkillIndex({ catalog: 'proj', fromJson: projJson, scope: 'project', harness: 'codex' }, { runtime: gbrainBuildHost, env: {} });
  convertCatalogToV3(linkedRoot, 'codex-user', { ownerPrefix: 'gbrain' });
  convertCatalogToV3(linkedRoot, 'proj', { ownerPrefix: 'gbrain' });

  // 1. Linked gskills host (allowedRebuildPrefixes: ['gskills']) reading GBrain-owned v3 indexes:
  //    routes cleanly on v3, zero blackout, zero stale.stamp, zero spawn, global score-sorted merge!
  const linkedHost = makeHost(linkedRoot);
  const linkedRes = await resolveSkills(
    { message: 'make a pdf document', harness: 'codex' },
    { runtime: linkedHost, catalogs: ['proj', 'codex-user'], offline: true, env: {} },
  );
  assert.equal(linkedRes.output.no_skill, false);
  assert.equal(linkedRes.output.ranker.version, 3);
  assert.equal(linkedRes.output.suggestions[0].id, 'pdf-maker'); // global score-sorted merge beats proj even when proj is listed first
  assert.equal(linkedRes.output.meta.index_stale, false);
  assert.equal(existsSync(join(linkedRoot, 'skill-index', 'codex-user', 'stale.stamp')), false);
  assert.equal(existsSync(join(linkedRoot, 'skill-index', 'proj', 'stale.stamp')), false);

  // Linked hook-lane turn with no spawn adapter never errors or touches GBrain indexes
  writeFileSync(linkedHost.paths.configFile, JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['codex'] } } }));
  let linkedOut = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: linkedHost,
    stdin: Readable.from([JSON.stringify({ prompt: 'make a pdf document', cwd: root, session_id: 'linked-s1' })]),
    write: async (chunk) => { linkedOut += String(chunk); },
    exit: () => {},
    env: { GBRAIN_TEST_SKILL_LANE_START_MS: '5000' },
    deadlineMs: 5_000,
  });
  assert.ok(linkedOut.includes('pdf-maker'), 'linked hook-lane must serve v3 immediately, got: ' + linkedOut);
  assert.equal(existsSync(join(linkedRoot, 'skill-index', 'codex-user', 'stale.stamp')), false);

  // 2. Standalone v3 catalog: catalogStatus reports stale_reason = 'ranker_changed', fresh = false;
  //    hook-lane serves Turn 1 immediately on v3 AND spawns background v4 rebuild when auto_rebuild=true;
  //    retry is bounded by REBUILD_RETRY_COOLDOWN_MS = 60_000; auto_rebuild=false does not spawn.
  const standHost = makeHost(standaloneRoot);
  await buildSkillIndex({ catalog: 'codex-user', fromJson: userJson, harness: 'codex' }, { runtime: standHost, env: {} });
  convertCatalogToV3(standaloneRoot, 'codex-user', { ownerPrefix: 'gskills' });

  const st = await catalogStatus('codex-user', { runtime: standHost, env: {} });
  assert.equal(st.fresh, false);
  assert.equal(st.stale_reason, 'ranker_changed');

  // With auto_rebuild: false -> serves v3 cleanly and spawns 0 rebuilds
  writeFileSync(standHost.paths.configFile, JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['codex'], auto_rebuild: false } } }));
  const spawnedOff = [];
  let outOff = '';
  await runSkillResolverLane('user-prompt', 'codex', {
    runtime: standHost,
    stdin: Readable.from([JSON.stringify({ prompt: 'make a pdf document', cwd: root, session_id: 'stand-off' })]),
    write: async (chunk) => { outOff += String(chunk); },
    exit: () => {},
    env: { GBRAIN_TEST_SKILL_LANE_START_MS: '5000' },
    deadlineMs: 5_000,
    adapters: { spawn: { spawnDetached(argv) { spawnedOff.push(argv); return true; } } },
  });
  assert.ok(outOff.includes('pdf-maker'), 'auto_rebuild=false must still serve v3');
  assert.equal(spawnedOff.length, 0);

  // With auto_rebuild: true -> Turn 1 serves v3 immediately AND spawns rebuild;
  // Turn 2 within 60s cooldown does NOT re-spawn; Turn 3 after 60s retries cleanly!
  writeFileSync(standHost.paths.configFile, JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['codex'], auto_rebuild: true } } }));
  const spawned = [];
  let seq = 0;
  const runStandaloneTurn = async () => {
    seq++;
    let out = '';
    await runSkillResolverLane('user-prompt', 'codex', {
      runtime: standHost,
      stdin: Readable.from([JSON.stringify({ prompt: 'make a pdf document', cwd: root, session_id: 'stand-s' + seq })]),
      write: async (chunk) => { out += String(chunk); },
      exit: () => {},
      env: { GBRAIN_TEST_SKILL_LANE_START_MS: '5000' },
      deadlineMs: 5_000,
      adapters: { spawn: { spawnDetached(argv) { spawned.push(argv); return true; } } },
    });
    assert.ok(out.includes('pdf-maker'), 'standalone turn ' + seq + ' must complete without timing out');
    return out;
  };
  const turn1 = await runStandaloneTurn();
  assert.ok(turn1.includes('pdf-maker'), 'Turn 1 must serve immediately from v3 index');
  assert.equal(spawned.length, 1, 'Turn 1 must schedule background v4 upgrade');
  await runStandaloneTurn(); // immediate retry inside 60s cooldown
  assert.equal(spawned.length, 1, 'must not respawn inside 60s cooldown');
  // Age the cooldown stamp past 60s (simulating interrupted rebuild after cooldown expiry)
  const logsPath = join(standaloneRoot, 'skill-index', 'logs');
  const past = new Date(Date.now() - 65_000);
  for (const f of readdirSync(logsPath)) {
    if (f.startsWith('spawn-')) utimesSync(join(logsPath, f), past, past);
  }
  await runStandaloneTurn();
  assert.equal(spawned.length, 2, 'must retry interrupted v4 upgrade after 60s cooldown');

  // Attempt 3 succeeds after aging cooldown, then Attempt 4 is capped (MAX_REBUILD_ATTEMPTS = 3) for the same generation!
  for (const f of readdirSync(logsPath)) if (f.startsWith('spawn-')) utimesSync(join(logsPath, f), past, past);
  await runStandaloneTurn();
  assert.equal(spawned.length, 3, 'attempt 3 allowed after cooldown');

  for (const f of readdirSync(logsPath)) if (f.startsWith('spawn-')) utimesSync(join(logsPath, f), past, past);
  await runStandaloneTurn();
  assert.equal(spawned.length, 3, 'attempt 4 must be blocked by per-generation MAX_REBUILD_ATTEMPTS=3 cap');

  // Even after aging 2 hours, the same unchanged broken generation remains capped (zero runaway paid rebuild loops)
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  for (const f of readdirSync(logsPath)) if (f.startsWith('spawn-')) utimesSync(join(logsPath, f), twoHoursAgo, twoHoursAgo);
  await runStandaloneTurn();
  assert.equal(spawned.length, 3, 'unchanged broken generation must stay capped past 1h');

  // Changing the receipt generation (new index_hash) resets the retry cap cleanly
  const recPath = join(standaloneRoot, 'skill-index', 'codex-user', 'receipt.json');
  const recMut = JSON.parse(readFileSync(recPath, 'utf8'));
  recMut.index.index_hash = '0'.repeat(64);
  writeFileSync(recPath, JSON.stringify(recMut, null, 2));
  await runStandaloneTurn();
  assert.equal(spawned.length, 4, 'new catalog generation must reset per-generation retry cap');
});

test('corpus-wide IDF & project-only turns: blocks common grazing words while letting rare project-only terms pass and keeping evalPhrase coverage in [0,1]', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rv4-idf-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = makeHost(root);

  // Build 120 user skills (40 mentioning common word "workflow" and "notes"), 40 plugin skills, and 6 project skills
  const userSkills = [];
  for (let i = 0; i < 120; i++) {
    const common = i < 45 ? ' workflow notes review' : '';
    userSkills.push({
      id: 'user-skill-' + String(i).padStart(3, '0'),
      name: 'user-skill-' + String(i).padStart(3, '0'),
      description: 'General domain helper number ' + i + common,
      triggers: i === 0 ? ['special alpha launch checklist'] : ['helper task ' + i],
      body: 'Standard instructions for helper ' + i + common,
    });
  }
  const pluginSkills = [];
  for (let i = 0; i < 40; i++) {
    pluginSkills.push({
      id: 'plug-skill-' + String(i).padStart(2, '0'),
      name: 'plug-skill-' + String(i).padStart(2, '0'),
      description: 'Plugin helper ' + i + (i < 15 ? ' workflow notes' : ''),
      triggers: ['plugin action ' + i],
      body: 'Plugin body ' + i,
    });
  }
  const projectSkills = [
    { id: 'proj-grazer', name: 'proj-grazer', description: 'Project workflow notes helper', triggers: ['review notes'], body: 'Project workflow notes.' },
    { id: 'proj-unique', name: 'proj-unique', description: 'Deploy xylophone ledger schema', triggers: ['xylophone ledger migration'], body: 'Unique project-only xylophone ledger procedure.' },
    { id: 'proj-3', name: 'proj-3', description: 'Project helper three', body: 'Three.' },
    { id: 'proj-4', name: 'proj-4', description: 'Project helper four', body: 'Four.' },
    { id: 'proj-5', name: 'proj-5', description: 'Project helper five', body: 'Five.' },
    { id: 'proj-6', name: 'proj-6', description: 'Project helper six', body: 'Six.' },
  ];

  await buildSkillIndex({ catalog: 'user', fromJson: writeSkillJson(root, 'u', userSkills), harness: 'codex' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'plug', fromJson: writeSkillJson(root, 'p', pluginSkills), harness: 'codex' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'proj', fromJson: writeSkillJson(root, 'r', projectSkills), scope: 'project', harness: 'codex' }, { runtime: host, env: {} });

  // (a) Common grazing word "workflow" alone is blocked below top_gate=0.60 across 166 skills
  const graze = await resolveSkills(
    { message: 'workflow', harness: 'codex', top_gate: 0.6 },
    { runtime: host, catalogs: ['user', 'plug', 'proj'], offline: true, env: {} },
  );
  assert.equal(graze.output.block, '');
  assert.equal(graze.output.block_reason, 'weak_top_match');

  // (b) Strong match on a rare project-only term passes top_gate=0.60 cleanly even with 0 matches in user/plug
  const rareProj = await resolveSkills(
    { message: 'run the xylophone ledger migration', harness: 'codex', top_gate: 0.6 },
    { runtime: host, catalogs: ['user', 'plug', 'proj'], offline: true, env: {} },
  );
  assert.equal(rareProj.output.no_skill, false);
  assert.equal(rareProj.output.suggestions[0].id, 'proj-unique');
  assert.ok(rareProj.output.block.length > 0);

  // (c) evalPhrase coverage ratio stays bounded in [0, 1] (single-catalog vs multi-catalog)
  const ixProj = IndexReader.open(join(root, 'skill-index', 'proj', 'index.bin'));
  const ixUser = IndexReader.open(join(root, 'skill-index', 'user', 'index.bin'));
  try {
    const corpus = {
      totalN: ixProj.n + ixUser.n,
      dfOf: (term) => {
        let d = 0;
        for (const ix of [ixProj, ixUser]) { const ti = ix.termIndex(term); if (ti >= 0) d += ix.df(ti); }
        return d;
      },
    };
    const rMulti = rankIndex(ixProj, 'xylophone ledger migration', () => {}, corpus);
    assert.ok(rMulti.ranked.length > 0);
    // Score on exact 3-term trigger phrase cannot exceed theoretical upper bound (no NaN/Infinity or >1 coverage blowup)
    const top = rMulti.ranked[0];
    assert.ok(Number.isFinite(top.bm25) && top.bm25 > 0 && top.bm25 < maxIdf(corpus.totalN) * 6);
    assert.ok(Number.isFinite(top.ratio) && top.ratio > 0.6);
  } finally {
    ixProj.close();
    ixUser.close();
  }
});

test('n-gram fallback, no_match guards, top_gate: 0, match_strength, and interleaved scratch non-aliasing', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rv4-ng-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = makeHost(root);

  const catA = writeSkillJson(root, 'catA', [
    { id: 'webhook-handler', name: 'webhook-handler', description: 'Configure webhook payload transforms', triggers: ['webhook transform'], body: 'Handles webhook payloads.' },
    { id: 'redline-tool', name: 'redline-tool', description: 'Compare legal agreements with redline markup', triggers: ['redline contract'], body: 'Redline diff.' },
    { id: 'alpha-explicit', name: 'alpha-explicit', description: 'Alpha helper', body: 'Alpha.' },
  ]);
  const catB = writeSkillJson(root, 'catB', [
    { id: 'screenshot-cap', name: 'screenshot-cap', description: 'Capture webpage screenshot images', triggers: ['webpage screenshot'], body: 'Screenshots.' },
  ]);
  await buildSkillIndex({ catalog: 'cat-a', fromJson: catA, harness: 'codex' }, { runtime: host, env: {} });
  await buildSkillIndex({ catalog: 'cat-b', fromJson: catB, harness: 'codex' }, { runtime: host, env: {} });

  // 1. N-gram-only compound/morphological turn ("web hook" vs "webhook", zero exact BM25 token hit)
  //    routes cleanly with match_strength: 'body' and 'ngram:' reason!
  const ngOnly = await resolveSkills(
    { message: 'web hook', harness: 'codex', top_gate: 0.2 },
    { runtime: host, catalogs: ['cat-a'], offline: true, explainTarget: 'webhook-handler', env: {} },
  );
  assert.equal(ngOnly.output.no_skill, false);
  assert.equal(ngOnly.output.suggestions[0].id, 'webhook-handler');
  assert.equal(ngOnly.output.suggestions[0].match_strength, 'body');
  assert.ok(ngOnly.output.suggestions[0].reason.includes('ngram:'));

  // 2. Weak sub-gate n-gram hit falls back to previous_user_message instead of returning no_match
  const prevFallback = await resolveSkills(
    {
      message: 'do the web thingy please',
      previous_user_message: 'configure webhook transform payload',
      harness: 'codex',
      top_gate: 0.6,
    },
    { runtime: host, catalogs: ['cat-a'], offline: true, env: {} },
  );
  assert.equal(prevFallback.output.no_skill, false);
  assert.equal(prevFallback.output.suggestions[0].id, 'webhook-handler');

  // 3. Pure stopword / true negative stays no_match
  const stopNeg = await resolveSkills(
    { message: 'the and for with to of', harness: 'codex', top_gate: 0.6 },
    { runtime: host, catalogs: ['cat-a'], offline: true, env: {} },
  );
  assert.equal(stopNeg.output.no_skill, true);
  assert.equal(stopNeg.output.no_skill_reason, 'no_match');
  assert.equal(stopNeg.output.suggestions.length, 0);

  // 4. Explicit skill mention survives even when no BM25/ngram term overlaps
  const explicitRes = await resolveSkills(
    { message: '/alpha-explicit', harness: 'codex', top_gate: 0.6 },
    { runtime: host, catalogs: ['cat-a'], offline: true, env: {} },
  );
  assert.equal(explicitRes.output.no_skill, false);
  assert.equal(explicitRes.output.suggestions[0].id, 'alpha-explicit');
  assert.equal(explicitRes.output.suggestions[0].match_strength, 'named');

  // 5. top_gate: 0 disables gate and admits low-score matches cleanly (not treated as falsy default!)
  const zeroGate = await resolveSkills(
    { message: 'web hook', harness: 'codex', top_gate: 0 },
    { runtime: host, catalogs: ['cat-a'], offline: true, env: {} },
  );
  assert.equal(zeroGate.output.no_skill, false);
  assert.equal(zeroGate.output.suggestions[0].id, 'webhook-handler');

  // 6. Interleaved multi-catalog rankIndex calls never alias scratch buffers
  const ixA = IndexReader.open(join(root, 'skill-index', 'cat-a', 'index.bin'));
  const ixB = IndexReader.open(join(root, 'skill-index', 'cat-b', 'index.bin'));
  try {
    const resA = rankIndex(ixA, 'web hook');
    const simBefore = resA.ranked[0].ngramSim;
    const simMapBefore = resA.ngramSimOf(resA.ranked[0].doc);
    assert.ok(simBefore > 0.15);
    assert.equal(simMapBefore, simBefore);
    // Run another catalog + query immediately overwriting module scratch buffers
    const resB = rankIndex(ixB, 'screen shot');
    assert.ok(resB.ranked[0].ngramSim > 0.15);
    // Verify resA's materialized values are completely untouched
    assert.equal(resA.ranked[0].ngramSim, simBefore);
    assert.equal(resA.ngramSimOf(resA.ranked[0].doc), simMapBefore);
  } finally {
    ixA.close();
    ixB.close();
  }
});

test('zero-copy in-mem vs pread parity, detached public arrays, lazy openMeta, corrupt v4 fixtures, empty-vector doc, and unsupported version errors', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rv4-io-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = makeHost(root);

  // Include a valid empty-vector skill (stopword-only name/description -> ngramNorm[d] === 0 with 0 postings!)
  // plus a skill with child references so refPostings is non-empty.
  const skillsDir = join(root, 'skills');
  mkdirSync(join(skillsDir, 'render-pdf', 'references'), { recursive: true });
  writeFileSync(
    join(skillsDir, 'render-pdf', 'SKILL.md'),
    ['---', 'name: render-pdf', 'description: Render markdown documents to PDF', 'triggers:', '  - render pdf file', '---', '# Render PDF', 'Body text about pdf rendering.'].join('\n'),
  );
  writeFileSync(
    join(skillsDir, 'render-pdf', 'references', 'layout.md'),
    ['---', 'description: Page layout margins and headers', '---', '# Layout', 'Configure margins and footers.'].join('\n'),
  );
  mkdirSync(join(skillsDir, 'the-and'), { recursive: true });
  writeFileSync(
    join(skillsDir, 'the-and', 'SKILL.md'),
    ['---', 'name: the-and', 'description: of to in for', '---', 'Body only text.'].join('\n'),
  );

  await buildSkillIndex({ catalog: 'docs', dirs: [skillsDir], harness: 'codex' }, { runtime: host, env: {} });
  const binPath = join(root, 'skill-index', 'docs', 'index.bin');

  // 1. Parameterized parity: in-mem (16 MiB) vs pread (inMemMaxBytes = 0)
  const memIx = IndexReader.open(binPath, undefined, ['gskills'], 16 * 1024 * 1024, 'docs');
  const preadIx = IndexReader.open(binPath, undefined, ['gskills'], 0, 'docs');
  try {
    assert.equal(memIx._isInMemory, true);
    assert.equal(preadIx._isInMemory, false);
    assert.deepEqual(memIx.fileDigest(), preadIx.fileDigest());

    // Valid empty-vector doc ("the-and") has ngramNorm === 0 and zero error!
    const emptyDoc = memIx.docOfId('the-and');
    assert.ok(emptyDoc >= 0);
    assert.equal(memIx.ngramNorm[emptyDoc], 0);

    const rMem = rankIndex(memIx, 'render pdf margins');
    const rPread = rankIndex(preadIx, 'render pdf margins');
    assert.deepEqual(rMem.ranked, rPread.ranked);

    // 2. Public posting arrays are detached: mutating them never corrupts subsequent reads or fileDigest()
    const digestBefore = memIx.fileDigest();
    const ti = memIx.termIndex('pdf');
    assert.ok(ti >= 0);
    const p1 = memIx.postings(ti);
    const origDoc0 = p1.docs[0];
    p1.docs[0] = 999999;
    p1.tfs[0] = 65535;
    assert.equal(memIx.postings(ti).docs[0], origDoc0);

    const ph1 = memIx.phrasePostings(ti);
    if (ph1.length > 0) {
      const origPh = ph1[0];
      ph1[0] = 999999;
      assert.equal(memIx.phrasePostings(ti)[0], origPh);
    }
    const rti = memIx.termIndex('margin');
    if (rti >= 0) {
      const rp1 = memIx.refPostings(rti);
      if (rp1.refs.length > 0) {
        const origRef = rp1.refs[0];
        rp1.refs[0] = 999999;
        assert.equal(memIx.refPostings(rti).refs[0], origRef);
      }
    }
    let nonEmptyBucket = -1;
    for (let b = 0; b < NGRAM_BUCKETS; b++) {
      if (memIx.ngramDf(b) > 0) { nonEmptyBucket = b; break; }
    }
    assert.ok(nonEmptyBucket >= 0);
    const ng1 = memIx.ngramPostings(nonEmptyBucket);
    const origNgDoc = ng1.docs[0];
    ng1.docs[0] = 999999;
    ng1.tfs[0] = 0;
    assert.equal(memIx.ngramPostings(nonEmptyBucket).docs[0], origNgDoc);
    assert.deepEqual(memIx.fileDigest(), digestBefore);
  } finally {
    memIx.close();
    preadIx.close();
  }

  // 3. Lazy openMeta() stays on fd + pread and reads only a small fraction of the file
  const metaIx = IndexReader.openMeta(binPath, undefined, ['gskills'], 'docs');
  try {
    assert.equal(metaIx._isInMemory, false);
    const m0 = metaIx.meta(0);
    assert.ok(m0.id);
    const totalSize = readFileSync(binPath).length;
    assert.ok(metaIx._diskBytesRead < totalSize, `openMeta read ${metaIx._diskBytesRead} >= full file ${totalSize}`);
  } finally {
    metaIx.close();
  }

  // Helper to assert corrupt error on BOTH in-mem and pread paths
  const assertCorrupt = (mutatedPath, label, fn = (ix) => { for (let b = 0; b < NGRAM_BUCKETS; b++) ix.ngramPostings(b); }) => {
    for (const limit of [16 * 1024 * 1024, 0]) {
      assert.throws(
        () => {
          const ix = IndexReader.open(mutatedPath, undefined, ['gskills'], limit, 'docs');
          try { fn(ix); } finally { ix.close(); }
        },
        (e) => {
          assert.ok(e instanceof ResolverError, label + ': expected ResolverError');
          assert.equal(e.code, 'skill_index_incompatible', label);
          assert.equal(e.context?.reason, 'corrupt', label + ' (limit=' + limit + ')');
          return true;
        },
        label + ' (limit=' + limit + ')',
      );
    }
  };

  const copyBin = (tag) => {
    const p = join(root, 'corrupt-' + tag + '.bin');
    writeFileSync(p, readFileSync(binPath));
    return p;
  };

  // Corrupt (a): bad magic
  {
    const p = copyBin('magic');
    const buf = readFileSync(p);
    buf[0] = 0x00;
    writeFileSync(p, buf);
    assertCorrupt(p, 'bad magic');
  }
  // Corrupt (b): truncated file
  {
    const p = copyBin('trunc');
    const buf = readFileSync(p);
    writeFileSync(p, buf.subarray(0, buf.length - 12));
    assertCorrupt(p, 'truncated');
  }
  // Corrupt (c): header SHA-256 mismatch
  {
    const p = copyBin('sha');
    const buf = readFileSync(p);
    buf[12] ^= 0xff;
    writeFileSync(p, buf);
    assertCorrupt(p, 'header sha');
  }
  // Corrupt (d): misaligned metaOff even in openMeta!
  {
    const p = copyBin('meta-align');
    rewriteIndexHeader(p, (h) => { h.sections.metaOff = [h.sections.metaOff[0] + 1, h.sections.metaOff[1]]; });
    assert.throws(
      () => IndexReader.openMeta(p, undefined, ['gskills'], 'docs'),
      (e) => e instanceof ResolverError && e.code === 'skill_index_incompatible' && e.context?.reason === 'corrupt',
    );
  }
  // Corrupt (e): out-of-range section span
  {
    const p = copyBin('span');
    rewriteIndexHeader(p, (h) => { h.sections.ngramDoc = [h.sections.ngramDoc[0], h.sections.ngramDoc[1] + 4096]; });
    assertCorrupt(p, 'out-of-range span');
  }
  // Corrupt (f): doc >= n_skills in ngramDoc
  {
    const p = copyBin('doc-oob');
    const buf = readFileSync(p);
    const hdr = JSON.parse(buf.subarray(44, 44 + buf.readUInt32LE(8)).toString('utf8'));
    buf.writeUInt32LE(hdr.n_skills + 5, hdr.sections.ngramDoc[0]);
    writeFileSync(p, buf);
    assertCorrupt(p, 'doc >= n_skills');
  }
  // Corrupt (g): tf === 0 in ngramTf
  {
    const p = copyBin('tf-zero');
    const buf = readFileSync(p);
    const hdr = JSON.parse(buf.subarray(44, 44 + buf.readUInt32LE(8)).toString('utf8'));
    buf.writeUInt16LE(0, hdr.sections.ngramTf[0]);
    writeFileSync(p, buf);
    assertCorrupt(p, 'tf === 0');
  }
  // Corrupt (h): duplicate/unsorted doc in a bucket (build a 2-skill index sharing a bucket)
  {
    const twoDir = join(root, 'two-dup');
    const { bytes } = encodeIndex([
      { id: 'a', name: 'render-a', description: 'render pdf', triggers: [], routing: [], body: 'a' },
      { id: 'b', name: 'render-b', description: 'render pdf', triggers: [], routing: [], body: 'b' },
    ], 'D');
    const p = join(root, 'corrupt-dup-doc.bin');
    const buf = Buffer.from(bytes);
    const hdr = JSON.parse(buf.subarray(44, 44 + buf.readUInt32LE(8)).toString('utf8'));
    const offArr = new Uint32Array(buf.buffer, buf.byteOffset + hdr.sections.ngramOff[0], NGRAM_BUCKETS + 1);
    let b2 = -1;
    for (let b = 0; b < NGRAM_BUCKETS; b++) if (offArr[b + 1] - offArr[b] >= 2) { b2 = b; break; }
    assert.ok(b2 >= 0);
    const pos = hdr.sections.ngramDoc[0] + offArr[b2] * 4;
    buf.writeUInt32LE(0, pos);
    buf.writeUInt32LE(0, pos + 4); // duplicate doc 0!
    writeFileSync(p, buf);
    assertCorrupt(p, 'duplicate doc in bucket');
  }
  // Corrupt (i): posted doc with ngramNorm === 0 or NaN
  for (const [tag, val] of [['norm-zero', 0], ['norm-nan', Number.NaN]]) {
    const p = copyBin(tag);
    const buf = readFileSync(p);
    const hdr = JSON.parse(buf.subarray(44, 44 + buf.readUInt32LE(8)).toString('utf8'));
    const firstDoc = buf.readUInt32LE(hdr.sections.ngramDoc[0]);
    buf.writeFloatLE(val, hdr.sections.ngramNorm[0] + firstDoc * 4);
    writeFileSync(p, buf);
    assertCorrupt(p, tag);
  }

  // Unsupported versions (v2, v99) throw skill_index_incompatible with unsupported_version context & docs anchor
  for (const badVer of [2, 99]) {
    const p = copyBin('ver-' + badVer);
    rewriteIndexHeader(p, (h) => { h.ranker.version = badVer; });
    assert.throws(
      () => IndexReader.open(p, ['gskills', 'skills', 'index', 'build', '--catalog', 'docs'], ['gskills'], 16 * 1024 * 1024, 'docs'),
      (e) => {
        assert.ok(e instanceof ResolverError);
        assert.equal(e.code, 'skill_index_incompatible');
        assert.equal(e.context?.reason, 'unsupported_version');
        assert.equal(e.context?.found_version, badVer);
        assert.deepEqual(e.context?.supported_versions, [3, 4]);
        assert.equal(e.context?.catalog, 'docs');
        assert.equal(e.context?.docs, INDEX_COMPATIBILITY_DOCS);
        assert.ok(e.message.includes('gskills'));
        assert.ok(e.message.includes(INDEX_COMPATIBILITY_DOCS));
        return true;
      },
    );
  }
});

test('vector RRF consistency across 1 vs N catalogs and post-gate M3b guards', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rv4-rrf-'));
  t.after(() => {
    __setEmbedTransportForTests(null);
    __setVectorFloorForTests(null);
    __setPickerTransportForTests(null);
    rmSync(root, { recursive: true, force: true });
  });

  // 1. Additive global vector RRF: dual-rank-20 candidate beats vector-only rank-0 leader identically in 1 and 2 catalogs!
  //    Create 22 skills: s00..s19 match lexical query strongly, s20 ("dual-cand") matches lexical at rank 20
  //    AND vector at rank 1 (cos ~0.95); s21 ("vec-only") has 0 lexical overlap AND vector at rank 0 (cos 1.0).
  //    Additive RRF: dual-cand = 1/(60+20) + 1/(60+1) = 0.0125 + 0.01639 = 0.02889 > vec-only = 1/(60+0) = 0.01667!
  const allSkills = [];
  for (let i = 0; i < 20; i++) {
    allSkills.push({
      id: 'lex-' + String(i).padStart(2, '0'),
      name: 'lex-' + String(i).padStart(2, '0'),
      description: 'quantum widget calibration procedure ' + i,
      triggers: ['quantum widget calibration'],
      body: 'quantum widget calibration steps ' + i,
    });
  }
  allSkills.push({
    id: 'dual-cand',
    name: 'dual-cand',
    description: 'secondary calibration helper',
    triggers: [],
    body: 'calibration notes',
  });
  allSkills.push({
    id: 'vec-only',
    name: 'vec-only',
    description: 'completely unrelated semantic match',
    triggers: [],
    body: 'semantic vector leader',
  });

  const vecFor = (text, inputType) => {
    if (inputType === 'query') return [1, 0, 0, 0];
    if (text.includes('vec-only') || text.includes('semantic vector leader')) return [1, 0, 0, 0];
    if (text.includes('dual-cand') || text.includes('secondary calibration')) return [0.9, 0.43589, 0, 0];
    return [0, 0, 1, 0];
  };
  __setEmbedTransportForTests(async (req) => req.texts.map((t) => vecFor(t, req.inputType)));
  __setVectorFloorForTests(0.1);

  const singleRoot = join(root, 'single');
  const multiRoot = join(root, 'multi');
  mkdirSync(singleRoot, { recursive: true });
  mkdirSync(multiRoot, { recursive: true });
  const singleHost = makeHost(singleRoot);
  const multiHost = makeHost(multiRoot);
  writeFileSync(singleHost.paths.configFile, JSON.stringify({ embedding_model: 'openai:text-embedding-3-small' }));
  writeFileSync(multiHost.paths.configFile, JSON.stringify({ embedding_model: 'openai:text-embedding-3-small' }));

  const envWithKey = { OPENAI_API_KEY: 'test-key-not-real' };
  await buildSkillIndex({ catalog: 'one', fromJson: writeSkillJson(root, 'one', allSkills), harness: 'codex' }, { runtime: singleHost, env: envWithKey });
  await buildSkillIndex({ catalog: 'part-a', fromJson: writeSkillJson(root, 'part-a', allSkills.slice(0, 21)), harness: 'codex' }, { runtime: multiHost, env: envWithKey });
  await buildSkillIndex({ catalog: 'part-b', fromJson: writeSkillJson(root, 'part-b', [allSkills[21]]), harness: 'codex' }, { runtime: multiHost, env: envWithKey });
  await buildSkillIndex({
    catalog: 'part-proj',
    fromJson: writeSkillJson(root, 'part-proj', [{ id: 'proj-cal', name: 'proj-cal', description: 'quantum widget calibration for this repo', body: 'Repo calibration.' }]),
    scope: 'project',
    harness: 'codex',
  }, { runtime: multiHost, env: envWithKey });

  const q = { message: 'quantum widget calibration', harness: 'codex', top_k: 5, top_gate: 0.2 };
  const rSingle = await resolveSkills(q, { runtime: singleHost, catalogs: ['one'], offline: false, env: envWithKey });
  const rMulti = await resolveSkills(q, { runtime: multiHost, catalogs: ['part-a', 'part-b'], offline: false, env: envWithKey });
  const idsSingle = rSingle.output.suggestions.map(s => s.id);
  const idsMulti = rMulti.output.suggestions.map(s => s.id);
  assert.equal(idsSingle[0], 'dual-cand', 'single-catalog additive RRF must put dual-cand ahead of vec-only');
  assert.equal(idsMulti[0], 'dual-cand', 'multi-catalog additive RRF must put dual-cand ahead of vec-only');
  assert.ok(idsSingle.includes('vec-only') && idsMulti.includes('vec-only'), 'vec-only must appear in both single and multi vector RRF');
  assert.ok(idsSingle.indexOf('dual-cand') < idsSingle.indexOf('vec-only'));
  assert.ok(idsMulti.indexOf('dual-cand') < idsMulti.indexOf('vec-only'));

  // With vectors active, M3b project-scope boost is strictly skipped (dual-cand stays #1 ahead of proj-cal)
  const rVecProj = await resolveSkills(q, { runtime: multiHost, catalogs: ['part-a', 'part-b', 'part-proj'], offline: false, env: envWithKey });
  assert.equal(rVecProj.output.suggestions[0].id, 'dual-cand', 'M3b must not override vector-RRF ordering when vectors are active');

  // 2. Post-gate lexical-only M3b project boost:
  //    Origin-labeled project-skill fixture: user skill scores slightly higher lexically (e.g., ratio ~0.85),
  //    project skill scores >= 0.25 within top_k (e.g., ratio ~0.70) -> M3b promotes project skill to Top-1!
  __setEmbedTransportForTests(null);
  __setVectorFloorForTests(null);
  const m3bRoot = join(root, 'm3b');
  const m3bHost = makeHost(m3bRoot);
  const uSkills = [
    { id: 'user-deploy', name: 'user-deploy', description: 'Deploy service release', triggers: [], body: 'General deploy guide.' },
    { id: 'explicit-target', name: 'explicit-target', description: 'Unrelated explicit skill', body: 'Explicit.' },
    { id: 'filler-1', name: 'filler-1', description: 'Filler alpha', body: 'Alpha.' },
    { id: 'filler-2', name: 'filler-2', description: 'Filler beta', body: 'Beta.' },
    { id: 'filler-3', name: 'filler-3', description: 'Filler gamma', body: 'Gamma.' },
    { id: 'filler-4', name: 'filler-4', description: 'Filler delta', body: 'Delta.' },
  ];
  const pSkills = [
    { id: 'repo-deploy', name: 'repo-deploy', description: 'Deploy service release here', triggers: [], body: 'Repo specific deploy.' },
    { id: 'repo-p2', name: 'repo-p2', description: 'Project build helper', body: 'Build.' },
    { id: 'repo-p3', name: 'repo-p3', description: 'Project lint helper', body: 'Lint.' },
    { id: 'repo-p4', name: 'repo-p4', description: 'Project test helper', body: 'Test.' },
    { id: 'repo-p5', name: 'repo-p5', description: 'Project format helper', body: 'Format.' },
    { id: 'repo-p6', name: 'repo-p6', description: 'Project clean helper', body: 'Clean.' },
  ];
  await buildSkillIndex({ catalog: 'user', fromJson: writeSkillJson(root, 'm3b-u', uSkills), harness: 'codex' }, { runtime: m3bHost, env: {} });
  await buildSkillIndex({ catalog: 'proj', fromJson: writeSkillJson(root, 'm3b-p', pSkills), scope: 'project', harness: 'codex' }, { runtime: m3bHost, env: {} });

  // Confirm user-deploy beats repo-deploy on raw ratio before M3b, and M3b promotes repo-deploy to Top-1 post-gate
  const m3bOut = await resolveSkills(
    { message: 'deploy service release', harness: 'codex', top_gate: 0.6 },
    { runtime: m3bHost, catalogs: ['user', 'proj'], offline: true, env: {} },
  );
  assert.equal(m3bOut.output.no_skill, false);
  assert.equal(m3bOut.output.suggestions[0].id, 'repo-deploy', 'M3b must promote eligible project skill to Top-1 on lexical turn');
  assert.equal(m3bOut.output.suggestions[1].id, 'user-deploy');

  // Explicit mention MUST stay ahead of M3b-boosted project skill!
  const expOut = await resolveSkills(
    { message: '/explicit-target deploy service release', harness: 'codex', top_gate: 0.6 },
    { runtime: m3bHost, catalogs: ['user', 'proj'], offline: true, env: {} },
  );
  assert.equal(expOut.output.suggestions[0].id, 'explicit-target');
  assert.equal(expOut.output.suggestions[0].match_strength, 'named');
  assert.equal(expOut.output.suggestions[1].id, 'repo-deploy');

  // Non-project intent untouched (zero false boost)
  const nonProjOut = await resolveSkills(
    { message: 'filler alpha', harness: 'codex', top_gate: 0.6 },
    { runtime: m3bHost, catalogs: ['user', 'proj'], offline: true, env: {} },
  );
  assert.equal(nonProjOut.output.suggestions[0]?.id, 'filler-1');

  // Picker active skips M3b rerank (preserves picker's chosen order!)
  writeFileSync(m3bHost.paths.configFile, JSON.stringify({ skills: { resolver: { router: true, router_model: 'anthropic:claude-haiku-5-5' } } }));
  __setPickerTransportForTests(async () => ({
    text: JSON.stringify({ needed: true, skills: ['user-deploy', 'repo-deploy'] }),
    refused: false,
    usage: { input: 50, cacheRead: 0, cacheWrite: 0, output: 10 },
  }));
  const pickerOut = await resolveSkills(
    { message: 'deploy service release', harness: 'codex', top_gate: 0.6 },
    { runtime: m3bHost, catalogs: ['user', 'proj'], offline: false, router: true, env: { ANTHROPIC_API_KEY: 'test-key-not-real' } },
  );
  assert.equal(pickerOut.output.router?.answered_by, 'picker');
  assert.equal(pickerOut.output.suggestions[0].id, 'user-deploy', 'M3b must not override picker ordering');
});

test('IndexReader.df validates 1 <= df <= n, mixed v3+v4 corpora size ngramTotalN over v4 only, and incompatibleIndexError shell-quotes space paths', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rv4-hardening-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = makeHost(root);

  // 1. Damaged termDf (0 or > n_skills) throws corruptIndexError directly AND in multi-catalog resolveSkills
  const skillsA = [
    { id: 'alpha', name: 'alpha', description: 'Generate invoice spreadsheet report', triggers: ['invoice report'], body: 'Alpha.' },
    { id: 'beta', name: 'beta', description: 'Format markdown changelog notes', triggers: ['markdown notes'], body: 'Beta.' },
  ];
  await buildSkillIndex({ catalog: 'a', fromJson: writeSkillJson(root, 'a', skillsA), harness: 'codex' }, { runtime: host, env: {} });
  const aBin = join(host.paths.stateRoot, 'skill-index', 'a', 'index.bin');
  const origBytes = readFileSync(aBin);
  for (const [label, badDf] of [['df-zero', 0], ['df-overflow', 99]]) {
    const mut = Buffer.from(origBytes);
    const hdr = JSON.parse(mut.subarray(44, 44 + mut.readUInt32LE(8)).toString('utf8'));
    mut.writeUInt32LE(badDf, hdr.sections.termDf[0]);
    const p = join(root, label + '.bin');
    writeFileSync(p, mut);
    assert.throws(
      () => {
        const ix = IndexReader.open(p, undefined, ['gskills'], 16 * 1024 * 1024, 'a');
        try { ix.df(0); } finally { ix.close(); }
      },
      (e) => e instanceof ResolverError && e.code === 'skill_index_incompatible' && e.context?.reason === 'corrupt',
      label,
    );
  }

  // Corrupt termDf also caught via resolveSkills() multi-catalog corpus.dfOf
  const mutA = Buffer.from(origBytes);
  const hdrA = JSON.parse(mutA.subarray(44, 44 + mutA.readUInt32LE(8)).toString('utf8'));
  for (let i = 0; i < hdrA.n_terms; i++) mutA.writeUInt32LE(hdrA.n_skills + 10, hdrA.sections.termDf[0] + i * 4);
  writeFileSync(aBin, mutA);
  await assert.rejects(
    () => resolveSkills({ message: 'invoice report', harness: 'codex' }, { runtime: host, catalogs: ['a'], offline: true, env: {} }),
    (e) => e instanceof ResolverError && e.code === 'skill_index_incompatible' && e.context?.reason === 'corrupt',
  );
  writeFileSync(aBin, origBytes);

  // 2. Mixed v3 + v4 corpus: adding a large v3 catalog does not distort v4 ngramTotalN
  const v3Skills = Array.from({ length: 40 }, (_, i) => ({
    id: 'legacy-' + i,
    name: 'legacy-' + i,
    description: 'Unrelated legacy utility number ' + i,
    triggers: ['legacy task ' + i],
    body: 'Legacy body ' + i,
  }));
  await buildSkillIndex({ catalog: 'legacy-v3', fromJson: writeSkillJson(root, 'v3', v3Skills), harness: 'codex' }, { runtime: host, env: {} });
  convertCatalogToV3(host.paths.stateRoot, 'legacy-v3');

  const soloV4 = await resolveSkills(
    { message: 'invoicing spreadsheets', harness: 'codex', top_gate: 0 },
    { runtime: host, catalogs: ['a'], offline: true, env: {} },
  );
  const mixedV3V4 = await resolveSkills(
    { message: 'invoicing spreadsheets', harness: 'codex', top_gate: 0 },
    { runtime: host, catalogs: ['a', 'legacy-v3'], offline: true, env: {} },
  );
  assert.equal(soloV4.output.suggestions[0]?.id, 'alpha');
  assert.equal(mixedV3V4.output.suggestions[0]?.id, 'alpha');
  // Since legacy-v3 has no n-grams, ngramTotalN equals a.n (2) so v4 n-gram similarity is identical!
  const ixA = IndexReader.open(aBin);
  try {
    const rSolo = rankIndex(ixA, 'invoicing spreadsheets', () => {}, { totalN: 2, ngramTotalN: 2, dfOf: () => 1, ngramDfOf: (b) => ixA.ngramDf(b) });
    const rMixed = rankIndex(ixA, 'invoicing spreadsheets', () => {}, { totalN: 42, ngramTotalN: 2, dfOf: () => 1, ngramDfOf: (b) => ixA.ngramDf(b) });
    assert.equal(rMixed.ngramSimOf(0), rSolo.ngramSimOf(0));
  } finally {
    ixA.close();
  }

  // 3. Space-containing --dir path in fixArgv is shell-quoted in incompatibleIndexError message
  const badVerPath = join(root, 'bad-ver-space.bin');
  writeFileSync(badVerPath, origBytes);
  rewriteIndexHeader(badVerPath, (h) => { h.ranker.version = 2; });
  assert.throws(
    () => IndexReader.open(badVerPath, ['gskills', 'skills', 'index', 'build', '--catalog', 'a', '--dir', '/tmp/My Skills Folder'], ['gskills'], 16 * 1024 * 1024, 'a'),
    (e) => {
      assert.ok(e instanceof ResolverError);
      assert.ok(e.message.includes("'/tmp/My Skills Folder'"), 'expected shell-quoted path in message: ' + e.message);
      return true;
    },
  );

  // 4. Mid-publish v3->v4 swap (v4 index.bin alongside v3 receipt.json) refuses pinned expected_catalog_hash and reports opened binary ranker version
  const pubCatDir = join(host.paths.stateRoot, 'skill-index', 'a');
  const v4BinBytes = readFileSync(join(pubCatDir, 'index.bin'));
  const origRecStr = readFileSync(join(pubCatDir, 'receipt.json'), 'utf8');
  convertCatalogToV3(host.paths.stateRoot, 'a');
  const v3Rec = JSON.parse(readFileSync(join(pubCatDir, 'receipt.json'), 'utf8'));
  // Simulate v4 index.bin swapped in before receipt.json is replaced
  writeFileSync(join(pubCatDir, 'index.bin'), v4BinBytes);
  await assert.rejects(
    () => resolveSkills(
      { message: 'invoice report', harness: 'codex', expected_catalog_hash: v3Rec.catalog.catalog_hash },
      { runtime: host, catalogs: ['a'], offline: true, env: {} },
    ),
    (e) => e instanceof ResolverError && e.code === 'skill_catalog_mismatch',
  );
  const unpinnedPub = await resolveSkills(
    { message: 'invoice report', harness: 'codex' },
    { runtime: host, catalogs: ['a'], offline: true, env: {} },
  );
  assert.equal(unpinnedPub.output.ranker.version, 4);
  assert.equal(unpinnedPub.output.meta.index_stale, true);
  writeFileSync(join(pubCatDir, 'receipt.json'), origRecStr);
});

test('pre-v1.1.0 hardening: no-op rebuild generations reset retry cap, digest verification catches same-size tampering, and calibrated v4 gate blocks long noisy turns', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'core-v4-harden-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = makeHost(root);
  const skills = [
    {
      id: 'qr-maker',
      name: 'qr-maker',
      description: 'Generate scannable QR code PNG images from URLs',
      triggers: ['generate a qr code', 'create qr code png'],
      body: 'Use this skill to render QR code PNGs for links.',
    },
    {
      id: 'cron-guard',
      name: 'cron-guard',
      description: 'Audit crontab schedules so jobs never fire twice in local mode',
      triggers: ['audit crontab schedule', 'job firing twice'],
      body: 'Inspect cron schedules, local mode flags, use patterns, and double-firing triggers.',
    },
    ...Array.from({ length: 120 }, (_, i) => ({
      id: 'pad-skill-' + String(i).padStart(3, '0'),
      name: 'pad-skill-' + String(i).padStart(3, '0'),
      description: 'Specialized domain reference ' + i + ' for widgets' + (i < 8 ? ' in local mode' : ''),
      triggers: ['run widget task ' + i],
      body: 'Reference guide for widget procedure ' + i + (i < 16 ? ' using local mode settings.' : '.'),
    })),
  ];
  const skillsDir = join(root, 'skills');
  for (const s of skills) {
    const d = join(skillsDir, s.id);
    mkdirSync(d, { recursive: true });
    const trigs = s.triggers.map((x) => '  - ' + JSON.stringify(x)).join('\n');
    writeFileSync(join(d, 'SKILL.md'), '---\nname: ' + s.name + '\ndescription: ' + JSON.stringify(s.description) + '\ntriggers:\n' + trigs + '\n---\n' + s.body + '\n');
  }
  await buildSkillIndex({ catalog: 'codex-user', dirs: [skillsDir], harness: 'codex' }, { runtime: host, env: {} });
  writeFileSync(host.paths.configFile, JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['codex'], auto_rebuild: true } } }));

  // 1. Real no-op rebuilds (same index_hash, incremented receipt.build.generation & built_at) never exhaust MAX_REBUILD_ATTEMPTS
  const catDir = join(host.paths.stateRoot, 'skill-index', 'codex-user');
  const recPath = join(catDir, 'receipt.json');
  const stampPath = join(host.paths.stateRoot, 'skill-index', 'logs', 'spawn-codex-user.stamp');
  const firstHash = JSON.parse(readFileSync(recPath, 'utf8')).index.index_hash;
  const spawned = [];
  let seq = 0;
  const runStaleTurn = async () => {
    seq++;
    const out = [];
    await runSkillResolverLane('user-prompt', 'codex', {
      runtime: host,
      stdin: Readable.from([JSON.stringify({ prompt: 'generate a qr code', cwd: root, session_id: 's-gen-' + seq })]),
      write: async (s) => { out.push(s); },
      exit: () => {},
      env: { GBRAIN_TEST_SKILL_LANE_START_MS: '5000' },
      deadlineMs: 5_000,
      adapters: { spawn: { spawnDetached(argv) { spawned.push(argv); return true; } } },
    });
    assert.ok(out.join('').includes('qr-maker'), 'stale turn ' + seq + ' must complete without timing out');
    return out;
  };
  const touchQr = (bumpMs) => {
    const future = new Date(Date.now() + bumpMs);
    utimesSync(join(skillsDir, 'qr-maker', 'SKILL.md'), future, future);
  };
  for (let round = 1; round <= 4; round++) {
    // Perform an actual no-op rebuild (identical SKILL.md bytes -> identical index_hash, higher build.generation)
    if (round > 1) {
      await buildSkillIndex({ catalog: 'codex-user', dirs: [skillsDir], harness: 'codex' }, { runtime: host, env: {} });
      // Inside 60s cooldown, even a newer build generation must NOT spawn immediately
      rmSync(join(catDir, 'stat-check.stamp'), { force: true });
      touchQr(round * 10_000);
      await runStaleTurn();
      assert.equal(spawned.length, round - 1, 'cooldown must still suppress rebuilds inside 60s even after generation advances');
      const aged = new Date(Date.now() - 120_000);
      utimesSync(stampPath, aged, aged);
    } else {
      rmSync(join(catDir, 'stat-check.stamp'), { force: true });
      touchQr(round * 10_000);
    }
    const recNow = JSON.parse(readFileSync(recPath, 'utf8'));
    assert.equal(recNow.index.index_hash, firstHash, 'no-op rebuild keeps index_hash identical');
    assert.equal(recNow.build.generation, round, 'no-op rebuild increments build.generation');
    await runStaleTurn();
    assert.equal(spawned.length, round, 'successful no-op rebuild generation ' + round + ' must reset retry cap after cooldown');
  }
  // Same unchanged generation still caps at MAX_REBUILD_ATTEMPTS = 3 (1 prior + 2 retries)
  const baseCount = spawned.length;
  for (let attempt = 0; attempt < 4; attempt++) {
    rmSync(join(catDir, 'stat-check.stamp'), { force: true });
    if (existsSync(stampPath)) {
      const old = new Date(Date.now() - 120_000);
      utimesSync(stampPath, old, old);
    }
    await runStaleTurn();
  }
  assert.equal(spawned.length - baseCount, 2, 'unchanged generation must still cap at 3 total attempts (1 prior + 2 retries)');

  // 2. Same-size tamper in index.bin body (header digest intact) is caught by verifyDigest and by expected_catalog_hash
  const binPath = join(catDir, 'index.bin');
  const origBin = readFileSync(binPath);
  const origRecStr = readFileSync(recPath, 'utf8');
  const origRec = JSON.parse(origRecStr);
  const sameSizeMut = Buffer.from(origBin);
  sameSizeMut[sameSizeMut.length - 1] ^= 0xff;
  writeFileSync(binPath, sameSizeMut);

  await assert.rejects(
    () => resolveSkills(
      { message: 'generate a qr code png', harness: 'codex' },
      { runtime: host, catalogs: ['codex-user'], offline: true, verifyDigest: true, env: {} },
    ),
    (e) => e instanceof ResolverError && e.code === 'skill_index_incompatible' && e.context?.reason === 'corrupt',
    'verifyDigest must reject same-size tampered index.bin',
  );
  await assert.rejects(
    () => resolveSkills(
      { message: 'generate a qr code png', harness: 'codex', expected_catalog_hash: origRec.catalog.catalog_hash },
      { runtime: host, catalogs: ['codex-user'], offline: true, env: {} },
    ),
    (e) => e instanceof ResolverError && e.code === 'skill_index_incompatible' && e.context?.reason === 'corrupt',
    'pinned expected_catalog_hash resolve must reject same-size tampered index.bin',
  );

  // Stripping receipt.index.index_hash is also rejected when verifyDigest is enabled
  writeFileSync(binPath, origBin);
  const noHashRec = JSON.parse(origRecStr);
  noHashRec.index.index_hash = '';
  writeFileSync(recPath, JSON.stringify(noHashRec, null, 2));
  await assert.rejects(
    () => resolveSkills(
      { message: 'generate a qr code png', harness: 'codex' },
      { runtime: host, catalogs: ['codex-user'], offline: true, verifyDigest: true, env: {} },
    ),
    (e) => e instanceof ResolverError && e.code === 'skill_index_incompatible' && e.context?.reason === 'corrupt',
    'verifyDigest must reject empty receipt index_hash',
  );
  writeFileSync(recPath, origRecStr);

  // 3. Calibrated v4 gate: short focused skill query passes, long noisy coding turn grazing incidental words is gated, top_gate=0 disables gate, and v3 preserves raw ratio check
  const focused = await resolveSkills(
    { message: 'Generate a QR code PNG for https://example.com', harness: 'codex' },
    { runtime: host, catalogs: ['codex-user'], offline: true, env: {} },
  );
  assert.equal(focused.output.suggestions[0]?.id, 'qr-maker');
  assert.ok(focused.output.block.length > 0);

  const noisyPrompt = 'Debug why my React strict mode server component rerenders inside local webpack development when hydrating nested suspense portals';
  const noisyCoding = await resolveSkills(
    { message: noisyPrompt, harness: 'codex' },
    { runtime: host, catalogs: ['codex-user'], offline: true, env: {} },
  );
  assert.equal(noisyCoding.output.block, '');
  assert.equal(noisyCoding.output.block_reason, 'weak_top_match');

  const gateOff = await resolveSkills(
    { message: noisyPrompt, harness: 'codex', top_gate: 0 },
    { runtime: host, catalogs: ['codex-user'], offline: true, env: {} },
  );
  assert.ok(gateOff.output.suggestions.length > 0, 'top_gate=0 must disable the calibrated v4 gate');

  // Verify stricter top_gate tightens the calibrated v4 gate BEFORE converting to legacy v3
  const stricterV4 = await resolveSkills(
    { message: 'Generate a QR code PNG for https://example.com', harness: 'codex', top_gate: 10 },
    { runtime: host, catalogs: ['codex-user'], offline: true, env: {} },
  );
  assert.equal(stricterV4.output.block, '', 'higher top_gate must tighten the calibrated v4 gate monotonically');

  // Verify fileDigest honors check() deadline callback, caches immutable in-memory snapshots, and revalidates live fd-backed readers
  const rdr = IndexReader.open(binPath, undefined, ['gskills'], undefined, 'codex-user');
  try {
    assert.throws(() => rdr.fileDigest(() => { throw new Error('deadline_hit'); }), /deadline_hit/);
    const d1 = rdr.fileDigest();
    const d2 = rdr.fileDigest();
    assert.equal(d1.sha256, d2.sha256);
    assert.equal(d1.size, d2.size);
  } finally {
    rdr.close();
  }
  const metaRdr = IndexReader.openMeta(binPath, undefined, ['gskills'], undefined, 'codex-user');
  try {
    const m1 = metaRdr.fileDigest();
    const flipped = Buffer.from(origBin);
    flipped[flipped.length - 1] ^= 0x01;
    writeFileSync(binPath, flipped);
    const m2 = metaRdr.fileDigest();
    assert.notEqual(m1.sha256, m2.sha256, 'fd-backed reader must revalidate live inode bytes instead of returning a stale cached digest');
  } finally {
    writeFileSync(binPath, origBin);
    metaRdr.close();
  }

  // Verify corrupted secondary catalog targets only the corrupt catalog in failOpen output and lane rebuilds (never healthy sibling)
  const projRoot = join(root, 'proj-repo');
  const projSkills = join(projRoot, '.agents', 'skills');
  mkdirSync(join(projSkills, 'proj-only'), { recursive: true });
  writeFileSync(
    join(projSkills, 'proj-only', 'SKILL.md'),
    ['---', 'name: proj-only', 'description: Project helper', 'triggers:', '  - run project helper', '---', 'Helper body.', ''].join('\n'),
  );
  const projCat = 'codex-project-' + createHash('sha256').update(realpathSync(projSkills)).digest('hex').slice(0, 16);
  await buildSkillIndex({ catalog: projCat, dirs: [projSkills], scope: 'project', harness: 'codex' }, { runtime: host, env: {} });
  const badBinPath = join(host.paths.stateRoot, 'skill-index', projCat, 'index.bin');
  const badBytes = Buffer.from(readFileSync(badBinPath));
  badBytes[0] = 0x00;
  writeFileSync(badBinPath, badBytes);
  const multiFail = await resolveSkills(
    { message: 'generate a qr code', harness: 'codex' },
    { runtime: host, catalogs: ['codex-user', projCat], offline: true, failOpen: true, env: {} },
  );
  assert.equal(multiFail.output.error?.code, 'skill_index_incompatible');
  assert.equal(multiFail.output.catalog, projCat, 'failOpen incompatible error must name the specific failing catalog');

  const siblingSpawns = [];
  await runSkillResolverLane('user-prompt', 'codex', {
    event: { prompt: 'generate a qr code', cwd: projRoot },
    cwd: projRoot,
    runtime: host,
    env: { HOME: root, GBRAIN_TEST_SKILL_LANE_START_MS: '5000' },
    deadlineMs: 5_000,
    write: async () => {},
    exit: () => {},
    adapters: { spawn: { spawnDetached(argv) { siblingSpawns.push(argv); return true; } } },
  });
  assert.equal(siblingSpawns.length, 1, 'corrupt secondary catalog must trigger exactly one rebuild');
  assert.ok(siblingSpawns[0].includes(projCat) && !siblingSpawns[0].includes('codex-user'), 'healthy sibling catalog must not be rebuilt when only project catalog is corrupt');

  // Verify fallback retry budget resets after healthy recovery across 4 separate incidents with the same receipt checksum
  const projStampPath = join(host.paths.stateRoot, 'skill-index', 'logs', 'spawn-' + projCat + '.stamp');
  const origProjBin = readFileSync(badBinPath);
  // Restore clean projCat, then simulate 3 more recover -> healthy -> age-cooldown -> corrupt cycles (4 total incidents)
  for (let incident = 2; incident <= 4; incident++) {
    await buildSkillIndex({ catalog: projCat, dirs: [projSkills], scope: 'project', harness: 'codex' }, { runtime: host, env: {} });
    // Healthy turn clears fallback retry budget while preserving cooldown mtime
    await runSkillResolverLane('user-prompt', 'codex', {
      event: { prompt: 'generate a qr code', cwd: projRoot },
      cwd: projRoot,
      runtime: host,
      env: { HOME: root, GBRAIN_TEST_SKILL_LANE_START_MS: '5000' },
      deadlineMs: 5_000,
      write: async () => {},
      exit: () => {},
      adapters: { spawn: { spawnDetached(argv) { siblingSpawns.push(argv); return true; } } },
    });
    const agedProj = new Date(Date.now() - 120_000);
    utimesSync(projStampPath, agedProj, agedProj);
    writeFileSync(badBinPath, origProjBin);
    await runSkillResolverLane('user-prompt', 'codex', {
      event: { prompt: 'generate a qr code', cwd: projRoot },
      cwd: projRoot,
      runtime: host,
      env: { HOME: root, GBRAIN_TEST_SKILL_LANE_START_MS: '5000' },
      deadlineMs: 5_000,
      write: async () => {},
      exit: () => {},
      adapters: { spawn: { spawnDetached(argv) { siblingSpawns.push(argv); return true; } } },
    });
    assert.equal(siblingSpawns.length, incident, 'recovered catalog must allow fallback rebuild on incident ' + incident);
  }

  // Verify legacy v3 catalog keeps raw ratio >= top_gate behavior verbatim
  convertCatalogToV3(host.paths.stateRoot, 'codex-user', { ownerPrefix: 'gskills' });
  const v3Focused = await resolveSkills(
    { message: 'Generate a QR code PNG for https://example.com', harness: 'codex' },
    { runtime: host, catalogs: ['codex-user'], offline: true, env: {} },
  );
  assert.equal(v3Focused.output.suggestions[0]?.id, 'qr-maker');
  assert.ok(v3Focused.output.block.length > 0);
});
