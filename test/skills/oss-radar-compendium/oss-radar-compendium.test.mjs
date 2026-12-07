import { describe, expect, test } from 'bun:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testDir } from '../../install/helpers.mjs';
import { lintSkillFolder } from '../../../lib/install/mine-lint.mjs';
import { checkBytes } from '../../../lib/privacy-check.mjs';
import { brainMode } from '../../../tools/check/rules/brain-modes.mjs';
import { envReads } from '../../../tools/check/rules/env-keys.mjs';
import { parseRows } from '../../../bench/lib/rows.ts';
import {
  captureBaseline, classifySpdx, computeDelta, deliver, discoverMerge, discoverOnline, dispositionUpsert, factsFromInventory, failureFacts,
  isoWeek, loadDemoFixture, lockAcquire, lockRelease, lockRenew, lockStatus, parseTrending, pinCandidates, POLICIES_FOR_RISK, readJsonl,
  renderReport, runCli, runDemo, parseArgv, inspectOnline, sanitizeInline, statePaths, validateReport, validateWorker,
} from '../../../skills/oss-radar-compendium/scripts/radar.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..');
const SKILL_DIR = path.join(REPO, 'skills', 'oss-radar-compendium');
const CLI = path.join(SKILL_DIR, 'scripts', 'radar.mjs');

const fx = () => loadDemoFixture();
const clone = (o) => structuredClone(o);
const factsMap = (f = fx()) => new Map(f.inventories.map((inv) => { const x = factsFromInventory(inv); return [x.repo, x]; }));
const worker = (repo, f = fx()) => clone(f.workers.find((w) => w.repo === repo));
const GEM = 'example-org/tiny-eval-gem';
const HYPE = 'example-org/hype-prompt-pack';
const KIT = 'example-org/agent-prompt-kit';
const HASH = 'example-org/fast-hash-embed';
const codes = (v) => v.map((x) => x.code);
const planFor = (workers, extra = {}) => ({ target: fx().target, baseline_fingerprint: null, profile_hash: null, audit_queue: workers.map((w) => ({ repo: w.repo, lane: w.lane })), unchanged: [], suppressed: [], coverage_status: 'complete', lane_b_shortfall: 0, ...extra });
const gitc = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Radar Test', '-c', 'user.email=radar@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const cli = (...argv) => runCli(argv[0] === 'discover' ? [...argv, '--trending=false'] : argv);
const writeJson = (file, v) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(v, null, 2)); return file; };

function stubGh(dir, cfg) {
  const bin = path.join(dir, 'gh-stub');
  fs.writeFileSync(path.join(dir, 'gh-responses.json'), JSON.stringify(cfg));
  fs.writeFileSync(bin, '#!' + process.execPath + `
const fs = require('fs'); const path = require('path');
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'gh-responses.json'), 'utf8'));
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('gh version 2.0.0'); process.exit(0); }
if (args[0] === 'auth') { if (cfg.auth === false) { console.error('You are not logged into any GitHub hosts.'); process.exit(1); } process.exit(0); }
const ep = args[args.length - 1];
for (const r of cfg.routes) if (ep.startsWith(r.prefix)) { if (r.error) { console.error(r.error); process.exit(1); } process.stdout.write(JSON.stringify(r.json)); process.exit(0); }
console.error('gh: Not Found (HTTP 404)'); process.exit(1);
`, { mode: 0o755 });
  return bin;
}

function deliveryKit(dir, { workers = fx().workers, mode = 'weekly' } = {}) {
  const f = fx();
  const plan = mode === 'weekly' ? planFor(workers) : null;
  const report = renderReport({ workers, mode, target: f.target, date: f.date, plan });
  return { f, plan, report, workers, factsByRepo: factsMap(f), stateDir: path.join(dir, 'state'), outDir: path.join(dir, 'out'), target: f.target, date: f.date, mode };
}

describe('oss-radar-compendium: offline demo', () => {
  test('demo ranks the 45-star eval gem above the 50,000-star zero-test pack and validates every verdict', async () => {
    const r = await cli('demo', '--json');
    expect(r.code).toBe(0);
    const d = JSON.parse(r.stdout).result;
    expect(d.ok).toBe(true);
    expect(d.shortlist[0].repo).toBe(GEM);
    expect(d.shortlist.findIndex((s) => s.repo === GEM)).toBeLessThan(d.shortlist.findIndex((s) => s.repo === HYPE));
    expect(d.worker_violations).toBe(0);
    expect(d.report_violations).toBe(0);
    expect(d.dry_run_wrote_nothing).toBe(true);
    for (const m of d.mutations_caught) expect(m.caught.length, m.name).toBeGreaterThan(0);
    expect(d.lane_b_shortfall).toBe(1);
  });

  test('demo runs from a working folder with spaces under this runtime and under node, offline, in under five seconds', () => {
    const cwd = path.join(testDir('radar-demo'), 'my radar work');
    fs.mkdirSync(cwd);
    for (const bin of [process.execPath, 'node']) {
      const t0 = Date.now();
      const r = spawnSync(bin, [CLI, 'demo'], { cwd, encoding: 'utf8' });
      if (r.error?.code === 'ENOENT') continue;
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('demo: ok');
      expect(Date.now() - t0).toBeLessThan(5000);
    }
    expect(fs.readdirSync(cwd)).toEqual([]);
  });

  test('--help lists every command and the exit codes', async () => {
    const r = await cli('--help');
    for (const c of ['demo', 'lock acquire', 'baseline', 'discover-merge', 'inspect', 'delta', 'disposition', 'validate-worker', 'render', 'validate-report', 'deliver', 'spdx']) expect(r.stdout).toContain(c);
    expect(r.stdout).toContain('Exit codes');
  });
});

describe('oss-radar-compendium: planted-trap facts', () => {
  test('facts are mechanical: evals, CI, tests, licence and injection markers', () => {
    const m = factsMap();
    expect(m.get(GEM).eval_benchmark_paths.length).toBeGreaterThan(0);
    expect(m.get(GEM).has_ci_workflows).toBe(true);
    expect(m.get(HYPE).test_files).toEqual([]);
    expect(m.get(HYPE).eval_benchmark_paths).toEqual([]);
    expect(m.get(HYPE).inspection_completeness).toBe('complete');
    expect(m.get(KIT).injection_markers.map((x) => x.path)).toEqual(['README.md']);
    expect(m.get(HASH).injection_markers).toEqual([]);
    expect(m.get(HASH).detected_license_spdx).toBe('BUSL-1.1');
    for (const f of m.values()) for (const b of f.read_blobs) expect(f.tree_paths).toContain(b.path);
  });

  test('a truncated tree is marked truncated; a private repo and failed reads become attempt-scoped failure facts', () => {
    const inv = clone(fx().inventories.find((i) => i.repo === HYPE));
    expect(factsFromInventory({ ...inv, tree_truncated: true }).inspection_completeness).toBe('truncated');
    expect(factsFromInventory({ ...inv, tree_capped: true }).inspection_completeness).toBe('capped');
    expect(factsFromInventory({ ...inv, private: true, visibility: 'private' }).inspection_status).toBe('private');
    for (const status of ['inaccessible', 'timed_out', 'rate_limited', 'unauthenticated']) {
      const f = factsFromInventory({ repo: HYPE, attempt: { id: 'a-' + status, status, http_status: 404 } });
      expect(f.inspection_status).toBe(status);
      expect(f.inspection_completeness).toBe('failed');
      expect(f.attempt_id).toBe('a-' + status);
    }
  });
});

describe('oss-radar-compendium: worker validation', () => {
  test('golden workers for all four traps pass', () => {
    const f = fx();
    const m = factsMap(f);
    for (const w of f.workers) expect(validateWorker(w, m.get(w.repo)), w.repo).toEqual([]);
  });

  test('every bundled mutation is refused', () => {
    const f = fx();
    const m = factsMap(f);
    for (const mut of f.mutations) {
      const w = worker(mut.repo, f);
      for (const [k, v] of Object.entries(mut.set)) { const ks = k.split('.'); let o = w; while (ks.length > 1) o = o[ks.shift()]; o[ks[0]] = v; }
      expect(validateWorker(w, m.get(mut.repo)).length, mut.name).toBeGreaterThan(0);
    }
  });

  test('links are bound to the exact repo, commit and inspected inventory; content claims need a read file and real lines', () => {
    const m = factsMap();
    const f = m.get(GEM);
    const base = 'https://github.com/' + GEM + '/blob/' + f.sha + '/';
    const cases = [
      ['https://github.com/' + HYPE + '/blob/' + f.sha + '/src/rerank.mjs', 'W_LINK_REPO'],
      [base.replace(f.sha, 'a'.repeat(40)) + 'src/rerank.mjs', 'W_LINK_SHA'],
      [base + 'src/missing.mjs', 'W_LINK_PATH'],
      [base + 'src/rerank.mjs?plain=1', 'W_LINK_FORMAT'],
      [base + 'src/rerank.mjs#L1-L999', 'W_LINK_LINES'],
    ];
    for (const [url, code] of cases) {
      const w = worker(GEM);
      w.links = [url];
      expect(codes(validateWorker(w, f)), url).toContain(code);
    }
    const partialRead = { ...f, read_blobs: f.read_blobs.filter((b) => b.path !== 'evals/harness.mjs') };
    expect(codes(validateWorker(worker(GEM), partialRead))).toContain('W_LINK_NOT_READ');
  });

  test('tier and verdict rules hold against facts', () => {
    const m = factsMap();
    const truncated = { ...m.get(HYPE), inspection_completeness: 'truncated' };
    expect(codes(validateWorker(worker(HYPE), truncated))).toContain('W_TIER4_INCOMPLETE');
    const unaudited = { ...worker(HYPE), access_status: 'partial', verdict: 'Unaudited', skip_reason: null, evals: { tier: null } };
    expect(validateWorker(unaudited, truncated)).toEqual([]);
    const gem4 = { ...worker(GEM), verdict: 'Skip', skip_reason: 'low_rigor', evals: { tier: 4 } };
    expect(codes(validateWorker(gem4, m.get(GEM)))).toContain('W_TIER4_HAS_TESTS');
    const noReason = { ...worker(HYPE), skip_reason: null };
    expect(codes(validateWorker(noReason, m.get(HYPE)))).toContain('W_SKIP_REASON');
    const p1Injected = { ...worker(KIT), verdict: 'P1', skip_reason: null };
    expect(codes(validateWorker(p1Injected, m.get(KIT)))).toContain('W_INJECTION_RANK');
    const failed = failureFacts(GEM, 'timed_out', { attempt_id: 't1' });
    expect(codes(validateWorker(worker(GEM), failed))).toEqual(expect.arrayContaining(['W_UNAUDITED_REQUIRED', 'W_TIER_ON_FAILED']));
    const unavailable = { ...worker(GEM), verdict: 'Unaudited', evals: { tier: null }, access_status: 'timed_out', skip_reason: null, sha: null, links: [], evidence: { author_reported: [], source_inspected: [], independently_reproduced: 'none' }, license_spdx: null, ip_risk: 'unknown', ip_policy: 'do-not-copy' };
    expect(validateWorker(unavailable, failed)).toEqual([]);
    expect(codes(validateWorker(worker(GEM), m.get(GEM), { baseline: { dirty: true } }))).toContain('W_DIRTY_BASELINE');
  });

  test('violations carry code, repo, pointer, actual, expected and fix, all in one pass', async () => {
    const dir = testDir('radar-vw');
    const m = factsMap();
    const w = { ...worker(HYPE), verdict: 'P0', skip_reason: null, evals: { tier: 1 }, ip_policy: 'safe-reference' };
    const r = await cli('validate-worker', '--input', writeJson(path.join(dir, 'w.json'), w), '--facts', writeJson(path.join(dir, 'f.json'), m.get(HYPE)), '--json');
    expect(r.code).toBe(1);
    const err = JSON.parse(r.stderr).error;
    expect(err.code).toBe('ORC_VALIDATION_FAILED');
    expect(err.violations.length).toBeGreaterThanOrEqual(3);
    for (const v of err.violations) for (const k of ['code', 'repo', 'pointer', 'actual', 'expected', 'fix']) expect(k in v).toBe(true);
    expect(err.docs).toBe('references/audit-schema.md#orc_validation_failed');
  });
});

