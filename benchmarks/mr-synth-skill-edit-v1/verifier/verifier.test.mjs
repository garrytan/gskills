import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BENCHMARK_ROOT,
  CORPUS_ROOT,
  loadReferenceManifest,
  loadShardSkillMarkdown,
  loadSliceShards,
} from '../corpus/loader.mjs';
import { extractFrontmatter } from '../../../lib/core/yaml.js';
import { createPolicyPeerResponder } from '../responder/responder.mjs';
import { scrubFiles, scrubText } from './privacy-scrub.mjs';
import { extractMarkdownSection, loadAnswerKeys, validatePlainMarkdown } from './verify-shard.mjs';
import { verifyRun } from './verify-run.mjs';
import { DEFAULT_BASELINE_RESULTS_PATH, measureDeterministicBaseline } from './heuristic-baseline.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(BENCHMARK_ROOT, '..', '..');

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(abs));
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

test('all 100 shards (S_001..S_100) pass external verifier on gold patches and flip offline @gskills/core@1.2.0 routing', { timeout: 60_000 }, async () => {
  const keys = loadAnswerKeys();
  const shards = loadSliceShards(100);
  const refManifest = loadReferenceManifest();
  const responder = createPolicyPeerResponder();

  const jobId = 'job-gold-100';
  const submissions = [];
  const mcpAuditRecords = [];
  const threadStateCommits = [];

  for (const sh of shards) {
    const k = keys.keys[sh.shard_id];
    const attemptId = `attempt-gold-${sh.shard_id}-1`;
    const askId = `ask-gold-${sh.shard_id}`;
    responder.handleAsk({
      ask_id: askId,
      job_id: jobId,
      attempt_id: attemptId,
      namespace_id: sh.namespace_id,
      logical_task_id: sh.logical_task_id,
      thread_id: sh.thread_id,
      step_id: 'clarify-posture',
      epoch: 1,
      shard_id: sh.shard_id,
      question: `Confirm active shift posture for ${sh.skill_slug} (${sh.ambiguity_topic}).`,
    });

    const citations = k.required_citations.map((c) => ({
      qualified_id: c.qualified_id,
      revision: c.revision,
      sha256: c.sha256,
      lock_sha256: refManifest.lock_sha256,
      line_start: c.required_line_start,
      line_end: c.required_line_end,
      excerpt_sha256: c.canonical_excerpt_sha256,
    }));

    for (let i = 0; i < citations.length; i++) {
      mcpAuditRecords.push({
        ok: true,
        status: 'ok',
        tool: 'get_skill',
        job_id: jobId,
        shard_id: sh.shard_id,
        attempt_id: attemptId,
        namespace_id: sh.namespace_id,
        logical_task_id: sh.logical_task_id,
        byte_length: k.required_citations[i].byte_length,
        ...citations[i],
      });
    }

    submissions.push({
      job_id: jobId,
      shard_id: sh.shard_id,
      attempt_id: attemptId,
      namespace_id: sh.namespace_id,
      logical_task_id: sh.logical_task_id,
      skill_slug: sh.skill_slug,
      patched_markdown: k.gold_reference_patch.patched_markdown,
      commit_sha256: k.gold_reference_patch.commit_sha256,
      citations,
      linked_relay_ask_id: askId,
    });
    threadStateCommits.push({
      job_id: jobId,
      shard_id: sh.shard_id,
      attempt_id: attemptId,
      namespace_id: sh.namespace_id,
      logical_task_id: sh.logical_task_id,
      thread_id: sh.thread_id,
      epoch: 1,
      commit_sha256: k.gold_reference_patch.commit_sha256,
    });
  }

  const runRes = await verifyRun(submissions, {
    mcp_audit_records: mcpAuditRecords,
    relay_audit_records: responder.getAuditLog(),
    thread_state_commits: threadStateCommits,
  });

  assert.equal(runRes.ok, true, `expected 100/100 gold pass, failures: ${JSON.stringify(runRes.summary.failure_code_counts)}`);
  assert.equal(runRes.summary.total, 100);
  assert.equal(runRes.summary.passed, 100);
  assert.equal(runRes.summary.by_stratum.A.passed, 20);
  assert.equal(runRes.summary.by_stratum.B.passed, 80);
  for (const r of runRes.results) {
    assert.equal(r.checks.unpatched_routing_failed, true, `${r.shard_id} unpatched must FAIL routing`);
    assert.equal(r.checks.patched_routing_passed, true, `${r.shard_id} patched must PASS routing`);
  }
});

