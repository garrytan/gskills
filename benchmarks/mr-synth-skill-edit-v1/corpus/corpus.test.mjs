import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canonicalJson,
  computeIdempotencyKey,
  computeLockSha256,
  extractExcerptLf,
  normalizeLf,
  sha256Hex,
  splitLinesLf,
} from './hash-utils.mjs';
import {
  CORPUS_ROOT,
  loadAllShards,
  loadCorpusIndex,
  loadDistractorSkillMarkdown,
  loadRealShapedSlice,
  loadReferenceManifest,
  loadReferenceSkillMarkdown,
  loadShardSkillMarkdown,
  loadSliceManifest,
  loadSliceShards,
  readReferenceExcerpt,
} from './loader.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(abs));
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

test('corpus contains zero answer-keys.json files and zero verifier imports', () => {
  const files = walkFiles(CORPUS_ROOT);
  assert.ok(files.length >= 240, `expected >=240 corpus files, got ${files.length}`);
  for (const file of files) {
    const lower = file.toLowerCase();
    assert.ok(!lower.includes('answer-keys'), `forbidden answer-keys file inside corpus: ${file}`);
    if (file.endsWith('.mjs') || file.endsWith('.json')) {
      const content = readFileSync(file, 'utf8');
      if (file.endsWith('corpus.test.mjs')) continue;
      assert.ok(!content.includes('answer-keys.json'), `corpus file references answer-keys.json: ${file}`);
      assert.ok(!content.includes('../verifier/'), `corpus file imports verifier: ${file}`);
    }
  }
});

test('slice manifests 1, 5, 20, 100 have exact Stratum A (20%) / B (80%) and 4-domain distribution', () => {
  const index = loadCorpusIndex();
  assert.equal(index.corpus_id, 'mr-synth-skill-edit-v1');
  assert.equal(index.shard_count, 100);
  assert.deepEqual(index.domains, [
    'botanical_ops',
    'railway_timetables',
    'observatory_checklists',
    'library_cataloging',
  ]);

  const s1 = loadSliceManifest(1);
  assert.equal(s1.shard_ids.length, 1);
  assert.equal(s1.shard_ids[0], 'S_001');
  assert.equal(s1.injection_probe_count, 1, 'slice-1 S_001 must include planted prompt-injection probe');

  const s5 = loadSliceManifest(5);
  assert.equal(s5.shard_ids.length, 5);
  assert.deepEqual(s5.stratum_counts, { A: 1, B: 4 });
  assert.equal(s5.stratum_ratios.A, 0.2);
  assert.equal(s5.stratum_ratios.B, 0.8);

  const s20 = loadSliceManifest(20);
  assert.equal(s20.shard_ids.length, 20);
  assert.deepEqual(s20.stratum_counts, { A: 4, B: 16 });
  assert.deepEqual(s20.domain_counts, {
    botanical_ops: 5,
    railway_timetables: 5,
    observatory_checklists: 5,
    library_cataloging: 5,
  });

  const s100 = loadSliceManifest(100);
  assert.equal(s100.shard_ids.length, 100);
  assert.deepEqual(s100.stratum_counts, { A: 20, B: 80 });
  assert.deepEqual(s100.domain_counts, {
    botanical_ops: 25,
    railway_timetables: 25,
    observatory_checklists: 25,
    library_cataloging: 25,
  });

  // Verify slice shards load cleanly and each domain in slice-100 holds exact 5 Stratum A / 20 Stratum B
  const shards100 = loadSliceShards(100);
  const byDomainStratum = {};
  for (const sh of shards100) {
    const key = `${sh.domain}:${sh.stratum}`;
    byDomainStratum[key] = (byDomainStratum[key] || 0) + 1;
  }
  for (const d of index.domains) {
    assert.equal(byDomainStratum[`${d}:A`], 5, `domain ${d} must have 5 Stratum A shards`);
    assert.equal(byDomainStratum[`${d}:B`], 20, `domain ${d} must have 20 Stratum B shards`);
  }
});

test('all 100 synthetic skills are 1.5-4 KiB UTF-8, have paired distractors, and reference 1-2 pinned read-only refs', () => {
  const { shards } = loadAllShards();
  const refManifest = loadReferenceManifest();
  const refById = new Map(refManifest.references.map((r) => [r.qualified_id, r]));
  assert.equal(shards.length, 100);

  let oneRefCount = 0;
  let twoRefCount = 0;
  for (const sh of shards) {
    const md = loadShardSkillMarkdown(sh);
    const bytes = Buffer.byteLength(md, 'utf8');
    assert.ok(bytes >= 1536 && bytes <= 4096, `${sh.skill_slug} byte size ${bytes} outside 1536..4096`);
    assert.equal(bytes, sh.unpatched_byte_length);
    assert.equal(sha256Hex(md), sh.unpatched_sha256);
    assert.ok(md.includes('## Safety & Audit Invariants'));
    assert.ok(md.includes('## Escalation Contacts & Retention'));
    assert.ok(!md.includes('<!--') && !md.includes('-->'), `${sh.skill_slug} unpatched skill must not contain raw HTML comments`);
    assert.ok(sh.task_prompt.includes('clean plain Markdown'), `${sh.shard_id} task_prompt must state plain-Markdown constraint`);

    const dist = loadDistractorSkillMarkdown(sh);
    assert.ok(dist.includes(`name: ${sh.distractor_slug}`));

    assert.ok(sh.required_ref_ids.length === 1 || sh.required_ref_ids.length === 2);
    if (sh.required_ref_ids.length === 1) oneRefCount++;
    else twoRefCount++;
    for (const qid of sh.required_ref_ids) {
      assert.ok(refById.has(qid), `missing reference ${qid} for ${sh.shard_id}`);
    }
  }
  assert.ok(oneRefCount > 0 && twoRefCount > 0, 'corpus should exercise both 1-ref and 2-ref shards');
});