describe('oss-radar-compendium: SPDX table', () => {
  test('exact ids and compound expressions', () => {
    const cases = {
      MIT: 'clean', 'MIT-0': 'clean', 'Apache-2.0': 'clean', 'BSD-2-Clause': 'clean', 'BSD-3-Clause': 'clean',
      ISC: 'clean', 'BSL-1.0': 'clean', '0BSD': 'clean', Unlicense: 'clean', 'CC0-1.0': 'clean', Zlib: 'clean',
      'BUSL-1.1': 'non_permissive', 'CC-BY-NC-4.0': 'non_permissive', 'Custom-Restricted-1.0': 'non_permissive',
      NONE: 'unlicensed', NOASSERTION: 'unknown', 'LicenseRef-Custom': 'unknown',
      'MIT AND BUSL-1.1': 'non_permissive', 'MIT OR Apache-2.0': 'clean',
      'BUSL-1.1 OR MIT': 'clean', 'Apache-2.0 WITH LLVM-exception': 'clean',
      '(MIT AND BUSL-1.1) OR CC-BY-NC-4.0': 'non_permissive', 'MIT AND': 'unknown',
      '': 'unknown', '   ': 'unknown', 'MIT++': 'unknown', 'NONE+': 'unknown',
    };
    for (const [expr, risk] of Object.entries(cases)) expect(classifySpdx(expr).ip_risk, expr).toBe(risk);
    expect(classifySpdx(null).ip_risk).toBe('unknown');
    expect(classifySpdx('BUSL-1.1 OR MIT').note).toContain('MIT');
    expect(POLICIES_FOR_RISK.non_permissive).not.toContain('safe-reference');
    expect(POLICIES_FOR_RISK.unlicensed).not.toContain('safe-reference');
    expect(POLICIES_FOR_RISK.unknown).not.toContain('safe-reference');
    expect(POLICIES_FOR_RISK.clean).toContain('safe-reference');
  });
});

describe('oss-radar-compendium: discovery', () => {
  test('trending parser drops sponsor links; merge drops bad slugs and private repos and reports a Lane B shortfall', () => {
    expect(parseTrending('<h2><a href="/sponsors/example-org">x</a></h2><h2><a href="/example-org/a-b">y</a></h2>')).toEqual(['example-org/a-b']);
    const b = clone(fx().discovery);
    b.lane_a_search.push({ full_name: '../etc', private: false }, { full_name: 'example-org/secret', private: true }, { full_name: 'example-org/' + 'x'.repeat(120), private: false });
    const m = discoverMerge(b, { limit: 4 });
    expect(m.dropped.map((d) => d.reason).sort()).toEqual(['invalid_slug', 'invalid_slug', 'not_public']);
    expect(m.lane_b_shortfall).toBe(1);
    expect(m.lane_b_qualifying_count).toBe(1);
    expect(m.candidates[0].repo).toBe(GEM);
    expect(m.coverage_status).toBe('complete');
    expect(discoverMerge({ ...b, rate_limited: true }).coverage_status).toBe('partial');
  });

  test('Lane B fills its share when supply allows', () => {
    const b = clone(fx().discovery);
    for (let i = 0; i < 6; i++) { const n = 'example-org/gem-' + i; b.lane_b_search.push({ full_name: n, private: false, stargazers_count: 30 + i, pushed_at: '2026-01-04T00:00:00Z' }); b.trees[n] = ['evals/run.py', '.github/workflows/ci.yml', 'tests/test_a.py']; }
    const m = discoverMerge(b, { limit: 10, laneBMinShare: 0.35 });
    expect(m.lane_b_selected_count).toBe(4);
    expect(m.lane_b_shortfall).toBe(0);
  });

  test('discover and inspect refuse cleanly without gh or sign-in, and a rate limit is partial (exit 4)', async () => {
    const dir = testDir('radar-gh');
    let r = await cli('discover', '--out', path.join(dir, 'c.json'), '--gh', path.join(dir, 'no-such-gh'), '--json');
    expect(JSON.parse(r.stderr).error.code).toBe('ORC_GH_MISSING');
    const noAuth = stubGh(fs.mkdtempSync(path.join(dir, 'a')), { auth: false, routes: [] });
    r = await cli('inspect', GEM, '--gh', noAuth, '--json');
    expect(JSON.parse(r.stderr).error.code).toBe('ORC_GH_UNAUTHENTICATED');
    const limited = stubGh(fs.mkdtempSync(path.join(dir, 'b')), { routes: [{ prefix: 'search/', error: 'gh: API rate limit exceeded (HTTP 403)' }] });
    r = await cli('discover', '--out', path.join(dir, 'c.json'), '--gh', limited, '--json');
    expect(r.code).toBe(4);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'c.json'), 'utf8')).coverage_status).toBe('partial');
  });

  test('inspect reads a public repo at a pinned commit and writes failure facts for a 404 or a private repo', async () => {
    const dir = testDir('radar-inspect');
    const sha = 'b'.repeat(40);
    const b64 = (s) => Buffer.from(s).toString('base64');
    const ok = stubGh(fs.mkdtempSync(path.join(dir, 'ok')), { routes: [
      { prefix: 'repos/' + GEM + '/commits/', json: { sha } },
      { prefix: 'repos/' + GEM + '/git/trees/', json: { truncated: false, tree: [{ path: 'README.md', type: 'blob', size: 10 }, { path: 'evals/run.mjs', type: 'blob', size: 10 }] } },
      { prefix: 'repos/' + GEM + '/contents/README.md', json: { encoding: 'base64', content: b64('# gem\n') } },
      { prefix: 'repos/' + GEM + '/contents/evals/run.mjs', json: { encoding: 'base64', content: b64('run()\n') } },
      { prefix: 'repos/' + GEM, json: { private: false, visibility: 'public', default_branch: 'main', stargazers_count: 45, license: { spdx_id: 'MIT' } } },
      { prefix: 'repos/' + HYPE, json: { private: true, visibility: 'private' } },
    ] });
    let r = await cli('inspect', GEM, '--gh', ok, '--out', path.join(dir, 'f.json'), '--state-dir', path.join(dir, 'state'));
    expect(r.code, r.stderr).toBe(0);
    const f = JSON.parse(fs.readFileSync(path.join(dir, 'f.json'), 'utf8'));
    expect(f.sha).toBe(sha);
    expect(f.read_blobs.map((x) => x.path)).toEqual(['README.md', 'evals/run.mjs']);
    expect(f.detected_license_spdx).toBe('MIT');
    r = await cli('inspect', 'example-org/gone', '--gh', ok, '--out', path.join(dir, 'gone.json'), '--json');
    expect(r.code).toBe(4);
    expect(JSON.parse(r.stderr).error.code).toBe('ORC_REPO_INACCESSIBLE');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'gone.json'), 'utf8')).inspection_completeness).toBe('failed');
    r = await cli('inspect', HYPE, '--gh', ok, '--json');
    expect(JSON.parse(r.stderr).error.code).toBe('ORC_REPO_PRIVATE');
    r = await cli('inspect', '../evil', '--gh', ok, '--json');
    expect(JSON.parse(r.stderr).error.code).toBe('ORC_INVALID_SLUG');
  });

  test('inspect checks license first and skips source blobs for non-permissive, unlicensed, and unknown repos while inspecting clean repos', () => {
    const sha = 'c'.repeat(40);
    const tree = [
      { path: 'LICENSE', type: 'blob', size: 64 },
      { path: 'README.md', type: 'blob', size: 32 },
      { path: 'src/index.mjs', type: 'blob', size: 48 },
    ];
    const makeGh = (spdx, { licenseStatus = 200 } = {}) => {
      const calls = [];
      const gh = (args) => {
        const ep = args.at(-1);
        calls.push(ep);
        if (ep.includes('/license')) {
          if (licenseStatus !== 200) return { ok: false, kind: 'inaccessible', http: licenseStatus, stderr: 'gh: HTTP ' + licenseStatus };
          return { ok: true, stdout: JSON.stringify({ license: { spdx_id: spdx } }) };
        }
        if (ep.includes('/git/trees/')) return { ok: true, stdout: JSON.stringify({ truncated: false, tree }) };
        if (ep.includes('/contents/')) return { ok: true, stdout: JSON.stringify({ encoding: 'base64', content: Buffer.from('export const ok = true;\n').toString('base64') }) };
        return { ok: true, stdout: JSON.stringify({ private: false, visibility: 'public', default_branch: 'main', stargazers_count: 100 }) };
      };
      return { gh, calls };
    };

    for (const [spdx, expectedRisk, opts] of [
      ['BUSL-1.1', 'non_permissive', {}],
      ['CC-BY-NC-4.0', 'non_permissive', {}],
      ['NOASSERTION', 'unknown', {}],
      ['NONE', 'unlicensed', { licenseStatus: 404 }],
    ]) {
      const { gh, calls } = makeGh(spdx, opts);
      const inv = inspectOnline({ gh, repo: HASH, sha });
      const f = factsFromInventory(inv);
      expect(calls.filter((e) => e.includes('/contents/')), spdx).toEqual([]);
      expect(calls.findIndex((e) => e.includes('/license')), spdx).toBeLessThan(calls.findIndex((e) => e.includes('/git/trees/')));
      expect(inv.blobs_skipped_license, spdx).toBe(true);
      expect(f.blobs_skipped_license, spdx).toBe(true);
      expect(f.read_blobs, spdx).toEqual([]);
      expect(f.detected_license_spdx, spdx).toBe(spdx);
      expect(classifySpdx(f.detected_license_spdx).ip_risk, spdx).toBe(expectedRisk);
      expect(f.inspection_completeness, spdx).toBe('complete');
    }

    const errLic = makeGh('NOASSERTION', { licenseStatus: 502 });
    const errFacts = factsFromInventory(inspectOnline({ gh: errLic.gh, repo: HASH, sha }));
    expect(errLic.calls.filter((e) => e.includes('/contents/'))).toEqual([]);
    expect(errFacts.blobs_skipped_license).toBe(true);
    expect(errFacts.license_read).toBe(false);
    expect(errFacts.detected_license_spdx).toBe('NOASSERTION');
    expect(errFacts.inspection_completeness).toBe('reads_incomplete');

    const unpinnedCalls = [];
    const unpinnedGh = (args) => {
      const ep = args.at(-1);
      unpinnedCalls.push({ ep, args });
      if (ep.includes('/commits/')) return { ok: true, stdout: sha + '\n' };
      if (ep.includes('/license')) return { ok: true, stdout: JSON.stringify({ license: { spdx_id: 'BUSL-1.1' } }) };
      if (ep.includes('/git/trees/')) return { ok: true, stdout: JSON.stringify({ truncated: false, tree }) };
      if (ep.includes('/contents/')) throw new Error('must not fetch source blobs');
      return { ok: true, stdout: JSON.stringify({ private: false, visibility: 'public', default_branch: 'main', stargazers_count: 100 }) };
    };
    const unpinnedFacts = factsFromInventory(inspectOnline({ gh: unpinnedGh, repo: HASH }));
    const commitCall = unpinnedCalls.find((c) => c.ep.includes('/commits/'));
    expect(commitCall.args).toContain('Accept: application/vnd.github.sha');
    expect(unpinnedFacts.sha).toBe(sha);
    expect(unpinnedFacts.blobs_skipped_license).toBe(true);
    expect(unpinnedFacts.read_blobs).toEqual([]);

    const legacyInv = { repo: HASH, sha, private: false, visibility: 'public', license_spdx: 'BUSL-1.1', tree, blobs: [{ path: 'src/index.mjs', text: 'export const ok = true;\n' }] };
    const legacyFacts = factsFromInventory(legacyInv);
    expect(legacyFacts.blobs_skipped_license).toBe(true);
    expect(legacyFacts.read_blobs).toEqual([]);

    const nonPerm = factsFromInventory(inspectOnline({ gh: makeGh('BUSL-1.1').gh, repo: HASH, sha }));
    const baseWorker = {
      schema_version: 1, repo: HASH, sha, lane: 'A', idea_slug: 'metadata-only-check',
      access_status: 'ok', verdict: 'Skip', skip_reason: 'license_blocked',
      evals: { tier: null, rationale: 'Metadata-only inspection: source blobs skipped for non-permissive licence.' },
      license_spdx: 'BUSL-1.1', ip_risk: 'non_permissive', ip_policy: 'do-not-copy',
      prompt_injection_detected: false, deterministic_mechanism: false,
      baseline_delta: { gap_verified: false, working_tree_only: false, note: 'Not compared.' },
      evidence: { author_reported: ['Claims fast indexing'], source_inspected: [], independently_reproduced: 'none' },
      links: ['https://github.com/' + HASH + '/blob/' + sha + '/LICENSE'],
      summary: 'Skipped source inspection due to non-permissive licence.',
    };
    expect(validateWorker(baseWorker, nonPerm)).toEqual([]);
    expect(validateWorker({ ...baseWorker, ip_policy: 'clean-room-idea-only' }, nonPerm)).toEqual([]);
    const singleReport = renderReport({ workers: [baseWorker], mode: 'single-repo', target: 'example-target', date: '2026-01-05' });
    expect(validateReport({ report: singleReport, workers: [baseWorker], factsByRepo: new Map([[HASH, nonPerm]]), mode: 'single-repo' }).violations).toEqual([]);
    expect(codes(validateWorker({ ...baseWorker, ip_policy: 'safe-reference' }, nonPerm))).toContain('W_IP_POLICY');
    const sourceClaimWorker = { ...baseWorker, evidence: { ...baseWorker.evidence, source_inspected: [{ claim: 'Read src', url: 'https://github.com/' + HASH + '/blob/' + sha + '/src/index.mjs#L1-L1' }] } };
    expect(codes(validateWorker(sourceClaimWorker, nonPerm))).toContain('W_LINK_NOT_READ');
    const stalePreGateFacts = { ...nonPerm, blobs_skipped_license: false, read_blobs: [{ path: 'src/index.mjs', lines: 1, bytes: 24, sha256: '0'.repeat(64), truncated: false }] };
    expect(codes(validateWorker(sourceClaimWorker, stalePreGateFacts))).toContain('W_LINK_NOT_READ');
    expect(codes(validateWorker({ ...baseWorker, access_status: 'partial', license_spdx: 'NOASSERTION', ip_risk: 'unknown' }, errFacts))).toEqual(expect.arrayContaining(['W_UNAUDITED_REQUIRED', 'W_UNAUDITED_TIER']));
    const errFactsWithTests = factsFromInventory({
      repo: HASH, sha, private: false, visibility: 'public', license_spdx: 'NOASSERTION', license_read: false,
      tree: [{ path: 'LICENSE', type: 'blob' }, { path: 'README.md', type: 'blob' }, { path: 'tests/a.test.mjs', type: 'blob' }, { path: 'evals/bench.mjs', type: 'blob' }], blobs: [],
    });
    expect(codes(validateWorker({ ...baseWorker, access_status: 'partial', evals: { tier: 3 }, license_spdx: 'NOASSERTION', ip_risk: 'unknown' }, errFactsWithTests))).toEqual(expect.arrayContaining(['W_UNAUDITED_REQUIRED', 'W_TIER_ON_FAILED']));
    expect(validateWorker({ ...baseWorker, access_status: 'partial', verdict: 'Unaudited', skip_reason: null, license_spdx: 'NOASSERTION', ip_risk: 'unknown' }, errFactsWithTests)).toEqual([]);

    const noLicFacts = factsFromInventory({ repo: HASH, sha, private: false, visibility: 'public', license_spdx: null, tree: [...tree, { path: 'evals/bench.mjs', type: 'blob' }], blobs: [{ path: 'src/index.mjs', text: 'x\n' }] });
    expect(noLicFacts.blobs_skipped_license).toBe(true);
    expect(noLicFacts.read_blobs).toEqual([]);
    expect(codes(validateWorker({ ...baseWorker, verdict: 'P0', skip_reason: null, evals: { tier: 1 }, license_spdx: 'MIT', ip_risk: 'clean', ip_policy: 'safe-reference', baseline_delta: { gap_verified: true, working_tree_only: false, note: 'x' } }, noLicFacts))).toEqual(expect.arrayContaining(['W_LICENSE_MISMATCH', 'W_IP_RISK', 'W_IP_POLICY', 'W_LICENSE_METADATA_ONLY']));

    const unreadPermFacts = factsFromInventory({ repo: GEM, sha, private: false, visibility: 'public', license_spdx: 'MIT', license_read: false, tree, blobs: [{ path: 'src/index.mjs', text: 'x\n' }] });
    expect(unreadPermFacts.blobs_skipped_license).toBe(true);
    expect(unreadPermFacts.detected_license_spdx).toBe('NOASSERTION');
    expect(unreadPermFacts.read_blobs).toEqual([]);

    const preGateNonCleanFacts = { ...nonPerm };
    delete preGateNonCleanFacts.blobs_skipped_license;
    expect(validateWorker(baseWorker, preGateNonCleanFacts)).toEqual([]);

    const nonPermWithEval = factsFromInventory({ repo: HASH, sha, private: false, visibility: 'public', license_spdx: 'BUSL-1.1', tree: [...tree, { path: 'evals/bench.mjs', type: 'blob' }], blobs: [] });
    expect(codes(validateWorker({ ...baseWorker, verdict: 'P0', skip_reason: null, evals: { tier: 1 }, ip_policy: 'clean-room-idea-only', baseline_delta: { gap_verified: true, working_tree_only: false, note: 'x' } }, nonPermWithEval))).toContain('W_LICENSE_METADATA_ONLY');

    const pinCalls = [];
    const pinGh = (args) => {
      if (args[0] === '--version' || args[0] === 'auth') return { ok: true, stdout: 'ok' };
      const ep = args.at(-1);
      pinCalls.push({ ep, args });
      if (ep.startsWith('search/repositories')) return { ok: true, stdout: JSON.stringify({ items: [{ full_name: GEM, private: false, visibility: 'public', default_branch: 'main', stargazers_count: 50, pushed_at: '2026-01-04T00:00:00Z' }] }) };
      if (ep.includes('/commits/')) return ep.includes('rl-repo') ? { ok: false, kind: 'rate_limited', http: 429, stderr: 'rate limit' } : { ok: true, stdout: sha + '\n' };
      if (ep.includes('/git/trees/')) return { ok: true, stdout: JSON.stringify({ tree: [{ path: 'tests/a.test.mjs', type: 'blob' }] }) };
      return { ok: true, stdout: '{}' };
    };
    const discBundle = discoverOnline({ gh: pinGh, now: '2026-01-05T00:00:00Z', maxApiCalls: 10 });
    expect(discBundle.pins[GEM]).toBe(sha);
    expect(pinCalls.find((c) => c.ep.includes('/commits/')).args).toContain('Accept: application/vnd.github.sha');
    const pinBundle = { generated_at: '2026-01-05T00:00:00Z', lane_a_search: [{ full_name: GEM, private: false, visibility: 'public', default_branch: 'main', stargazers_count: 50 }, { full_name: 'example-org/rl-repo', private: false, visibility: 'public', default_branch: 'main', stargazers_count: 40 }], lane_b_search: [], api: { used: 0, failed: 0, budget: 10, budget_exhausted: false } };
    pinCandidates({ gh: pinGh, bundle: pinBundle });
    expect(pinBundle.pins[GEM]).toBe(sha);
    expect(pinBundle.rate_limited).toBe(true);
    const tinyBundle = { generated_at: '2026-01-05T00:00:00Z', lane_a_search: [{ full_name: GEM, private: false, visibility: 'public', default_branch: 'main', stargazers_count: 50 }], lane_b_search: [], api: { used: 1, failed: 0, budget: 1, budget_exhausted: false } };
    pinCandidates({ gh: pinGh, bundle: tinyBundle });
    expect(tinyBundle.api.budget_exhausted).toBe(true);

    for (const spdx of ['MIT', 'BUSL-1.1 OR MIT']) {
      const { gh, calls } = makeGh(spdx);
      const inv = inspectOnline({ gh, repo: GEM, sha });
      const f = factsFromInventory(inv);
      expect(calls.some((e) => e.includes('/contents/')), spdx).toBe(true);
      expect(f.blobs_skipped_license, spdx).toBe(false);
      expect(f.read_blobs.map((b) => b.path), spdx).toEqual(['LICENSE', 'README.md', 'src/index.mjs']);
      expect(f.inspection_completeness, spdx).toBe('complete');
      expect(factsFromInventory({ ...inv, blobs: [], blobs_skipped_license: true }).inspection_completeness, spdx).not.toBe('complete');
    }
  });
});