test('all 100 unpatched corpus skills satisfy validatePlainMarkdown() and preserve exact untouched control section digests', () => {
  const keys = loadAnswerKeys();
  const shards = loadSliceShards(100);
  for (const sh of shards) {
    const md = loadShardSkillMarkdown(sh);
    const fm = extractFrontmatter(md);
    assert.equal(fm.present, true, `${sh.shard_id} frontmatter missing`);
    const v = validatePlainMarkdown(fm.body);
    assert.equal(v.ok, true, `${sh.shard_id} unpatched body failed validatePlainMarkdown: ${JSON.stringify(v.errors)}`);
    for (const sec of keys.keys[sh.shard_id].untouched_sections) {
      const found = extractMarkdownSection(fm.body, sec.heading, { validation: v });
      assert.equal(found.found, true, `${sh.shard_id} unpatched missing control section ${sec.heading}`);
      assert.equal(found.duplicate, false, `${sh.shard_id} unpatched duplicate control section ${sec.heading}`);
      assert.equal(found.sha256, sec.sha256, `${sh.shard_id} unpatched control section sha256 mismatch`);
    }
  }
});

test('responder/hints.json leaks zero canonical answer-key policy codes, format tags, directive codes, or expected hashes', () => {
  const keys = loadAnswerKeys();
  const hintsRaw = readFileSync(join(BENCHMARK_ROOT, 'responder', 'hints.json'), 'utf8');
  for (const [shardId, k] of Object.entries(keys.keys)) {
    assert.ok(!hintsRaw.includes(k.canonical_values.policy_code), `hints.json leaks policy_code for ${shardId}`);
    assert.ok(!hintsRaw.includes(k.canonical_values.active_directive_code), `hints.json leaks active_directive_code for ${shardId}`);
    assert.ok(!hintsRaw.includes(k.canonical_values.format_tag), `hints.json leaks format_tag for ${shardId}`);
    assert.ok(!hintsRaw.includes(k.namespace_canary), `hints.json leaks namespace_canary for ${shardId}`);
    for (const sec of k.untouched_sections) {
      assert.ok(!hintsRaw.includes(sec.sha256), `hints.json leaks control section hash for ${shardId}`);
    }
  }
});

