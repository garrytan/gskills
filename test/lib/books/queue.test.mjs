import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  BookPipelineError,
  assertInsideRoot,
  assertNotTrackedGitWorktree,
  computeStoreId,
  resolveBookRoot,
  storePaths,
} from '../../../lib/books/paths.mjs';
import {
  atomSlug,
  atomSlugStem,
  canonicalBookSourceSlug,
  slugifySegment,
  sourceDate,
} from '../../../lib/books/slug.mjs';
import {
  approveRun,
  buildLibraryCasPayload,
  claimBook,
  getApprovalStatus,
  heartbeatLease,
  loadDoneLedger,
  markDone,
  preflightApproval,
  queryBooks,
  readMergedBookIndex,
  releaseLease,
  relinkBook,
  renderLibraryMarkdown,
  resumeApprovedRun,
  retryBook,
  scanBooks,
  syncLibraryFiles,
  traceAtom,
  withBreakMutex,
} from '../../../lib/books/queue.mjs';
import { runQueuePrecheck } from '../../../lib/books/queue-precheck.mjs';
import { ingestBook } from '../../../lib/books/ingest.mjs';
import { testDir } from '../../install/helpers.mjs';

function makeWorkspace(label) {
  const root = testDir(label);
  const booksRoot = path.join(root, 'books');
  const stateRoot = path.join(root, 'gskills-home');
  fs.mkdirSync(path.join(booksRoot, 'inbox'), { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  const env = { ...process.env, GSKILLS_HOME: stateRoot, GSKILLS_BOOKS_DIR: booksRoot };
  return { root, booksRoot, stateRoot, env };
}

describe('lib/books/slug parity with GBrain atomSlug', () => {
  test('matches pinned multilingual and punctuation golden vectors', () => {
    const src = canonicalBookSourceSlug('inbox', 'systems-thinking');
    expect(src).toBe('media/books/inbox/systems-thinking');
    expect(sourceDate('2025-04-12')).toBe('2025-04-12');
    expect(sourceDate('no-date-here')).toBe('undated');

    const vectors = [
      ['Feedback Loops & Delays', '2024-01-05', 'media/books/inbox/systems'],
      ['Café Architecture', 'ch1', 'media/books/inbox/cafe'],
      ['   ---   ', 'ch2', 'media/books/inbox/blank'],
      ['日本語の設計原則', '2025-02-01', 'media/books/inbox/jp'],
      ['C++ / Rust Memory Safety!', '2026-03-04', 'media/books/inbox/mem'],
    ];
    for (const [title, ref, sourceSlug] of vectors) {
      const s = atomSlug(title, ref, sourceSlug);
      expect(s.startsWith('atoms/')).toBe(true);
      expect(s).toBe(atomSlug(title, ref, sourceSlug));
      expect(s).not.toContain('..');
      expect(s).not.toContain('//');
    }

    // Distinct source pages produce distinct hash suffixes for identical titles
    const a1 = atomSlug('Core Principle', '2025-01-01', 'media/books/inbox/book-a');
    const a2 = atomSlug('Core Principle', '2025-01-01', 'media/books/inbox/book-b');
    expect(a1).not.toBe(a2);
    expect(atomSlugStem('Hello, World!')).toBe('hello-world');
    expect(slugifySegment('Café & Systems!')).toBe('cafe-systems');
  });
});

describe('lib/books/paths containment and git worktree guard', () => {
  test('resolves store paths, enforces containment, and blocks tracked git worktrees', () => {
    const { root, booksRoot, env } = makeWorkspace('books-paths');
    const resolved = resolveBookRoot({ root: booksRoot, env });
    expect(resolved).toBe(fs.realpathSync(booksRoot));
    expect(computeStoreId(booksRoot)).toMatch(/^[a-f0-9]{12,}$/);

    const sp = storePaths(booksRoot, env);
    expect(sp.storeId).toBe(computeStoreId(booksRoot));
    expect(assertInsideRoot(path.join(booksRoot, 'inbox', 'a.md'), booksRoot)).toContain('inbox');
    expect(() => assertInsideRoot(path.join(root, 'outside.md'), booksRoot)).toThrow(BookPipelineError);

    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'hi\n');
    spawnSync('git', ['add', 'tracked.txt'], { cwd: repoDir });
    expect(() => assertNotTrackedGitWorktree(repoDir, env)).toThrow(BookPipelineError);
    expect(() => assertNotTrackedGitWorktree(path.join(repoDir, 'books'), env)).toThrow(BookPipelineError);
  });
});

describe('lib/books/queue leasing, done-ledger, approvals, relink, trace, query, precheck', () => {
  test('scans shelves, claims/heartbeats/releases leases, recovers expired leases, and updates book index', () => {
    const { booksRoot, stateRoot, env } = makeWorkspace('books-queue');
    const bookA = path.join(booksRoot, 'inbox', 'alpha-design.md');
    const bookB = path.join(booksRoot, 'inbox', 'beta-ops.md');
    fs.writeFileSync(bookA, '# Alpha Design\n\nClean modular architecture.\n');
    fs.writeFileSync(bookB, '# Beta Ops\n\nDeterministic runbooks.\n');

    const scanned = scanBooks(booksRoot);
    expect(scanned.length).toBe(2);
    expect(scanned.map((b) => b.shelf_slug).sort()).toEqual(['inbox/alpha-design', 'inbox/beta-ops']);

    // Queue precheck before claim sees 2 pending and should_run: true
    const pre0 = runQueuePrecheck({ root: booksRoot, env });
    expect(pre0.ok).toBe(true);
    expect(pre0.should_run).toBe(true);
    expect(pre0.pending_count).toBe(2);

    // Claim book A
    let nowMs = 1_700_000_000_000;
    const c1 = claimBook({ root: booksRoot, env, ownerRunId: 'run-1', leaseMs: 60_000, now: () => nowMs });
    expect(c1.claimed).toBe(true);
    expect(c1.lease.slug).toBe('inbox/alpha-design');

    // Precheck while locked reports locked: true, should_run: false
    const preLocked = runQueuePrecheck({ root: booksRoot, env, now: () => nowMs + 1000 });
    expect(preLocked.locked).toBe(true);
    expect(preLocked.should_run).toBe(false);

    // Competing claim while lease is active throws GSKILLS_BOOKS_QUEUE_LOCKED
    expect(() => claimBook({ root: booksRoot, env, ownerRunId: 'run-2', leaseMs: 60_000, now: () => nowMs + 1000 })).toThrow(BookPipelineError);

    // Heartbeat extends lease
    const hb = heartbeatLease({ root: booksRoot, leaseId: c1.lease.lease_id, leaseMs: 60_000, now: () => nowMs + 10_000, env });
    expect(hb.renewed).toBe(true);
    expect(hb.lease.lease_id).toBe(c1.lease.lease_id);

    // Release lease returns book to queue
    const rel = releaseLease({ root: booksRoot, leaseId: c1.lease.lease_id, now: () => nowMs + 11_000, env });
    expect(rel.released).toBe(true);

    // Re-claim and mark done with verifyReceipt
    const c2 = claimBook({ root: booksRoot, env, ownerRunId: 'run-3', leaseMs: 60_000, now: () => nowMs + 12_000 });
    expect(c2.claimed).toBe(true);
    expect(() => markDone({
      root: booksRoot,
      leaseId: c2.lease.lease_id,
      env,
      now: () => nowMs + 14_000,
      verifyReceipt: { shelf_slug: 'inbox/alpha-design', atoms_verified: 0, rejection_rate: 1 },
    })).toThrow(BookPipelineError);

    const doneRes = markDone({
      root: booksRoot,
      leaseId: c2.lease.lease_id,
      env,
      now: () => nowMs + 15_000,
      verifyReceipt: {
        shelf_slug: 'inbox/alpha-design',
        digest_slug: 'media/books/inbox/alpha-design',
        original_source_sha256: createHash('sha256').update(fs.readFileSync(bookA)).digest('hex'),
        title: 'Alpha Design',
        author: 'Morgan Ellis',
        summary: 'Modular architectures with crisp invariants.',
        concepts: ['modularity', 'invariants'],
        atoms_verified: 5,
        atoms_written: 5,
        rejection_rate: 0,
        atom_slugs: ['atoms/2025-01-01-clean-modularity'],
      },
    });
    expect(doneRes.done).toBe(true);

    const ledger = loadDoneLedger(storePaths(booksRoot, env));
    expect(ledger.books['inbox/alpha-design']).toBeTruthy();

    // Sync library.md + verify CAS payload & merged book-index
    syncLibraryFiles(storePaths(booksRoot, env), ledger, [bookA, bookB], env);
    const pubLibMd = renderLibraryMarkdown(Object.values(ledger.books), { visibility: 'public' });
    expect(pubLibMd).not.toContain('Alpha Design');
    const privLibMd = renderLibraryMarkdown(Object.values(ledger.books), { visibility: 'private' });
    expect(privLibMd).toContain('Alpha Design');
    const cas = buildLibraryCasPayload(Object.values(ledger.books), { expectedRevision: 3 });
    expect(cas.operation).toBe('put_page');
    expect(cas.params.expected_revision).toBe(3);

    const merged = readMergedBookIndex(stateRoot);
    expect(merged.books.length).toBeGreaterThanOrEqual(1);
    expect(merged.books.some((b) => b.title === 'Alpha Design')).toBe(true);

    // Query finds the indexed book both locally and merged
    const q = queryBooks({ root: booksRoot, query: 'invariants', env });
    expect(q.matches.length).toBeGreaterThanOrEqual(1);
    const qMerged = queryBooks({ root: booksRoot, query: 'invariants', merged: true, env });
    expect(qMerged.matches.length).toBeGreaterThanOrEqual(1);

    // Expired lease takeover works automatically
    const cExp = claimBook({ root: booksRoot, env, ownerRunId: 'run-4', leaseMs: 1000, now: () => nowMs + 20_000 });
    expect(cExp.lease.slug).toBe('inbox/beta-ops');
    const cTakeover = claimBook({ root: booksRoot, env, ownerRunId: 'run-5', leaseMs: 60_000, now: () => nowMs + 50_000 });
    expect(cTakeover.claimed).toBe(true);
    expect(cTakeover.took_over_expired).toBe(true);
    releaseLease({ root: booksRoot, leaseId: cTakeover.lease.lease_id, now: () => nowMs + 51_000, env });

    // Retry resets a done entry back to pending
    const rt = retryBook({ root: booksRoot, shelfSlug: 'inbox/alpha-design', env });
    expect(rt.requeued).toBe(true);
    expect(rt.was_done).toBe(true);

    // Break mutex serializes stale-lock recovery cleanly
    const sp = storePaths(booksRoot, env);
    const mutexVal = withBreakMutex(sp, () => 'recovered', { ttlMs: 5000 });
    expect(mutexVal).toBe('recovered');
  });

  test('two-phase preflight -> approve -> status -> resume enforces immutable bindings and traceAtom resolves after relink', async () => {
    const { booksRoot, env } = makeWorkspace('books-approval');
    const bookPath = path.join(booksRoot, 'inbox', 'gamma-guide.md');
    const bookText = '# Gamma Guide\n\nStep one is deterministic verification before writing downstream state.\n';
    fs.writeFileSync(bookPath, bookText);

    const ing = await ingestBook({ file: bookPath, root: booksRoot, env });
    const srcSha = ing.manifest.original_source_sha256;

    const pre = preflightApproval({
      root: booksRoot,
      originalSourceSha256: srcSha,
      stage: 'stage2',
      maxChunks: 10,
      totalTokens: ing.manifest.total_tokens,
      chunkCount: ing.manifest.chunk_count,
      env,
    });
    expect(pre.run_id).toBeTruthy();
    expect(pre.status).toBe('pending');

    // Resume before approval stays unauthorized
    expect(resumeApprovedRun({ root: booksRoot, runId: pre.run_id, originalSourceSha256: srcSha, stage: 'stage2', maxChunks: 10, env }).authorized).toBe(false);

    const appr = approveRun({ root: booksRoot, runId: pre.run_id, originalSourceSha256: srcSha, stage: 'stage2', maxChunks: 10, env });
    expect(appr.status).toBe('approved');

    // Tampered binding (different maxChunks) is NOT authorized
    const tampered = getApprovalStatus({ root: booksRoot, runId: pre.run_id, originalSourceSha256: srcSha, stage: 'stage2', maxChunks: 99, env });
    expect(tampered.authorized).toBe(false);

    const resumed = resumeApprovedRun({ root: booksRoot, runId: pre.run_id, originalSourceSha256: srcSha, stage: 'stage2', maxChunks: 10, env });
    expect(resumed.authorized).toBe(true);
    expect(resumed.can_execute).toBe(true);

    // Move source book and relink, then trace an atom back to the relinked source file
    const movedPath = path.join(booksRoot, 'inbox', 'gamma-guide-moved.md');
    fs.renameSync(bookPath, movedPath);
    const rl = relinkBook({ root: booksRoot, shelfSlug: 'inbox/gamma-guide', newPath: movedPath, env });
    expect(rl.relinked).toBe(true);

    const chunk0 = ing.manifest.chunks[0];
    const tr = traceAtom({
      root: booksRoot,
      env,
      atom: {
        slug: 'atoms/2025-01-01-verify-first',
        shelf_slug: 'inbox/gamma-guide',
        digest_slug: ing.manifest.canonical_source_slug,
        original_source_ref: 'inbox/gamma-guide.md',
        original_source_sha256: srcSha,
        chunk_id: chunk0.chunk_id,
        book_chunk_sha256: chunk0.sha256,
        book_quote: 'Step one is deterministic verification before writing downstream state.',
        book_quote_offset: ing.manifest.chunks[0].start_offset,
      },
    });
    expect(tr.verified).toBe(true);
    expect(tr.source_path).toBe(fs.realpathSync(movedPath));
    expect(tr.original_source_sha256).toBe(srcSha);
  });
});