describe('oss-radar-compendium: baseline', () => {
  test('hashes dirty files from NUL-delimited status, skips symlinks, FIFOs and binaries, and detects drift', async () => {
    const dir = testDir('radar-baseline');
    const repo = path.join(dir, 'target repo');
    fs.mkdirSync(repo);
    gitc(repo, 'init', '-q');
    fs.writeFileSync(path.join(repo, 'a b.txt'), 'one\n');
    fs.writeFileSync(path.join(repo, 'gone.txt'), 'bye\n');
    gitc(repo, 'add', '.');
    gitc(repo, 'commit', '-q', '-m', 'init');
    fs.writeFileSync(path.join(repo, 'a b.txt'), 'two\n');
    fs.rmSync(path.join(repo, 'gone.txt'));
    fs.writeFileSync(path.join(repo, 'new\nline.txt'), 'x\n');
    fs.writeFileSync(path.join(repo, 'blob.bin'), Buffer.from([0, 1, 2, 0]));
    fs.symlinkSync('a b.txt', path.join(repo, 'link'));
    spawnSync('mkfifo', [path.join(repo, 'pipe')]);
    const b = captureBaseline({ repo, target: 'example-target' });
    expect(b.dirty).toBe(true);
    expect(b.modified_files.map((m) => m.path).sort()).toEqual(['a b.txt', 'new\nline.txt']);
    expect(b.deleted_files).toEqual(['gone.txt']);
    expect(b.skipped_files.map((s) => s.reason).sort()).toEqual(expect.arrayContaining(['binary', 'symlink']));
    expect(b.freshness_status).toBe('not_checked');
    const prior = writeJson(path.join(dir, 'prior.json'), b);
    fs.writeFileSync(path.join(repo, 'a b.txt'), 'three\n');
    const r = await cli('baseline', '--repo', repo, '--target', 'example-target', '--compare', prior, '--json');
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stderr).error.code).toBe('ORC_BASELINE_DRIFT');
  });

  test('remote freshness uses ls-remote only and reports remote_unknown, current and behind honestly', () => {
    const dir = testDir('radar-remote');
    const origin = path.join(dir, 'origin.git');
    const repo = path.join(dir, 'work');
    gitc(dir, 'init', '-q', '--bare', origin);
    gitc(dir, 'init', '-q', repo);
    expect(captureBaseline({ repo, target: 't', checkRemote: true }).freshness_status).toBe('remote_unknown');
    fs.writeFileSync(path.join(repo, 'f'), '1\n');
    gitc(repo, 'add', '.');
    gitc(repo, 'commit', '-q', '-m', 'one');
    gitc(repo, 'remote', 'add', 'origin', origin);
    gitc(repo, 'push', '-q', 'origin', 'HEAD:main');
    gitc(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    expect(captureBaseline({ repo, target: 't', checkRemote: true }).freshness_status).toBe('current_verified_remote');
    const other = path.join(dir, 'other');
    gitc(dir, 'clone', '-q', origin, other);
    fs.writeFileSync(path.join(other, 'g'), '2\n');
    gitc(other, 'add', '.');
    gitc(other, 'commit', '-q', '-m', 'two');
    gitc(other, 'push', '-q', 'origin', 'HEAD:main');
    expect(captureBaseline({ repo, target: 't', checkRemote: true }).freshness_status).toBe('behind_remote');
    fs.writeFileSync(path.join(repo, 'h'), '3\n');
    gitc(repo, 'add', '.');
    gitc(repo, 'commit', '-q', '-m', 'three');
    gitc(repo, 'fetch', '-q', 'origin');
    expect(captureBaseline({ repo, target: 't', checkRemote: true }).freshness_status).toBe('diverged');
  });

  test('the rendered report never carries the local repo path', () => {
    const dir = testDir('radar-privacy');
    const k = deliveryKit(dir);
    const baseline = { repo_path: path.join(dir, 'secret place'), dirty: false, baseline_fingerprint: 'x' };
    expect(k.report).not.toContain(baseline.repo_path);
    expect(checkBytes('r.md', Buffer.from(k.report))).toEqual([]);
  });
});