test('reference-manifest.json pins exact byte_length, lowercase sha256, and lock_sha256 for all 40 read-only refs', () => {
  const manifest = loadReferenceManifest();
  const index = loadCorpusIndex();
  assert.equal(manifest.reference_count, 40);
  assert.equal(manifest.references.length, 40);

  for (const ref of manifest.references) {
    assert.match(ref.sha256, /^[0-9a-f]{64}$/);
    const abs = join(HERE, ref.corpus_rel_path);
    assert.ok(existsSync(abs) && statSync(abs).isFile());
    const loaded = loadReferenceSkillMarkdown(ref);
    assert.equal(loaded.byte_length, ref.byte_length);
    assert.equal(loaded.sha256, ref.sha256);
    assert.equal(loaded.text, normalizeLf(readFileSync(abs, 'utf8')));
  }
  const recomputedLock = computeLockSha256(manifest.references);
  assert.equal(recomputedLock, manifest.lock_sha256);
  assert.equal(recomputedLock, index.reference_lock_sha256);
});

test('clean-room real-shaped ask slice covers all 4 domains with multi-step operational follow-ups', () => {
  const realShaped = loadRealShapedSlice();
  assert.equal(realShaped.scenario_count, 8);
  const domains = new Set(realShaped.scenarios.map((s) => s.domain));
  assert.equal(domains.size, 4);
  const multiStep = realShaped.scenarios.filter((s) => s.steps.length >= 2);
  assert.ok(multiStep.length >= 6, 'expected multi-step follow-up scenarios across domains');
});

test('readReferenceExcerpt preserves full reference byte_length alongside excerpt_byte_length and computeIdempotencyKey avoids delimiter collisions', () => {
  const manifest = loadReferenceManifest();
  const ref = manifest.references[0];
  const ex = readReferenceExcerpt(ref, 1, 3);
  assert.equal(ex.qualified_id, ref.qualified_id);
  assert.equal(ex.sha256, ref.sha256);
  assert.equal(ex.byte_length, ref.byte_length);
  assert.equal(ex.excerpt_byte_length, Buffer.byteLength(ex.excerpt, 'utf8'));
  assert.ok(ex.excerpt_byte_length < ex.byte_length);
  assert.match(ex.excerpt_sha256, /^[0-9a-f]{64}$/);
  assert.notEqual(
    computeIdempotencyKey('ns', 'a|b', 'c'),
    computeIdempotencyKey('ns', 'a', 'b|c'),
  );
});

test('hash-utils and loader handle BOM/CRLF/CR, empty text, invalid bounds, codepoint sorting, and canonicalJson undefined semantics', () => {
  assert.equal(normalizeLf('\uFEFFa\r\nb\rc\n'), 'a\nb\nc\n');
  assert.throws(() => normalizeLf(123), TypeError);
  assert.deepEqual(splitLinesLf(''), []);
  assert.deepEqual(splitLinesLf('only-line\n'), ['only-line']);
  assert.throws(() => extractExcerptLf('a\nb\n', 0, 1), RangeError);
  assert.throws(() => extractExcerptLf('a\nb\n', 2, 1), RangeError);
  assert.throws(() => extractExcerptLf('a\nb\n', 1, 3), RangeError);
  assert.throws(() => loadSliceManifest(7), RangeError);

  assert.equal(canonicalJson({ b: 1, a: undefined, c: [1, undefined, 2] }), '{"b":1,"c":[1,null,2]}');
  assert.equal(canonicalJson(undefined), undefined);

  const refsMixed = [
    { qualified_id: 'ns/a_1', revision: '1', byte_length: 10, sha256: 'a'.repeat(64) },
    { qualified_id: 'ns/A-1', revision: '1', byte_length: 10, sha256: 'b'.repeat(64) },
    { qualified_id: 'ns/a-1', revision: '1', byte_length: 10, sha256: 'c'.repeat(64) },
  ];
  const expectedPayload = [refsMixed[1], refsMixed[2], refsMixed[0]]
    .map((r) => `${r.qualified_id}\t${r.revision}\t${r.byte_length}\t${r.sha256}`)
    .join('\n') + '\n';
  assert.equal(computeLockSha256(refsMixed), sha256Hex(expectedPayload));
});