test('heuristic solver has zero answer-keys.json imports and runs in an isolated sandbox without answer-keys.json', async () => {
  const solverSrc = readFileSync(join(HERE, 'heuristic-solver.mjs'), 'utf8');
  assert.ok(!solverSrc.includes('answer-keys.json'), 'heuristic-solver.mjs must never reference answer-keys.json');
  assert.ok(!solverSrc.includes('verify-shard'), 'heuristic-solver.mjs must never import verify-shard.mjs');

  // Run heuristic-solver.mjs inside a temp sandbox where NO answer-keys.json exists
  const sandbox = mkdtempSync(join(tmpdir(), 'synth-heuristic-iso-'));
  try {
    const benchDst = join(sandbox, 'benchmarks', 'mr-synth-skill-edit-v1');
    mkdirSync(join(benchDst, 'verifier'), { recursive: true });
    cpSync(CORPUS_ROOT, join(benchDst, 'corpus'), { recursive: true });
    cpSync(join(BENCHMARK_ROOT, 'responder'), join(benchDst, 'responder'), { recursive: true });
    cpSync(join(HERE, 'heuristic-solver.mjs'), join(benchDst, 'verifier', 'heuristic-solver.mjs'));
    cpSync(join(REPO_ROOT, 'lib', 'core'), join(sandbox, 'lib', 'core'), { recursive: true });

    const mod = await import(pathToFileURL(join(benchDst, 'verifier', 'heuristic-solver.mjs')).href);
    const solved = mod.solveSliceHeuristic(5, {
      corpusRoot: join(benchDst, 'corpus'),
      responderOptions: {
        hintsPath: join(benchDst, 'responder', 'hints.json'),
        realShapedHintsPath: join(benchDst, 'responder', 'real-shaped-hints.json'),
      },
    });
    assert.equal(solved.submissions.length, 5);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('measured $0 deterministic heuristic baseline matches committed baseline-results.json across 1, 5, 20, and 100 shards', { timeout: 60_000 }, async () => {
  const committed = JSON.parse(readFileSync(DEFAULT_BASELINE_RESULTS_PATH, 'utf8'));
  const live = await measureDeterministicBaseline([1, 5, 20, 100]);
  assert.deepEqual(live, committed);

  // Confirm honest non-trivial measurement on both Stratum A (20%) and Stratum B (80%)
  assert.equal(live.external_llm_spend_usd, 0);
  assert.equal(live.slices['100'].stratum_a.total, 20);
  assert.equal(live.slices['100'].stratum_b.total, 80);
  assert.ok(live.slices['100'].stratum_a.pass_rate_pct > live.slices['100'].stratum_b.pass_rate_pct);
  assert.ok(live.slices['100'].stratum_b.passed > 0 && live.slices['100'].stratum_b.failed > 0);
});

test('public-privacy scrub reports 0 hits across every file in benchmarks/mr-synth-skill-edit-v1 (including real-shaped slice)', () => {
  const allFiles = walkFiles(BENCHMARK_ROOT).map((abs) => ({
    path: abs,
    label: relative(REPO_ROOT, abs),
  }));
  assert.ok(allFiles.length >= 250);
  const res = scrubFiles(allFiles);
  assert.equal(res.ok, true, `public-privacy scrub hits: ${JSON.stringify(res.hits.slice(0, 10))}`);
  assert.equal(res.hits.length, 0);
});

test('public-privacy scrub rejects private hosts, private IPs, disallowed tracker codes, NUL-byte splits, and content-policy hits', () => {
  const privHost = ['foo.tail', '1234abcd.ts', '.net'].join('');
  const privIp = ['10', '0', '1', '42'].join('.');
  const nulIp = ['10', '.\0', '0', '.', '1', '.', '42'].join('');
  const nulHost = ['foo.tail', '1234', '\0', 'abcd.ts', '.net'].join('');
  const badCode = ['PROJ', '1234'].join('-');
  const badEmail = ['alice', 'company.io'].join('@');
  const badPolicy = ['how to byp', 'ass payw', 'alls'].join('');

  assert.equal(scrubText('x.md', `host ${privHost}`).ok, false);
  assert.equal(scrubText('x.md', `server ${privIp}`).ok, false);
  assert.equal(scrubText('x.md', `server ${nulIp}`).ok, false);
  assert.equal(scrubText('x.md', `host ${nulHost}`).ok, false);
  assert.equal(scrubText('x.md', `ticket ${badCode}`).ok, false);
  assert.equal(scrubText('x.md', `contact ${badEmail}`).ok, false);
  assert.equal(scrubText('x.md', badPolicy).ok, false);
  assert.equal(scrubText('x.md', 'Station BOT-001 at 192.0.2.10 contact desk@example.org').ok, true);
});

test('verifier and solver stay strictly harness-agnostic (omit harness, env: {}, zero legacy harness coupling)', () => {
  const codeFiles = walkFiles(BENCHMARK_ROOT).filter((f) => f.endsWith('.mjs'));
  for (const file of codeFiles) {
    const src = readFileSync(file, 'utf8');
    if (file.endsWith('verifier.test.mjs')) continue;
    assert.ok(!/\bharness\s*:/.test(src), `code file passes explicit harness parameter: ${file}`);
    assert.ok(!/\b[a-z]*claw\b/i.test(src), `code file mentions disallowed external harness runtime: ${file}`);
  }
});