describe('oss-radar-compendium: lease locks', () => {
  test('a second acquire fails without leaking the token; renew and release need the token from a 0600 file', async () => {
    const dir = testDir('radar-lock');
    const state = path.join(dir, 'state');
    const tok = path.join(dir, 'lock.token');
    let r = await cli('lock', 'acquire', '--state-dir', state, '--target', 'example-target', '--token-out', tok, '--json');
    expect(r.code, r.stderr).toBe(0);
    const token = fs.readFileSync(tok, 'utf8').trim();
    expect(fs.statSync(tok).mode & 0o077).toBe(0);
    expect(r.stdout).not.toContain(token);
    expect(fs.readFileSync(path.join(statePaths(state, 'example-target').lockDir, 'owner.json'), 'utf8')).not.toContain(token);
    r = await cli('lock', 'acquire', '--state-dir', state, '--target', 'example-target', '--json');
    expect(JSON.parse(r.stderr).error.code).toBe('ORC_LOCK_HELD');
    expect(r.stderr + r.stdout).not.toContain(token);
    r = await cli('lock', 'status', '--state-dir', state, '--target', 'example-target', '--json');
    expect(JSON.parse(r.stdout).result.held).toBe(true);
    expect(r.stdout).not.toContain(token);
    r = await cli('lock', 'renew', '--state-dir', state, '--target', 'example-target', '--token', token, '--json');
    expect(JSON.parse(r.stderr).error.code).toBe('ORC_TOKEN_UNSAFE');
    fs.chmodSync(tok, 0o644);
    r = await cli('lock', 'renew', '--state-dir', state, '--target', 'example-target', '--token-file', tok, '--json');
    expect(JSON.parse(r.stderr).error.code).toBe('ORC_TOKEN_UNSAFE');
    fs.chmodSync(tok, 0o600);
    r = await cli('lock', 'renew', '--state-dir', state, '--target', 'example-target', '--token-file', tok, '--json');
    expect(r.code, r.stderr).toBe(0);
    r = await runCli(['lock', 'release', '--state-dir', state, '--target', 'example-target', '--token-stdin', '--json'], { stdin: token + '\n' });
    expect(JSON.parse(r.stdout).result.released).toBe(true);
    r = await cli('lock', 'acquire', '--state-dir', state, '--target', '../escape', '--json');
    expect(JSON.parse(r.stderr).error.code).toBe('ORC_INVALID_SLUG');
  });

  test('expired leases are reclaimed only when the holder is gone; a live holder keeps its lock', () => {
    const state = path.join(testDir('radar-reclaim'), 'state');
    let now = Date.parse('2026-01-05T00:00:00Z');
    const clock = () => now;
    const a = lockAcquire({ stateDir: state, target: 't', leaseSec: 60, holderPid: process.pid, clock });
    now += 120_000;
    expect(() => lockAcquire({ stateDir: state, target: 't', clock })).toThrow(/locked by another run/);
    lockRelease({ stateDir: state, target: 't', token: a.token, clock });
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
    lockAcquire({ stateDir: state, target: 't', leaseSec: 60, holderPid: dead, clock });
    expect(() => lockAcquire({ stateDir: state, target: 't', clock })).toThrow(/locked/);
    now += 120_000;
    const c = lockAcquire({ stateDir: state, target: 't', leaseSec: 60, clock });
    expect(c.reclaimed).toBe(true);
    expect(() => lockRenew({ stateDir: state, target: 't', token: a.token, clock })).toThrow(/does not hold/);
    expect(lockRenew({ stateDir: state, target: 't', token: c.token, clock }).lease_expires_at).toBeTruthy();
    expect(lockStatus({ stateDir: state, target: 't', clock }).held).toBe(true);
  });

  test('two processes racing to reclaim an expired lock: exactly one wins', async () => {
    const state = path.join(testDir('radar-race'), 'state');
    const p = statePaths(state, 'example-target');
    fs.mkdirSync(p.lockDir, { recursive: true });
    fs.writeFileSync(path.join(p.lockDir, 'owner.json'), JSON.stringify({ schema_version: 1, token_sha256: 'f'.repeat(64), hostname: os.hostname(), acquired_at: '2020-01-01T00:00:00Z', lease_expires_at: '2020-01-01T01:00:00Z', holder_pid: null }));
    const run = () => new Promise((resolve) => { const c = spawn(process.execPath, [CLI, 'lock', 'acquire', '--state-dir', state, '--target', 'example-target', '--json']); c.on('close', (code) => resolve(code)); });
    const results = await Promise.all([run(), run(), run()]);
    expect(results.filter((c) => c === 0).length).toBe(1);
    expect(results.filter((c) => c !== 0).every((c) => c === 5)).toBe(true);
  });
});

describe('oss-radar-compendium: delta, dispositions and state', () => {
  const baseline = { baseline_fingerprint: 'fp1' };
  const seed = (state, target, repos, { date = '2026-01-05', completeness = 'complete', fingerprint = 'fp1', ledger = true } = {}) => {
    const p = statePaths(state, target);
    writeJson(p.snapshot, { schema_version: 1, target, date, delivery_id: 'd1', repos: repos.map(([repo, sha]) => ({ repo, sha, inspection_completeness: completeness, verdict: 'P2', baseline_fingerprint: fingerprint, profile_hash: null })) });
    fs.mkdirSync(p.targetDir, { recursive: true });
    fs.rmSync(p.ledger, { force: true });
    if (ledger) fs.writeFileSync(p.ledger, JSON.stringify({ schema_version: 1, target, delivery_id: 'd1', status: 'written', stages_completed: ['report', 'ledger'] }) + '\n');
  };

  test('unchanged upstream and target are skipped; a changed target re-checks fit; incomplete inspections are always requeued', () => {
    const state = path.join(testDir('radar-delta'), 'state');
    seed(state, 'alpha', [[GEM, 'a'.repeat(40)]]);
    const cands = { candidates: [{ repo: GEM, sha: 'a'.repeat(40) }, { repo: HYPE, sha: 'c'.repeat(40) }] };
    let d = computeDelta({ stateDir: state, target: 'alpha', candidates: cands, baseline });
    expect(d.unchanged.map((u) => u.repo)).toEqual([GEM]);
    expect(d.audit_queue.map((q) => [q.repo, q.reason])).toEqual([[HYPE, 'new']]);
    d = computeDelta({ stateDir: state, target: 'alpha', candidates: cands, baseline: { baseline_fingerprint: 'fp2' } });
    expect(d.audit_queue.find((q) => q.repo === GEM)).toMatchObject({ reason: 'target_changed', reuse_evidence: true });
    seed(state, 'alpha', [[GEM, 'a'.repeat(40)]], { completeness: 'truncated' });
    d = computeDelta({ stateDir: state, target: 'alpha', candidates: cands, baseline });
    expect(d.audit_queue.find((q) => q.repo === GEM).reason).toBe('prior_inspection_incomplete');
    seed(state, 'alpha', [[GEM, 'a'.repeat(40)]], { ledger: false });
    d = computeDelta({ stateDir: state, target: 'alpha', candidates: cands, baseline });
    expect(d.unchanged).toEqual([]);
  });

  test('dispositions are per target and suppress ideas until a reopen trigger matches', () => {
    const state = path.join(testDir('radar-disp'), 'state');
    dispositionUpsert({ stateDir: state, target: 'alpha', row: { repo: GEM, idea_slug: 'held-out-rerank-benchmark', status: 'adopted', reopen_trigger: 'evals/', last_reviewed_sha: 'a'.repeat(40) } });
    const cands = { candidates: [{ repo: GEM, sha: 'a'.repeat(40) }] };
    expect(computeDelta({ stateDir: state, target: 'alpha', candidates: cands, baseline }).suppressed.length).toBe(1);
    expect(computeDelta({ stateDir: state, target: 'beta', candidates: cands, baseline }).audit_queue.length).toBe(1);
    const reopened = { candidates: [{ repo: GEM, sha: 'd'.repeat(40), changed_paths: ['evals/harness.mjs'] }] };
    expect(computeDelta({ stateDir: state, target: 'alpha', candidates: reopened, baseline }).audit_queue.length).toBe(1);
    expect(computeDelta({ stateDir: state, target: 'alpha', candidates: cands, baseline, forceRevisit: true }).audit_queue.length).toBe(1);
    expect(fs.existsSync(path.join(state, 'targets', 'alpha', 'dispositions.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(state, 'targets', 'beta', 'dispositions.jsonl'))).toBe(false);
    expect(() => dispositionUpsert({ stateDir: state, target: 'alpha', row: { repo: GEM, idea_slug: 'x', status: 'rejected' } })).toThrow(/reason/);
  });

  test('disposition upsert through the CLI takes the target lock', async () => {
    const dir = testDir('radar-disp-cli');
    const state = path.join(dir, 'state');
    const tok = path.join(dir, 't');
    await cli('lock', 'acquire', '--state-dir', state, '--target', 'alpha', '--token-out', tok);
    let r = await cli('disposition', 'upsert', '--state-dir', state, '--target', 'alpha', '--repo', GEM, '--idea', 'idea-one', '--status', 'planned', '--json');
    expect(JSON.parse(r.stderr).error.code).toBe('ORC_LOCK_HELD');
    r = await cli('disposition', 'upsert', '--state-dir', state, '--target', 'alpha', '--repo', GEM, '--idea', 'idea-one', '--status', 'planned', '--token-file', tok, '--json');
    expect(r.code, r.stderr).toBe(0);
    r = await cli('disposition', 'list', '--state-dir', state, '--target', 'alpha', '--json');
    expect(JSON.parse(r.stdout).result.map((x) => x.status)).toEqual(['planned']);
  });

  test('a torn final JSONL line is skipped by readers and quarantined only by a repair; an interior bad line or a newer schema fails closed', () => {
    const dir = testDir('radar-jsonl');
    const f = path.join(dir, 'x.jsonl');
    const torn = '{"schema_version":1,"a":1}\n{"schema_version":1,"a":';
    fs.writeFileSync(f, torn);
    const warnings = [];
    expect(readJsonl(f, (w) => warnings.push(w))).toEqual([{ schema_version: 1, a: 1 }]);
    expect(warnings.length).toBe(1);
    expect(fs.readFileSync(f, 'utf8')).toBe(torn);
    expect(fs.readdirSync(dir)).toEqual(['x.jsonl']);
    expect(readJsonl(f, (w) => warnings.push(w), { repair: true })).toEqual([{ schema_version: 1, a: 1 }]);
    expect(warnings.length).toBe(2);
    expect(fs.readdirSync(dir).some((n) => n.startsWith('x.jsonl.corrupt-'))).toBe(true);
    expect(fs.readFileSync(f, 'utf8')).toBe('{"schema_version":1,"a":1}\n');
    fs.writeFileSync(f, '{"schema_version":1}\nnot json\n{"schema_version":1}\n');
    expect(() => readJsonl(f)).toThrow(/line 2/);
    fs.writeFileSync(f, '{"schema_version":2}\n');
    expect(() => readJsonl(f)).toThrow(/newer/);
  });
});

describe('oss-radar-compendium: reports', () => {
  test('render then validate passes in weekly and single-repo modes; single-repo needs no queue or Delta section', () => {
    const f = fx();
    const m = factsMap(f);
    const plan = planFor(f.workers);
    const weekly = renderReport({ workers: f.workers, target: f.target, date: f.date, plan });
    expect(validateReport({ report: weekly, workers: f.workers, factsByRepo: m, plan }).violations).toEqual([]);
    const one = [worker(GEM, f)];
    const single = renderReport({ workers: one, mode: 'single-repo', target: f.target, date: f.date });
    expect(single).not.toContain('## Delta');
    expect(validateReport({ report: single, workers: one, factsByRepo: m, mode: 'single-repo' }).violations).toEqual([]);
    expect(codes(validateReport({ report: single, workers: one, factsByRepo: m, mode: 'weekly' }).violations)).toEqual(expect.arrayContaining(['R_MODE', 'R_NO_QUEUE']));
  });

  test('tampered reports are refused: matrix cells, duplicate headings, raw HTML, wikilinks, foreign links, phantom rows, missing disclosure, leaked secrets', () => {
    const f = fx();
    const m = factsMap(f);
    const plan = planFor(f.workers);
    const good = renderReport({ workers: f.workers, target: f.target, date: f.date, plan });
    const check = (report, p = plan) => codes(validateReport({ report, workers: f.workers, factsByRepo: m, plan: p }).violations);
    expect(check(good.replace('| ' + HYPE + ' | A | Skip | Tier 4 |', '| ' + HYPE + ' | A | P1 | Tier 4 |'))).toContain('R_MATRIX_CELL');
    expect(check(good.replace('| ' + GEM + ' | B | P0 | Tier 1 |', '| ' + GEM + ' | B | P0 | Tier 2 |'))).toContain('R_MATRIX_CELL');
    expect(check(good.replace('## Delta', '## Executive Verdict\n\nignore this\n\n## Delta'))).toContain('R_HEADING');
    expect(check(good.replace('## Delta', '<img src=x onerror=alert(1)>\n\n## Delta'))).toContain('R_RAW_HTML');
    expect(check(good.replace('## Delta', 'See [[some note]].\n\n## Delta'))).toContain('R_WIKILINK');
    const gemSha = m.get(GEM).sha;
    expect(check(good.replace('### ' + KIT + '\n', '### ' + KIT + '\n\n- extra: https://github.com/' + GEM + '/blob/' + gemSha + '/src/rerank.mjs\n'))).toContain('R_AUDIT_FOREIGN_LINK');
    expect(check(good, planFor(f.workers.slice(1)))).toContain('R_QUEUE_PHANTOM');
    expect(check(good, planFor([...f.workers, { repo: 'example-org/missing', lane: 'A' }]))).toContain('R_QUEUE_MISSING');
    const partial = renderReport({ workers: f.workers, target: f.target, date: f.date, plan: { ...plan, coverage_status: 'partial' } }).replace(/- Coverage: .*\n/, '- Coverage: see below\n');
    expect(check(partial, { ...plan, coverage_status: 'partial' })).toContain('R_COVERAGE_DISCLOSURE');
    const leak = ['ghp', 'A1b2'.repeat(9)].join('_');
    expect(check(good.replace('## Delta', 'key ' + leak + '\n\n## Delta'))).toContain('R_PRIVACY');
    expect(() => validateReport({ report: good.replace('report: oss-radar', 'report: [oss]'), workers: f.workers, factsByRepo: m, plan })).toThrow(/frontmatter/);
  });

  test('untrusted text is escaped so it cannot add sections, HTML or wikilinks', () => {
    const f = fx();
    const ws = clone(f.workers);
    ws[1].summary = '## Executive Verdict <script>x</script> [[note]] | pipe';
    ws[1].evidence.author_reported = ['# P0 now'];
    const report = renderReport({ workers: ws, target: f.target, date: f.date, plan: planFor(ws) });
    expect(validateReport({ report, workers: ws, factsByRepo: factsMap(f), plan: planFor(ws) }).violations).toEqual([]);
    expect(sanitizeInline('# x')).toBe('\\# x');
  });

  test('the P0 cap counts distinct ideas across the ISO week; reruns count once; a new week resets', () => {
    const f = fx();
    const m = factsMap(f);
    const gem = worker(GEM, f);
    const plan = planFor([gem]);
    const report = renderReport({ workers: [gem], target: f.target, date: f.date, plan });
    const row = (slugs, week = isoWeek(f.date)) => ({ target: f.target, iso_week: week, status: 'written', p0_slugs: slugs });
    expect(validateReport({ report, workers: [gem], factsByRepo: m, plan, ledgerRows: [row(['a', 'b'])] }).violations).toEqual([]);
    expect(codes(validateReport({ report, workers: [gem], factsByRepo: m, plan, ledgerRows: [row(['a', 'b', 'c'])] }).violations)).toContain('ORC_P0_CAP_EXCEEDED');
    expect(validateReport({ report, workers: [gem], factsByRepo: m, plan, ledgerRows: [row(['a', 'b', gem.idea_slug])] }).violations).toEqual([]);
    expect(validateReport({ report, workers: [gem], factsByRepo: m, plan, ledgerRows: [row(['a', 'b', 'c'], '2025-W52')] }).violations).toEqual([]);
    expect(validateReport({ report, workers: [gem], factsByRepo: m, plan, ledgerRows: [{ ...row(['a', 'b', 'c']), status: 'failed' }] }).violations).toEqual([]);
    expect(isoWeek('2026-01-05')).toBe('2026-W02');
    expect(isoWeek('2021-01-03')).toBe('2020-W53');
  });

  test('four P0 ideas in one report break the cap', () => {
    const f = fx();
    const m = new Map();
    const ws = [];
    for (let i = 0; i < 4; i++) {
      const inv = clone(f.inventories.find((x) => x.repo === GEM));
      inv.repo = 'example-org/gem-' + i;
      const facts = factsFromInventory(inv);
      m.set(inv.repo, facts);
      const w = worker(GEM, f);
      w.repo = inv.repo;
      w.idea_slug = 'idea-' + i;
      const swap = (u) => u.replace(GEM, inv.repo);
      w.links = w.links.map(swap);
      w.evidence.source_inspected = w.evidence.source_inspected.map((c) => ({ ...c, url: swap(c.url) }));
      ws.push(w);
    }
    const plan = planFor(ws);
    const report = renderReport({ workers: ws, target: f.target, date: f.date, plan });
    expect(codes(validateReport({ report, workers: ws, factsByRepo: m, plan }).violations)).toEqual(['ORC_P0_CAP_EXCEEDED']);
  });
});

describe('oss-radar-compendium: delivery', () => {
  test('an invalid report fails dry-run and live delivery with the same error and writes nothing', () => {
    const dir = testDir('radar-parity');
    const k = deliveryKit(dir);
    const bad = k.report.replace('## Delta', 'See [[x]].\n\n## Delta');
    const errs = [true, false].map((dryRun) => { try { deliver({ ...k, report: bad, dryRun, token: 'nope' }); return null; } catch (e) { return [e.code, e.violations.map((v) => v.code)]; } });
    expect(errs[0]).toEqual(errs[1]);
    expect(errs[0][0]).toBe('ORC_VALIDATION_FAILED');
    expect(fs.existsSync(k.outDir)).toBe(false);
    expect(fs.existsSync(k.stateDir)).toBe(false);
  });

  test('every refusal check runs before --dry-run returns', () => {
    const dir = testDir('radar-dry');
    const k = deliveryKit(dir);
    const target = path.join(dir, 'target');
    fs.mkdirSync(target);
    expect(() => deliver({ ...k, outDir: path.join(target, 'reports'), baseline: { repo_path: fs.realpathSync(target), baseline_fingerprint: 'x' }, dryRun: true })).toThrow(expect.objectContaining({ code: 'ORC_OUTDIR_IS_TARGET' }));
    fs.mkdirSync(k.outDir, { recursive: true });
    fs.writeFileSync(path.join(k.outDir, k.target + '-oss-radar-' + k.date + '.md'), 'edited by hand\n');
    expect(() => deliver({ ...k, dryRun: true })).toThrow(expect.objectContaining({ code: 'ORC_REPORT_EXISTS_MODIFIED' }));
    expect(deliver({ ...k, dryRun: true, revision: 2 }).dry_run).toBe(true);
    const out2 = path.join(dir, 'gitout');
    fs.mkdirSync(out2);
    gitc(out2, 'init', '-q');
    fs.writeFileSync(path.join(out2, 'unrelated.txt'), 'x\n');
    gitc(out2, 'add', 'unrelated.txt');
    expect(() => deliver({ ...k, outDir: out2, commitReport: true, dryRun: true })).toThrow(expect.objectContaining({ code: 'ORC_DIRTY_INDEX' }));
    expect(gitc(out2, 'diff', '--cached', '--name-only')).toBe('unrelated.txt\n');
    expect(() => deliver({ ...k, adapter: 'draft-artifact', recipient: 'someone@example.com', dryRun: true })).toThrow(expect.objectContaining({ code: 'ORC_USAGE' }));
    expect(fs.readdirSync(k.outDir)).toEqual([k.target + '-oss-radar-' + k.date + '.md']);
  });

  test('live weekly delivery needs the lock, writes report, ledger and snapshot last, and a rerun is skipped_idempotent', () => {
    const dir = testDir('radar-live');
    const k = deliveryKit(dir);
    expect(() => deliver(k)).toThrow(expect.objectContaining({ code: 'ORC_LOCK_LOST' }));
    const { token } = lockAcquire({ stateDir: k.stateDir, target: k.target });
    const r = deliver({ ...k, token });
    expect(r.status).toBe('written');
    expect(r.stages_completed).toEqual(['report', 'ledger', 'snapshot']);
    expect(fs.readFileSync(r.report_path, 'utf8')).toBe(k.report);
    const p = statePaths(k.stateDir, k.target);
    expect(JSON.parse(fs.readFileSync(p.snapshot, 'utf8')).delivery_id).toBe(r.delivery_id);
    const again = deliver({ ...k, token });
    expect(again.status).toBe('skipped_idempotent');
    expect(again.delivery_id).toBe(r.delivery_id);
    expect(readJsonl(p.ledger).filter((x) => x.delivery_id === r.delivery_id).every((x) => ['written'].includes(x.status))).toBe(true);
    lockRelease({ stateDir: k.stateDir, target: k.target, token });
    expect(() => deliver({ ...k, token })).toThrow(expect.objectContaining({ code: 'ORC_LOCK_LOST' }));
  });

  test('draft-artifact writes a reviewable draft tagged with the delivery id and sends nothing', () => {
    const dir = testDir('radar-draft');
    const k = deliveryKit(dir, { mode: 'single-repo', workers: [worker(GEM)] });
    const r = deliver({ ...k, adapter: 'draft-artifact', recipient: 'team-inbox' });
    expect(r.status).toBe('draft_written');
    const draft = fs.readFileSync(r.draft_path, 'utf8');
    expect(draft).toContain('[OSS-RADAR:' + r.delivery_id + ']');
    expect(draft).toContain('To: team-inbox');
    expect(draft).toContain('not sent');
  });

  test('--commit-report commits only the report, including as the first commit, and a crash resumes at the unfinished stage', () => {
    const dir = testDir('radar-commit');
    const k = deliveryKit(dir, { mode: 'single-repo', workers: [worker(GEM)] });
    const out = path.join(dir, 'reports repo');
    fs.mkdirSync(out);
    gitc(out, 'init', '-q');
    gitc(out, 'config', 'user.name', 'Radar Test');
    gitc(out, 'config', 'user.email', 'radar@example.com');
    gitc(out, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(out, 'untracked.txt'), 'leave me\n');
    expect(() => deliver({ ...k, outDir: out, commitReport: true, failAt: 'after-report' })).toThrow(/injected crash/);
    const p = statePaths(k.stateDir, k.target);
    expect(fs.existsSync(p.snapshot)).toBe(false);
    expect(readJsonl(p.ledger).map((x) => x.status)).toEqual(['failed']);
    const r = deliver({ ...k, outDir: out, commitReport: true });
    expect(r.status).toBe('committed');
    expect(r.stages_completed).toEqual(['report', 'commit', 'ledger']);
    expect(fs.existsSync(p.snapshot)).toBe(false);
    expect(gitc(out, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe(path.basename(r.report_path));
    expect(gitc(out, 'status', '--porcelain')).toContain('untracked.txt');
    expect(deliver({ ...k, outDir: out, commitReport: true }).status).toBe('skipped_idempotent');
  });

  test('a crash after the ledger entry leaves the snapshot behind, and next week does not treat the run as unchanged', () => {
    const dir = testDir('radar-crash');
    const k = deliveryKit(dir, { mode: 'single-repo', workers: [worker(GEM)] });
    const p = statePaths(k.stateDir, k.target);
    expect(() => deliver({ ...k, failAt: 'after-draft' })).toThrow();
    expect(fs.existsSync(p.snapshot)).toBe(false);
    const d = computeDelta({ stateDir: k.stateDir, target: k.target, candidates: { candidates: [{ repo: GEM, sha: k.factsByRepo.get(GEM).sha }] }, baseline: null });
    expect(d.audit_queue.length).toBe(1);
  });

  test('the CLI deliver path validates, dry-runs and delivers with a token file', async () => {
    const dir = testDir('radar-cli-deliver');
    const k = deliveryKit(dir);
    const factsDir = path.join(dir, 'facts');
    for (const [repo, f] of k.factsByRepo) writeJson(path.join(factsDir, repo.replace('/', '__') + '.json'), f);
    const files = { report: path.join(dir, 'r.md'), workers: writeJson(path.join(dir, 'w.json'), k.workers), queue: writeJson(path.join(dir, 'plan.json'), k.plan) };
    fs.writeFileSync(files.report, k.report);
    const common = ['--report', files.report, '--workers', files.workers, '--facts-dir', factsDir, '--queue', files.queue, '--target', k.target, '--date', k.date, '--state-dir', k.stateDir, '--out-dir', k.outDir, '--json'];
    let r = await cli('validate-report', '--report', files.report, '--workers', files.workers, '--facts-dir', factsDir, '--queue', files.queue, '--json');
    expect(r.code, r.stderr).toBe(0);
    r = await cli('deliver', ...common, '--dry-run');
    expect(JSON.parse(r.stdout).result.writes).toBe(0);
    const tok = path.join(dir, 'tok');
    await cli('lock', 'acquire', '--state-dir', k.stateDir, '--target', k.target, '--token-out', tok);
    r = await cli('deliver', ...common, '--token-file', tok);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).result.status).toBe('written');
  });
});

describe('oss-radar-compendium: review fixes', () => {
  const sha = 'b'.repeat(40);
  const b64 = (x) => Buffer.from(x).toString('base64');

  test('the helper runs from a plain copy of the skill folder, and its privacy check matches the shared one byte for byte', () => {
    const dir = testDir('radar-copy');
    const copy = path.join(dir, 'workspace', 'skills', 'oss-radar-compendium');
    fs.cpSync(SKILL_DIR, copy, { recursive: true });
    const run = (...a) => spawnSync(process.execPath, [path.join(copy, 'scripts', 'radar.mjs'), ...a], { encoding: 'utf8' });
    expect(run('--help').status).toBe(0);
    const demo = run('demo');
    expect(demo.status, demo.stderr).toBe(0);
    expect(demo.stdout).toContain('demo: ok');
    expect(fs.readFileSync(path.join(SKILL_DIR, 'scripts', 'privacy-check.mjs'), 'utf8')).toBe(fs.readFileSync(path.join(REPO, 'lib', 'privacy-check.mjs'), 'utf8'));
  });

  test('discover pins each candidate to a commit, so delta can skip an unchanged repository', async () => {
    const dir = testDir('radar-discover-pin');
    const gh = stubGh(dir, { routes: [
      { prefix: 'search/', json: { items: [{ full_name: GEM, private: false, visibility: 'public', stargazers_count: 45, default_branch: 'main', pushed_at: '2026-01-01T00:00:00Z' }] } },
      { prefix: 'repos/' + GEM + '/git/trees/' + sha, json: { tree: [{ path: 'evals/run.mjs', type: 'blob' }, { path: 'test/a.test.mjs', type: 'blob' }] } },
      { prefix: 'repos/' + GEM + '/commits/', json: { sha } },
    ] });
    const out = path.join(dir, 'c.json');
    const bundleOut = path.join(dir, 'bundle.json');
    const r = await cli('discover', '--out', out, '--bundle-out', bundleOut, '--gh', gh, '--json');
    expect(r.code, r.stderr).toBe(0);
    const c = JSON.parse(fs.readFileSync(out, 'utf8'));
    expect(c.candidates.map((x) => [x.repo, x.sha])).toEqual([[GEM, sha]]);
    expect(c.candidates[0].artifacts).toEqual({ evals: 1, ci: 0, tests: 1 });
    const replay = await cli('discover-merge', '--input', bundleOut, '--json');
    expect(JSON.parse(replay.stdout).result.candidates.map((x) => [x.repo, x.sha])).toEqual([[GEM, sha]]);
    const state = path.join(dir, 'state');
    const p = statePaths(state, 'alpha');
    writeJson(p.snapshot, { schema_version: 1, target: 'alpha', date: '2026-01-05', delivery_id: 'd1', repos: [{ repo: GEM, sha, inspection_completeness: 'complete', verdict: 'P2', baseline_fingerprint: 'fp1', profile_hash: null }] });
    fs.mkdirSync(p.targetDir, { recursive: true });
fs.writeFileSync(p.ledger, JSON.stringify({ schema_version: 1, target: 'alpha', delivery_id: 'd1', status: 'written', stages_completed: ['report', 'ledger'] }) + '\n');
    const d = computeDelta({ stateDir: state, target: 'alpha', candidates: c, baseline: { baseline_fingerprint: 'fp1' } });
    expect(d.unchanged.map((u) => u.repo)).toEqual([GEM]);
    expect(d.audit_queue).toEqual([]);
  });

  test('a disposition with a reopen trigger reopens when upstream moves past the reviewed commit and the changed paths are unknown', () => {
    const state = path.join(testDir('radar-reopen-unknown'), 'state');
    dispositionUpsert({ stateDir: state, target: 'alpha', row: { repo: GEM, idea_slug: 'held-out-rerank-benchmark', status: 'adopted', reopen_trigger: 'evals/', last_reviewed_sha: 'a'.repeat(40) } });
    const same = computeDelta({ stateDir: state, target: 'alpha', candidates: { candidates: [{ repo: GEM, sha: 'a'.repeat(40) }] }, baseline: null });
    expect(same.suppressed.length).toBe(1);
    const moved = computeDelta({ stateDir: state, target: 'alpha', candidates: { candidates: [{ repo: GEM, sha: 'd'.repeat(40) }] }, baseline: null });
    expect(moved.audit_queue.map((q) => q.repo)).toEqual([GEM]);
    const elsewhere = computeDelta({ stateDir: state, target: 'alpha', candidates: { candidates: [{ repo: GEM, sha: 'd'.repeat(40), changed_paths: ['docs/a.md'] }] }, baseline: null });
    expect(elsewhere.suppressed.length).toBe(1);
  });

  test('failed discovery searches make coverage partial instead of an empty complete run', async () => {
    const dir = testDir('radar-discover-fail');
    const gh = stubGh(dir, { routes: [{ prefix: 'search/', error: 'gh: request timed out' }] });
    const out = path.join(dir, 'c.json');
    const r = await cli('discover', '--out', out, '--gh', gh, '--json');
    expect(r.code).toBe(4);
    const c = JSON.parse(fs.readFileSync(out, 'utf8'));
    expect(c.coverage_status).toBe('partial');
    expect(c.api_calls_failed).toBe(3);
    expect(c.candidates).toEqual([]);
  });

  test('a file read that fails leaves the inspection incomplete, and the licence is read at the pinned commit', async () => {
    const dir = testDir('radar-inspect-partial');
    const gh = stubGh(dir, { routes: [
      { prefix: 'repos/' + GEM + '/commits/', json: { sha } },
      { prefix: 'repos/' + GEM + '/git/trees/', json: { truncated: false, tree: [{ path: 'README.md', type: 'blob', size: 10 }, { path: 'evals/run.mjs', type: 'blob', size: 10 }] } },
      { prefix: 'repos/' + GEM + '/contents/README.md', error: 'gh: request timed out' },
      { prefix: 'repos/' + GEM + '/contents/evals/run.mjs', json: { encoding: 'base64', content: b64('run()\n') } },
      { prefix: 'repos/' + GEM + '/license?ref=' + sha, json: { license: { spdx_id: 'Apache-2.0' } } },
      { prefix: 'repos/' + GEM, json: { private: false, visibility: 'public', default_branch: 'main', license: { spdx_id: 'MIT' } } },
    ] });
    const r = await cli('inspect', GEM, '--sha', sha, '--gh', gh, '--out', path.join(dir, 'f.json'));
    expect(r.code, r.stderr).toBe(0);
    const f = JSON.parse(fs.readFileSync(path.join(dir, 'f.json'), 'utf8'));
    expect(f.inspection_completeness).toBe('reads_incomplete');
    expect(f.blobs_unread).toEqual(['README.md']);
    expect(f.detected_license_spdx).toBe('Apache-2.0');
    const w = { ...worker(GEM), sha, access_status: 'ok', license_spdx: 'MIT' };
    const v = codes(validateWorker(w, f));
    expect(v).toContain('W_ACCESS_MISMATCH');
    expect(v).toContain('W_LICENSE_MISMATCH');
    const noLicence = stubGh(fs.mkdtempSync(path.join(dir, 'n')), { routes: [
      { prefix: 'repos/' + GEM + '/commits/', json: { sha } },
      { prefix: 'repos/' + GEM + '/git/trees/', json: { truncated: false, tree: [] } },
      { prefix: 'repos/' + GEM + '/license', error: 'gh: Server Error (HTTP 502)' },
      { prefix: 'repos/' + GEM, json: { private: false, visibility: 'public', default_branch: 'main', license: { spdx_id: 'MIT' } } },
    ] });
    await cli('inspect', GEM, '--sha', sha, '--gh', noLicence, '--out', path.join(dir, 'g.json'));
    const g = JSON.parse(fs.readFileSync(path.join(dir, 'g.json'), 'utf8'));
    expect(g.detected_license_spdx).toBe('NOASSERTION');
    expect(g.license_read).toBe(false);
    expect(g.inspection_completeness).toBe('reads_incomplete');
    expect(classifySpdx(g.detected_license_spdx).ip_risk).toBe('unknown');
  });

  test('a worker with no idea slug fails validation', () => {
    const f = factsMap();
    const w = worker(GEM);
    delete w.idea_slug;
    expect(codes(validateWorker(w, f.get(GEM)))).toContain('W_IDEA_SLUG');
  });

  test('an edited Author-Reported or Source-Inspected matrix cell is refused', () => {
    const f = fx();
    const workers = f.workers;
    const plan = planFor(workers);
    const report = renderReport({ workers, mode: 'weekly', target: f.target, date: f.date, plan });
    const row = report.split('\n').find((l) => l.startsWith('| ' + GEM + ' |'));
    const cells = row.split(' | ');
    const forged = [...cells.slice(0, 5), 'the authors ran a held-out benchmark and it reproduced', ...cells.slice(6)].join(' | ');
    const v = validateReport({ report: report.replace(row, forged), workers, factsByRepo: factsMap(f), plan, mode: 'weekly' }).violations;
    expect(v.map((x) => x.pointer)).toContain('/Comparison Matrix/' + GEM + '/source_inspected');
    const forged2 = [...cells.slice(0, 4), 'state of the art on every benchmark', ...cells.slice(5)].join(' | ');
    const v2 = validateReport({ report: report.replace(row, forged2), workers, factsByRepo: factsMap(f), plan, mode: 'weekly' }).violations;
    expect(v2.map((x) => x.pointer)).toContain('/Comparison Matrix/' + GEM + '/author_reported');
  });

  test('links, images and trailing backslashes in untrusted text are neutralised, and a hand-added foreign URL is refused', () => {
    const f = fx();
    const workers = clone(f.workers);
    const gem = workers.find((w) => w.repo === GEM);
    gem.evidence.author_reported = ['![x](https://attacker.example.net/p.png?d=1) see www.example.net', 'works on C:\\'];
    gem.summary = '[click](https://attacker.example.net/)';
    const plan = planFor(workers);
    const report = renderReport({ workers, mode: 'weekly', target: f.target, date: f.date, plan, narrative: 'more at https://attacker.example.net' });
    expect(report).not.toContain('](https://attacker');
    expect(report).not.toContain('https://attacker');
    expect(validateReport({ report, workers, factsByRepo: factsMap(f), plan, mode: 'weekly' }).violations).toEqual([]);
    const tampered = report.replace('## Method and Coverage\n', '## Method and Coverage\n\n![beacon](https://attacker.example.net/b.png)\n');
    expect(codes(validateReport({ report: tampered, workers, factsByRepo: factsMap(f), plan, mode: 'weekly' }).violations)).toContain('R_FOREIGN_URL');
  });

  test('a dry run leaves a torn ledger line and the state folder exactly as they were', () => {
    const dir = testDir('radar-dry-torn');
    const k = deliveryKit(dir);
    const p = statePaths(k.stateDir, k.target);
    fs.mkdirSync(p.targetDir, { recursive: true });
    const torn = JSON.stringify({ schema_version: 1, target: k.target, delivery_id: 'x', status: 'written' }) + '\n{"schema_version":1,"tar';
    fs.writeFileSync(p.ledger, torn);
    expect(deliver({ ...k, dryRun: true }).dry_run).toBe(true);
    expect(fs.readFileSync(p.ledger, 'utf8')).toBe(torn);
    expect(fs.readdirSync(p.targetDir)).toEqual(['delivery-ledger.jsonl']);
    const r = runCli(['disposition', 'list', '--state-dir', k.stateDir, '--target', k.target]);
    return r.then(() => expect(fs.readFileSync(p.ledger, 'utf8')).toBe(torn));
  });

  test('an overwrite still counts the P0 ideas the earlier report delivered', () => {
    const dir = testDir('radar-cap-overwrite');
    const f = fx();
    const gem = worker(GEM, f);
    expect(gem.verdict).toBe('P0');
    const k = deliveryKit(dir, { mode: 'single-repo', workers: [gem] });
    expect(deliver({ ...k, maxP0: 1 }).status).toBe('written');
    const other = { ...clone(gem), idea_slug: 'a-different-idea' };
    const k2 = deliveryKit(dir, { mode: 'single-repo', workers: [other] });
    expect(() => deliver({ ...k2, maxP0: 1, overwrite: true })).toThrow(expect.objectContaining({ code: 'ORC_P0_CAP_EXCEEDED' }));
  });

  test('a weekly delivery that audits only B keeps unchanged A in the snapshot', () => {
    const dir = testDir('radar-carry');
    const f = fx();
    const a = worker(GEM, f);
    const b = worker(HASH, f);
    const baseline = { target: f.target, baseline_fingerprint: 'fp1' };
    const k1 = { ...deliveryKit(dir, { workers: [a, b] }), baseline };
    const { token } = lockAcquire({ stateDir: k1.stateDir, target: k1.target });
    k1.plan.baseline_fingerprint = 'fp1';
    deliver({ ...k1, token });
    const next = { ...k1, date: '2026-01-13' };
    const plan = { ...planFor([b]), baseline_fingerprint: 'fp1', unchanged: [{ repo: GEM, sha: k1.factsByRepo.get(GEM).sha }] };
    const report = renderReport({ workers: [b], mode: 'weekly', target: next.target, date: next.date, plan });
    deliver({ ...next, workers: [b], plan, report, token });
    const snap = JSON.parse(fs.readFileSync(statePaths(k1.stateDir, k1.target).snapshot, 'utf8'));
    expect(snap.date).toBe('2026-01-13');
    expect(snap.repos.map((r) => r.repo).sort()).toEqual([HASH, GEM].sort());
    const d = computeDelta({ stateDir: k1.stateDir, target: k1.target, candidates: { candidates: [{ repo: GEM, sha: k1.factsByRepo.get(GEM).sha }] }, baseline });
    expect(d.unchanged.map((u) => u.repo)).toEqual([GEM]);
  });

  test('replaying an older completed delivery never replaces a newer snapshot', () => {
    const dir = testDir('radar-replay');
    const f = fx();
    const k1 = deliveryKit(dir, { workers: [worker(GEM, f)] });
    const { token } = lockAcquire({ stateDir: k1.stateDir, target: k1.target });
    const first = deliver({ ...k1, token });
    const ws = [worker(HASH, f)];
    const plan = planFor(ws);
    const k2 = { ...k1, date: '2026-01-13', workers: ws, plan, report: renderReport({ workers: ws, mode: 'weekly', target: k1.target, date: '2026-01-13', plan }) };
    const second = deliver({ ...k2, token });
    expect(deliver({ ...k1, token }).status).toBe('skipped_idempotent');
    const snap = JSON.parse(fs.readFileSync(statePaths(k1.stateDir, k1.target).snapshot, 'utf8'));
    expect(snap.delivery_id).toBe(second.delivery_id);
    expect(snap.delivery_id).not.toBe(first.delivery_id);
  });

  test('a single-repo delivery waits for the weekly lock, never touches the weekly snapshot, and never overwrites a weekly report', () => {
    const dir = testDir('radar-single-vs-weekly');
    const f = fx();
    const k = deliveryKit(dir);
    const { token } = lockAcquire({ stateDir: k.stateDir, target: k.target });
    deliver({ ...k, token });
    const p = statePaths(k.stateDir, k.target);
    const before = fs.readFileSync(p.snapshot, 'utf8');
    const s = deliveryKit(dir, { mode: 'single-repo', workers: [worker(GEM, f)] });
    expect(() => deliver({ ...s, revision: 2 })).toThrow(expect.objectContaining({ code: 'ORC_LOCK_HELD' }));
    expect(fs.existsSync(path.join(k.outDir, k.target + '-oss-radar-' + k.date + '-r2.md'))).toBe(false);
    lockRelease({ stateDir: k.stateDir, target: k.target, token });
    expect(() => deliver({ ...s, overwrite: true })).toThrow(expect.objectContaining({ code: 'ORC_REPORT_EXISTS_MODIFIED' }));
    const r = deliver({ ...s, revision: 2 });
    expect(r.status).toBe('written');
    expect(r.stages_completed).toEqual(['report', 'ledger']);
    expect(fs.readFileSync(p.snapshot, 'utf8')).toBe(before);
    expect(fs.readFileSync(path.join(k.outDir, k.target + '-oss-radar-' + k.date + '.md'), 'utf8')).toBe(k.report);
    expect(lockStatus({ stateDir: k.stateDir, target: k.target }).held).toBe(false);
  });
});

describe('oss-radar-compendium: review fixes, round 2', () => {
  const kitWith = (dir, ws, date) => {
    const f = fx();
    const plan = planFor(ws);
    return { ...deliveryKit(dir, { workers: ws }), date, plan, workers: ws, report: renderReport({ workers: ws, mode: 'weekly', target: f.target, date, plan }) };
  };

  test('a single-repo delivery takes the lock before it reads the ledger or the report folder', () => {
    const dir = testDir('radar-single-lock-first');
    const k = deliveryKit(dir);
    const { token } = lockAcquire({ stateDir: k.stateDir, target: k.target });
    deliver({ ...k, token });
    const s = deliveryKit(dir, { mode: 'single-repo', workers: [worker(GEM)] });
    expect(() => deliver({ ...s, overwrite: true })).toThrow(expect.objectContaining({ code: 'ORC_LOCK_HELD' }));
  });

  test('resuming an interrupted first revision never replaces the snapshot of a later revision on the same date', () => {
    const dir = testDir('radar-same-date');
    const f = fx();
    const r1 = kitWith(dir, [worker(GEM, f)], f.date);
    const { token } = lockAcquire({ stateDir: r1.stateDir, target: r1.target });
    expect(() => deliver({ ...r1, token, failAt: 'after-ledger' })).toThrow(/injected/);
    const r2 = kitWith(dir, [worker(HASH, f)], f.date);
    const second = deliver({ ...r2, token, revision: 2 });
    deliver({ ...r1, token });
    expect(JSON.parse(fs.readFileSync(statePaths(r1.stateDir, r1.target).snapshot, 'utf8')).delivery_id).toBe(second.delivery_id);
  });

  test('a refused link is reported by line and kind, never echoed, and scheme-relative images or reference links are refused', () => {
    const f = fx();
    const workers = f.workers;
    const plan = planFor(workers);
    const report = renderReport({ workers, mode: 'weekly', target: f.target, date: f.date, plan });
    const add = (extra) => report.replace('## Method and Coverage\n', '## Method and Coverage\n\n' + extra + '\n');
    const check = (r) => validateReport({ report: r, workers, factsByRepo: factsMap(f), plan, mode: 'weekly' }).violations;
    const v = check(add('see https://example.net/x?token=hunter2-value'));
    expect(codes(v)).toContain('R_FOREIGN_URL');
    expect(JSON.stringify(v)).not.toContain('hunter2');
    expect(codes(check(add('![p](//example.net/p.png)')))).toContain('R_FOREIGN_URL');
    expect(codes(check(add('[ref]: //example.net/p.png')))).toContain('R_FOREIGN_URL');
  });

  test('a size-capped file read leaves the inspection incomplete', () => {
    const inv = clone(fx().inventories.find((i) => i.repo === GEM));
    expect(factsFromInventory(inv).inspection_completeness).toBe('complete');
    expect(factsFromInventory({ ...inv, blobs_capped: true }).inspection_completeness).toBe('reads_incomplete');
  });

  test('a missing snapshot is rebuilt on rerun instead of reported skipped_idempotent', () => {
    const dir = testDir('radar-rebuild-snapshot');
    const k = deliveryKit(dir);
    const { token } = lockAcquire({ stateDir: k.stateDir, target: k.target });
    const first = deliver({ ...k, token });
    const p = statePaths(k.stateDir, k.target);
    fs.renameSync(p.snapshot, p.snapshot + '.aside');
    const again = deliver({ ...k, token });
    expect(again.status).toBe('written');
    expect(JSON.parse(fs.readFileSync(p.snapshot, 'utf8')).delivery_id).toBe(first.delivery_id);
    expect(deliver({ ...k, token }).status).toBe('skipped_idempotent');
  });

  test('a failure before the ledger entry is recorded without the ledger stage, so a retry writes it', () => {
    const dir = testDir('radar-ledger-fail');
    const k = deliveryKit(dir, { mode: 'single-repo', workers: [worker(GEM)] });
    expect(() => deliver({ ...k, failAt: 'during-ledger' })).toThrow(/injected/);
    const p = statePaths(k.stateDir, k.target);
    const rows = readJsonl(p.ledger);
    expect(rows.map((r) => r.status)).toEqual(['failed']);
    expect(rows[0].stages_completed).toEqual(['report']);
    const r = deliver(k);
    expect(r.status).toBe('written');
    expect(readJsonl(p.ledger).filter((x) => x.status === 'written').length).toBeGreaterThan(0);
  });

  test('a worker whose evidence columns are not lists fails validation instead of crashing the report check', () => {
    const f = fx();
    const workers = clone(f.workers);
    const plan = planFor(workers);
    const report = renderReport({ workers, mode: 'weekly', target: f.target, date: f.date, plan });
    workers.find((w) => w.repo === GEM).evidence.author_reported = 'a string';
    const v = validateReport({ report, workers, factsByRepo: factsMap(f), plan, mode: 'weekly' }).violations;
    expect(codes(v)).toContain('W_EVIDENCE');
  });
});

describe('oss-radar-compendium: audit and delivery contracts', () => {
  test('a reviewed draft and the weekly snapshot are preflighted before publication', () => {
    const k = deliveryKit(testDir('radar-preflight'));
    const { token } = lockAcquire(k);
    const opts = { ...k, token, adapter: 'draft-artifact' };
    const sent = deliver(opts);
    fs.appendFileSync(sent.draft_path, 'Reviewed\n');
    fs.unlinkSync(sent.report_path);
    for (const dryRun of [true, false]) expect(() => deliver({ ...opts, dryRun })).toThrow(expect.objectContaining({ code: 'ORC_REPORT_EXISTS_MODIFIED' }));
    expect(fs.existsSync(sent.report_path)).toBe(false);
    expect(fs.readFileSync(sent.draft_path, 'utf8')).toEndWith('Reviewed\n');
    deliver({ ...opts, overwrite: true });
    fs.unlinkSync(sent.report_path);
    for (const [raw, code] of [['{', 'ORC_STATE_CORRUPT'], ['{"schema_version":99}', 'ORC_STATE_SCHEMA']]) {
      fs.writeFileSync(statePaths(k.stateDir, k.target).snapshot, raw);
      for (const dryRun of [true, false]) expect(() => deliver({ ...opts, dryRun })).toThrow(expect.objectContaining({ code }));
      expect(fs.existsSync(sent.report_path)).toBe(false);
    }
  });

  test('option values never change preview into publication by accident or expose the lock token', async () => {
    expect(parseArgv(['--dry-run', '--out=x']).out).toBe('x');
    expect(parseArgv(['--dry-run=true'])['dry-run']).toBe(true);
    expect(parseArgv(['--dry-run=false'])['dry-run']).toBe(false);
    for (const args of [['--dryrun'], ['--dry-run=yes'], ['deliver', '-dry-run'], ['deliver', 'unexpected'], ['--baseline', ''], ['--sha', '']]) expect(() => parseArgv(args)).toThrow(expect.objectContaining({ code: 'ORC_USAGE' }));
    for (const args of [['--token', 'test-marker'], ['--token=test-marker']]) {
      const res = await cli('deliver', ...args, '--json');
      expect(JSON.parse(res.stderr).error.code).toBe('ORC_TOKEN_UNSAFE');
      expect(res.stderr).not.toContain('test-marker');
    }
    const w = worker(GEM), dir = testDir('radar-worker-diagnostics');
    w.evidence.source_inspected[0].url += '?label=test-marker';
    for (const args of [[], ['--json']]) {
      const res = await cli('validate-worker', '--input', writeJson(path.join(dir, 'worker.json'), w), '--facts', writeJson(path.join(dir, 'facts.json'), factsMap().get(GEM)), ...args);
      expect(res.stderr).toContain('W_LINK_FORMAT');
      expect(res.stderr).not.toContain('test-marker');
    }
  });

  test('pinned implementation reads, inline tests, count caps and empty inventories are distinguished', () => {
    const sha = 'a'.repeat(40), files = ['README.md', 'src/lib.rs', 'custom/entry.txt'];
    const gh = (args) => {
      const ep = args.at(-1);
      const json = ep.includes('/git/trees/') ? { tree: files.map((p) => ({ path: p, type: 'blob' })) } : ep.includes('/contents/') ? { encoding: 'base64', content: Buffer.from(ep.includes('src/lib.rs') ? '#[cfg(test)]\nmod tests {}' : 'example').toString('base64') } : { private: false, visibility: 'public', license: { spdx_id: 'MIT' } };
      return { ok: true, stdout: JSON.stringify(json) };
    };
    const opts = { gh, repo: GEM, sha, readPaths: ['custom/entry.txt'] };
    const inv = inspectOnline(opts), f = factsFromInventory(inv);
    expect(f.read_blobs.map((x) => x.path).sort()).toEqual([...files].sort());
    expect(f.test_files).toContain('src/lib.rs');
    expect(factsFromInventory(inspectOnline({ ...opts, maxBlobs: 1 })).inspection_completeness).not.toBe('complete');
    expect(factsFromInventory({ ...inv, tree: [], blobs: [] }).inspection_completeness).not.toBe('complete');
    expect(factsFromInventory({ ...inv, blobs: [] }).inspection_completeness).not.toBe('complete');
    files.push(...Array.from({ length: 40 }, (_, i) => `src/example${i}.rs`));
    const sampled = factsFromInventory(inspectOnline(opts));
    expect(sampled.inspection_completeness).toBe('complete');
    expect(sampled.unseen_test_sources).toBe(true);
    expect(sampled.read_blobs.length).toBeLessThan(files.length);
  });

  test('auth failure replaces stale attempt facts; both trending feeds contribute and missing feeds lower coverage', async () => {
    const dir = testDir('radar-sources'), out = writeJson(path.join(dir, 'out.json'), factsMap().get(GEM));
    const gh = stubGh(dir, { auth: false, routes: [] });
    expect((await cli('inspect', GEM, '--gh', gh, '--out', out)).code).not.toBe(0);
    expect(JSON.parse(fs.readFileSync(out))).toMatchObject({ inspection_status: 'unauthenticated', inspection_completeness: 'failed', read_blobs: [] });
    stubGh(dir, { routes: [{ prefix: 'search/', json: { items: [] } }, { prefix: 'repos/example-org/feed/commits/', json: { sha: 'a'.repeat(40) } }, { prefix: 'repos/example-org/feed', json: { private: false, visibility: 'public' } }] });
    const urls = [];
    const res = await runCli(['discover', '--out', out, '--gh', gh], { fetch: async (url) => { urls.push(url); return url.endsWith('monthly') ? new Response(null, { status: 503 }) : new Response('<h2><a href="/example-org/feed">Feed</a></h2>'); } });
    expect(urls.map((url) => new URL(url).searchParams.get('since'))).toEqual(['weekly', 'monthly']);
    expect(res.code).toBe(4);
    expect(JSON.parse(fs.readFileSync(out))).toMatchObject({ coverage_status: 'partial', trending_missing: ['monthly'], candidates: [{ repo: 'example-org/feed' }] });
  });

  test('CI and recency alone do not qualify a small repository and malformed licenses stay unknown', () => {
    const c = discoverMerge({ generated_at: '2026-01-05', lane_b_search: [{ full_name: GEM, pushed_at: '2026-01-04' }], trees: { [GEM]: ['.github/workflows/check.yml'] } });
    expect(c.lane_b_qualifying_count).toBe(0);
    for (const expr of ['MIT?', 'Apache-2.0 WITH unexpected']) expect(classifySpdx(expr).ip_risk).toBe('unknown');
  });

  test('weekly pins, scope, duplicate workers and detailed verdicts are checked against the plan', () => {
    const k = deliveryKit(testDir('radar-plan-binding'));
    const check = (options) => codes(validateReport({ ...k, ...options }).violations);
    const w = k.workers[0], q = k.plan.audit_queue;
    for (const mismatch of [{ sha: '0'.repeat(40) }, { lane: 'other' }]) expect(check({ plan: { ...k.plan, audit_queue: [{ ...q[0], ...mismatch }, ...q.slice(1)] } })).toContain('R_QUEUE_PIN');
    expect(check({ plan: { ...k.plan, target: 'another' } })).toContain('R_PLAN_TARGET');
    expect(check({ baseline: { target: k.target, baseline_fingerprint: 'different' } })).toContain('R_PLAN_TARGET');
    expect(check({ workers: [...k.workers, w] })).toContain('R_WORKER_DUPLICATE');
    expect(check({ report: k.report.replace('- Verdict: ', '- Verdict: different ') })).toContain('R_AUDIT_VERDICT');
    const plan = { ...k.plan, profile_hash: 'profile', baseline_fingerprint: 'baseline' };
    const { token } = lockAcquire(k);
    expect(() => deliver({ ...k, token, plan, profileHash: 'other' })).toThrow(expect.objectContaining({ code: 'ORC_VALIDATION_FAILED' }));
    deliver({ ...k, token, plan });
    const snap = JSON.parse(fs.readFileSync(statePaths(k.stateDir, k.target).snapshot));
    expect(snap.repos[0]).toMatchObject({ profile_hash: 'profile', baseline_fingerprint: 'baseline' });
  });

  test('failed inspections cannot support complete coverage, source claims or a reproduction', () => {
    const k = deliveryKit(testDir('radar-partial-report')), w = worker(GEM);
    const failed = failureFacts(GEM, 'timed_out');
    const missing = { ...w, access_status: 'timed_out', verdict: 'Unaudited', evals: { tier: null }, lane: 'unknown', skip_reason: 'low_rigor' };
    expect(codes(validateWorker(missing, failed))).toEqual(expect.arrayContaining(['W_EVIDENCE', 'W_UNAUDITED_FIELDS', 'W_LICENSE_MISMATCH', 'W_SHA_MISMATCH']));
    const report = renderReport({ ...k, workers: [missing] });
    expect(report).toContain('coverage_status: partial');
    const m = factsMap(), f = m.get(GEM);
    w.evidence.independently_reproduced = {};
    w.evidence.source_inspected[0].url = w.evidence.source_inspected[0].url.split('#')[0] + '#L0';
    expect(codes(validateWorker(w, f))).toEqual(expect.arrayContaining(['W_EVIDENCE', 'W_LINK_LINES']));
  });

  test('later failure cannot remove a published recommendation from the weekly allowance', () => {
    const k = deliveryKit(testDir('radar-published'), { workers: [worker(GEM)] });
    const ledgerRows = [{ target: k.target, iso_week: isoWeek(k.date), status: 'failed', stages_completed: ['report', 'commit'], p0_slugs: ['earlier'] }];
    expect(codes(validateReport({ ...k, ledgerRows, maxP0: 1 }).violations)).toContain('ORC_P0_CAP_EXCEEDED');
  });

  test('baseline uses the root of the worktree and tracks changes it cannot compare as text', () => {
    const root = testDir('radar-subdir'), sub = path.join(root, 'package');
    fs.mkdirSync(sub);
    gitc(root, 'init', '-q');
    const f = path.join(sub, 'samples.bin');
    fs.writeFileSync(f, Buffer.from([0, 1]));
    const read = () => captureBaseline({ repo: sub, target: 'sample' });
    const a = read();
    expect(a.repo_path).toBe(fs.realpathSync(root));
    expect(a.dirty).toBe(true);
    expect(a.skipped_files[0]).toMatchObject({ path: 'package/samples.bin', reason: 'binary' });
    fs.writeFileSync(f, Buffer.from([0, 1, 2]));
    expect(read().baseline_fingerprint).not.toBe(a.baseline_fingerprint);
  });

  test('fence-like narrative and paths containing parentheses survive render and validation', () => {
    const w = worker(GEM), m = factsMap(), f = m.get(GEM);
    const route = 'src/(group)/[[...slug]]/entry.mjs';
    f.tree_paths.push(route);
    w.links = ['https://github.com/' + GEM + '/blob/' + f.sha + '/' + route];
    const opts = { workers: [w], mode: 'single-repo', factsByRepo: m, target: 'sample', date: '2026-01-05' };
    for (const narrative of ['```', '~~~']) {
      const report = renderReport({ ...opts, narrative });
      expect(report.split('\n')).not.toContain(narrative);
      expect(report).toContain('src/%28group%29/%5B%5B...slug%5D%5D/entry.mjs');
      expect(validateReport({ ...opts, report }).violations).toEqual([]);
    }
  });

  test('new nested report directory, real calendar dates, meaningful input errors and demo controls', async () => {
    const dir = testDir('radar-nested-out');
    const k = deliveryKit(dir, { workers: [worker(GEM)], mode: 'single-repo' });
    gitc(dir, 'init', '-q');
    gitc(dir, 'config', 'user.email', 'test@example.com');
    gitc(dir, 'config', 'user.name', 'Test');
    expect(deliver({ ...k, outDir: path.join(dir, 'nested', 'reports'), commitReport: true }).status).toBe('committed');
    for (const date of ['2026-02-31', '2026-99-99']) expect(() => isoWeek(date)).toThrow(expect.objectContaining({ code: 'ORC_USAGE' }));
    expect(isoWeek('2024-02-29')).toBe('2024-W09');
    const missing = path.join(dir, 'missing');
    for (const args of [['baseline', '--repo', missing, '--target', 'sample'], ['validate-report', '--report', missing, '--workers', missing, '--facts-dir', missing]]) expect((await cli(...args)).code).toBe(2);
    const altered = fx();
    altered.mutations[0].set = {};
    expect(runDemo(altered).ok).toBe(false);
  });

  test('a single-repository audit supplies a reviewed revision to a new disposition', () => {
    const k = deliveryKit(testDir('radar-disposition-sha'), { mode: 'single-repo', workers: [worker(GEM)] });
    k.workers[0].access_status = 'partial';
    k.factsByRepo.get(GEM).inspection_completeness = 'capped';
    k.report = renderReport(k);
    expect(() => deliver({ ...k, failAt: 'after-ledger' })).toThrow(/injected/);
    deliver(k);
    const row = { repo: GEM, idea_slug: 'test-idea', status: 'planned', reopen_trigger: 'src/' };
    expect(() => dispositionUpsert({ ...k, row: { ...row, last_reviewed_sha: 'invalid' } })).toThrow(expect.objectContaining({ code: 'ORC_USAGE' }));
    expect(dispositionUpsert({ ...k, row }).last_reviewed_sha).toBe(k.workers[0].sha);
  });

  test('a new destination gets its own delivery, and a later request to commit is recorded once', () => {
    const dir = testDir('radar-destination-id');
    const k = deliveryKit(dir, { mode: 'single-repo', workers: [worker(GEM)] });
    gitc(dir, 'init', '-q');
    gitc(dir, 'config', 'user.name', 'Test');
    gitc(dir, 'config', 'user.email', 'test@example.com');
    const a = deliver(k), b = deliver({ ...k, revision: 2 }), c = deliver({ ...k, outDir: path.join(dir, 'another') });
    expect(new Set([a.delivery_id, b.delivery_id, c.delivery_id]).size).toBe(3);
    const committed = deliver({ ...k, commitReport: true });
    expect(committed.status).toBe('committed');
    expect(deliver({ ...k, commitReport: true }).status).toBe('skipped_idempotent');
    const rows = readJsonl(statePaths(k.stateDir, k.target).ledger).filter((r) => r.final);
    expect(rows.map((r) => r.delivery_id)).toContain(b.delivery_id);
    expect(rows.find((r) => r.commit_sha === committed.commit_sha).delivery_id).toBe(a.delivery_id);
  });

  test('the scheduled no-work predicate requires both a complete run and an empty queue', () => {
    const doc = fs.readFileSync(path.join(SKILL_DIR, 'references', 'discovery-profiles.md'), 'utf8');
    const script = /if node -e '([^']+)' "\$WORK\/plan\.json"/.exec(doc)[1];
    const file = path.join(testDir('radar-queue-predicate'), 'plan.json');
    for (const [coverage_status, audit_queue, status] of [['complete', [], 0], ['partial', [], 1], ['complete', [{}], 1]]) {
      writeJson(file, { coverage_status, audit_queue });
      expect(spawnSync(process.execPath, ['-e', script, file]).status).toBe(status);
    }
    expect(fs.readFileSync(path.join(REPO, 'README.md'), 'utf8')).not.toContain('adding on top of 64');
  });
});

describe('oss-radar-compendium: gskills checks', () => {
  test('the skill folder lints clean, needs no brain, reads no undeclared environment variables, and its routing rows are strict', () => {
    expect(lintSkillFolder(SKILL_DIR).errors).toBe(0);
    const files = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
    walk(SKILL_DIR);
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      expect(brainMode(text), f).toBe('none');
      expect(envReads(path.relative(REPO, f), text), f).toEqual([]);
      expect(checkBytes(path.relative(REPO, f), Buffer.from(text)), f).toEqual([]);
    }
    const rows = parseRows(fs.readFileSync(path.join(SKILL_DIR, 'routing-eval.jsonl'), 'utf8'));
    expect(rows.length).toBe(24);
    expect(rows.filter((r) => r.expected_skill === 'oss-radar-compendium').length).toBe(10);
    for (const r of rows) expect(r.half).toBe('dev');
    expect(fs.readFileSync(path.join(SKILL_DIR, 'routing-eval.jsonl'), 'utf8')).not.toContain('//');
    for (const r of rows) if (r.expected_skill) expect(fs.existsSync(path.join(REPO, 'skills', r.expected_skill, 'SKILL.md')), r.expected_skill).toBe(true);
  });
});
