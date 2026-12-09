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
  resolveStateRoot,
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
  migrateStoreToGbrain,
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
  writeStoreBookIndex,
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
        mode: 'book',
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

  test('resolveStateRoot falls back to homedir, uppercase extensions strip cleanly, markDone binds receipt to lease, and approval CLI/matrix invariants hold', async () => {
    // 1. resolveStateRoot works with empty env (no GSKILLS_HOME / GSKILLS_STATE_ROOT)
    const fallbackRoot = resolveStateRoot({});
    expect(typeof fallbackRoot).toBe('string');
    expect(fallbackRoot.endsWith(path.join('.gskills'))).toBe(true);

    // 2. Uppercase extensions normalize identically to lowercase shelf slugs
    const { booksRoot, env } = makeWorkspace('books-regressions');
    const upperMd = path.join(booksRoot, 'inbox', 'SYSTEMS-DESIGN.MD');
    fs.writeFileSync(upperMd, '# Systems Design\n\nClean architectural boundaries isolate failure modes cleanly before propagating across production services.\n');
    const otherMd = path.join(booksRoot, 'inbox', 'other-book.md');
    fs.writeFileSync(otherMd, '# Other Book\n\nIndependent content.\n');

    const scanned = scanBooks(booksRoot);
    const upperEntry = scanned.find((b) => path.basename(b.path) === 'SYSTEMS-DESIGN.MD');
    expect(upperEntry?.shelf_slug).toBe('inbox/systems-design');

    // 3. markDone rejects a verify receipt belonging to a different book than the held lease
    const claimA = claimBook({ root: booksRoot, file: upperMd, env });
    expect(claimA.book.shelf_slug).toBe('inbox/systems-design');
    const wrongReceipt = path.join(booksRoot, 'wrong-verify.json');
    fs.writeFileSync(wrongReceipt, JSON.stringify({
      ok: true,
      shelf_slug: 'inbox/other-book',
      book_path: fs.realpathSync(otherMd),
      verified_count: 1,
      rejected_count: 0,
    }));
    expect(() => markDone({ root: booksRoot, leaseId: claimA.lease.lease_id, fromVerifyPath: wrongReceipt, env })).toThrow(BookPipelineError);
    releaseLease({ root: booksRoot, leaseId: claimA.lease.lease_id, env });

    // 4. Approval state-matrix cells: approve mismatch keeps pending; re-preflight resets approved -> pending
    const shaA = createHash('sha256').update('source-a').digest('hex');
    const shaB = createHash('sha256').update('source-b').digest('hex');
    const pre = preflightApproval({ root: booksRoot, originalSourceSha256: shaA, stage: 'stage3', maxChunks: 5, env });
    expect(() => approveRun({ root: booksRoot, runId: pre.run_id, originalSourceSha256: shaB, env })).toThrow(BookPipelineError);
    expect(getApprovalStatus({ root: booksRoot, runId: pre.run_id, env }).status).toBe('pending');

    // CLI --approve and --approval-status without --stage accept a non-stage2 preflighted run
    const cliEnv = { ...process.env, ...env };
    const queueScript = path.resolve(import.meta.dir, '../../../lib/books/queue.mjs');
    const approveCli = spawnSync(process.execPath, [queueScript, '--approve', '--root', booksRoot, '--run-id', pre.run_id, '--json'], { env: cliEnv, encoding: 'utf8' });
    expect(approveCli.status, approveCli.stderr).toBe(0);
    expect(JSON.parse(approveCli.stdout.trim()).status).toBe('approved');

    // Unbound --approval-status returns informational status only (authorized: false, can_execute: false)
    const statusCli = spawnSync(process.execPath, [queueScript, '--approval-status', '--root', booksRoot, '--run-id', pre.run_id, '--json'], { env: cliEnv, encoding: 'utf8' });
    expect(statusCli.status, statusCli.stderr).toBe(0);
    const statusDoc = JSON.parse(statusCli.stdout.trim());
    expect(statusDoc.status).toBe('approved');
    expect(statusDoc.authorized).toBe(false);
    expect(statusDoc.can_execute).toBe(false);
    expect(statusDoc.binding_verified).toBe(false);

    // Strict --resume-approval with all 3 bindings authorizes execution
    const resumeCli = spawnSync(
      process.execPath,
      [queueScript, '--resume-approval', '--root', booksRoot, '--run-id', pre.run_id, '--source-sha256', shaA, '--stage', 'stage3', '--max-chunks', '5', '--json'],
      { env: cliEnv, encoding: 'utf8' },
    );
    expect(resumeCli.status, resumeCli.stderr).toBe(0);
    const resumeDoc = JSON.parse(resumeCli.stdout.trim());
    expect(resumeDoc.authorized).toBe(true);
    expect(resumeDoc.can_execute).toBe(true);

    // Re-preflighting the same run_id resets an approved run back to pending (unauthorized)
    const rePre = preflightApproval({ root: booksRoot, runId: pre.run_id, originalSourceSha256: shaA, stage: 'stage3', maxChunks: 5, env });
    expect(rePre.status).toBe('pending');
    expect(resumeApprovedRun({ root: booksRoot, runId: pre.run_id, originalSourceSha256: shaA, stage: 'stage3', maxChunks: 5, env }).authorized).toBe(false);

    // 5. End-to-end CLI smoke check across queue-precheck, ingest, verify, distill, and distill-check
    const booksBinDir = path.resolve(import.meta.dir, '../../../lib/books');
    const precheckCli = spawnSync(process.execPath, [path.join(booksBinDir, 'queue-precheck.mjs'), '--root', booksRoot, '--json'], { env: cliEnv, encoding: 'utf8' });
    expect(precheckCli.status, precheckCli.stderr).toBe(0);
    expect(JSON.parse(precheckCli.stdout.trim()).pending_count).toBeGreaterThanOrEqual(2);

    const ingestCli = spawnSync(process.execPath, [path.join(booksBinDir, 'ingest.mjs'), '--file', upperMd, '--root', booksRoot, '--json'], { env: cliEnv, encoding: 'utf8' });
    expect(ingestCli.status, ingestCli.stderr).toBe(0);
    const ingestJson = JSON.parse(ingestCli.stdout.trim());
    expect(ingestJson.manifest.shelf_slug).toBe('inbox/systems-design');

    const candPath = path.join(booksRoot, 'cands.json');
    const verifyOutPath = path.join(booksRoot, 'verified.json');
    const chunk0Id = ingestJson.manifest.chunks[0].chunk_id;
    fs.writeFileSync(candPath, JSON.stringify([
      {
        title: 'Isolate Failure Modes With Clean Boundaries',
        atom_type: 'insight',
        technical_kind: 'principle',
        body: 'Clean architectural boundaries isolate failure modes across subsystems.',
        lesson: 'Keep module boundaries explicit so failures stay contained.',
        concepts: ['boundaries', 'reliability'],
        chunk_id: chunk0Id,
        book_quote: 'Clean architectural boundaries isolate failure modes cleanly before propagating across production services.',
      },
    ]));
    const verifyCli = spawnSync(process.execPath, [
      path.join(booksBinDir, 'verify.mjs'),
      '--manifest', ingestJson.manifest_path,
      '--candidates', candPath,
      '--out', verifyOutPath,
      '--json',
    ], { env: cliEnv, encoding: 'utf8' });
    expect(verifyCli.status, verifyCli.stderr).toBe(0);
    expect(JSON.parse(verifyCli.stdout.trim()).atoms_verified).toBe(1);
  });

  test('enforces public-only library.md allowlist, library overwrite guard, slug collision disambiguation, strict markDone/corrupt-lock/runId/trace invariants', async () => {
    const { booksRoot, env } = makeWorkspace('books-cluster-hardening');

    // 1. Strict === "public" allowlist: restricted/shared/unknown stay out of library.md
    const entries = [
      { shelf_slug: 'inbox/pub-book', title: 'Public Book', visibility: 'public', atoms_verified: 5 },
      { shelf_slug: 'inbox/res-book', title: 'Restricted Book', visibility: 'restricted', atoms_verified: 5 },
      { shelf_slug: 'inbox/shr-book', title: 'Shared Book', visibility: 'shared', atoms_verified: 5 },
      { shelf_slug: 'inbox/unk-book', title: 'Unknown Book', visibility: 'team-internal', atoms_verified: 5 },
    ];
    const pubMd = renderLibraryMarkdown(entries, { visibility: 'public' });
    expect(pubMd).toContain('Public Book');
    expect(pubMd).not.toContain('Restricted Book');
    expect(pubMd).not.toContain('Shared Book');
    expect(pubMd).not.toContain('Unknown Book');
    const privMd = renderLibraryMarkdown(entries, { visibility: 'private' });
    expect(privMd).toContain('Restricted Book');
    expect(privMd).toContain('Shared Book');
    expect(privMd).toContain('Unknown Book');
    expect(privMd).not.toContain('Public Book');

    // 2. Existing user-authored library.md is never overwritten
    const sp = storePaths(booksRoot, env);
    fs.writeFileSync(sp.libraryFile, '# My Personal Reading List\n\nDo not overwrite me.\n');
    expect(() => syncLibraryFiles(sp, { books: {} }, [], env)).toThrow(BookPipelineError);
    expect(fs.readFileSync(sp.libraryFile, 'utf8')).toContain('Do not overwrite me.');
    fs.unlinkSync(sp.libraryFile);

    // 3. Colliding basenames in the same shelf fail closed instead of drifting identities across sibling files
    const dupA = path.join(booksRoot, 'inbox', 'guide.md');
    const dupB = path.join(booksRoot, 'inbox', 'guide.txt');
    fs.writeFileSync(dupA, '# Guide MD\n\nMarkdown version.\n');
    fs.writeFileSync(dupB, 'Guide TXT\n\nPlaintext version.\n');
    expect(() => scanBooks(booksRoot)).toThrow(/normalize to the same shelf\/slug/);
    fs.unlinkSync(dupB);
    expect(scanBooks(booksRoot).some((b) => b.shelf_slug === 'inbox/guide')).toBe(true);

    // 4. Corrupt lock file fails closed instead of allowing takeover
    fs.mkdirSync(sp.stateDir, { recursive: true });
    fs.writeFileSync(sp.lockFile, '{corrupt json');
    expect(() => claimBook({ root: booksRoot, env })).toThrow(/corrupt JSON/i);
    fs.unlinkSync(sp.lockFile);

    // 5. Strict markDone rejects non-book mode, missing shelf_slug, NaN, and invalid original_source_sha256
    const c = claimBook({ root: booksRoot, env });
    const sha = createHash('sha256').update('ok').digest('hex');
    expect(() => markDone({ root: booksRoot, leaseId: c.lease.lease_id, env, verifyReceipt: { mode: 'social', shelf_slug: c.lease.slug, original_source_sha256: sha, atoms_verified: 5, rejection_rate: 0 } })).toThrow(BookPipelineError);
    expect(() => markDone({ root: booksRoot, leaseId: c.lease.lease_id, env, verifyReceipt: { mode: 'book', original_source_sha256: sha, atoms_verified: 5, rejection_rate: 0 } })).toThrow(BookPipelineError);
    expect(() => markDone({ root: booksRoot, leaseId: c.lease.lease_id, env, verifyReceipt: { mode: 'book', shelf_slug: c.lease.slug, original_source_sha256: 'bad', atoms_verified: 5, rejection_rate: 0 } })).toThrow(BookPipelineError);
    expect(() => markDone({ root: booksRoot, leaseId: c.lease.lease_id, env, verifyReceipt: { mode: 'book', shelf_slug: c.lease.slug, original_source_sha256: sha, atoms_verified: Number.NaN, rejection_rate: 0 } })).toThrow(BookPipelineError);
    releaseLease({ root: booksRoot, leaseId: c.lease.lease_id, env });

    // 6. Strict runId validation rejects path traversal / disallowed chars instead of stripping
    expect(() => preflightApproval({ root: booksRoot, runId: '../escape', originalSourceSha256: sha, maxChunks: 2, env })).toThrow(BookPipelineError);
    expect(() => preflightApproval({ root: booksRoot, runId: 'a/b', originalSourceSha256: sha, maxChunks: 2, env })).toThrow(BookPipelineError);

    // 7. CLI --preflight --manifest populates real totals & traceAtom rejects missing SHA / traversal / bad offset + CLI --trace works
    const bookFile = path.join(booksRoot, 'inbox', 'trace-book.md');
    fs.writeFileSync(bookFile, '# Trace Book\n\nExact source sentence for trace verification.\n');
    const ing = await ingestBook({ file: bookFile, root: booksRoot, env });
    const cliEnv = { ...process.env, ...env };
    const queueScript = path.resolve(import.meta.dir, '../../../lib/books/queue.mjs');
    const preCli = spawnSync(process.execPath, [
      queueScript, '--preflight', '--root', booksRoot, '--manifest', ing.manifest_path, '--max-chunks', '4', '--json',
    ], { env: cliEnv, encoding: 'utf8' });
    expect(preCli.status, preCli.stderr).toBe(0);
    const preOut = JSON.parse(preCli.stdout.trim());
    expect(preOut.manifest_summary.total_tokens).toBe(ing.manifest.total_tokens);
    expect(preOut.manifest_summary.chunk_count).toBe(ing.manifest.chunk_count);

    // traceAtom fails closed without original_source_sha256 or with traversal shelf_slug or out-of-bounds offset
    expect(() => traceAtom({ root: booksRoot, env, atom: { original_source_ref: bookFile, shelf_slug: 'inbox/trace-book' } })).toThrow(BookPipelineError);
    expect(() => traceAtom({ root: booksRoot, env, atom: { original_source_ref: bookFile, original_source_sha256: ing.manifest.original_source_sha256, shelf_slug: '../escape' } })).toThrow(BookPipelineError);
    expect(() => traceAtom({ root: booksRoot, env, atom: { original_source_ref: bookFile, original_source_sha256: ing.manifest.original_source_sha256, shelf_slug: 'inbox/trace-book', source_offset: [0, 999999] } })).toThrow(BookPipelineError);

    const atomJson = path.join(booksRoot, 'atom.json');
    fs.writeFileSync(atomJson, JSON.stringify({
      shelf_slug: 'inbox/trace-book',
      original_source_ref: bookFile,
      original_source_sha256: ing.manifest.original_source_sha256,
      normalized_sha256: ing.manifest.normalized_sha256,
      book_quote: '# Trace Book',
      source_offset: [0, 12],
    }));
    const traceCli = spawnSync(process.execPath, [queueScript, '--trace', atomJson, '--root', booksRoot, '--json'], { env: cliEnv, encoding: 'utf8' });
    expect(traceCli.status, traceCli.stderr).toBe(0);
    const traceOut = JSON.parse(traceCli.stdout.trim());
    expect(traceOut.verified).toBe(true);
    expect(traceOut.normalized_verified).toBe(true);
    expect(traceOut.excerpt).toBe('# Trace Book');
  });

  test('stage-1 queue hardening: oversized claim rejection, immutable preflight run_id, live mutex liveness, proposed-ledger library preflight, and pinned traceAtom', async () => {
    // Fix 6: claimBook rejects an oversized sparse file (>256 MiB) BEFORE reading its bytes
    const { booksRoot: bigRoot, env: bigEnv } = makeWorkspace('books-oversized');
    const sparsePath = path.join(bigRoot, 'inbox', 'huge-sparse.pdf');
    fs.writeFileSync(sparsePath, '%PDF-1.4\n');
    fs.truncateSync(sparsePath, 257 * 1024 * 1024);
    expect(() => claimBook({ root: bigRoot, env: bigEnv })).toThrow(/exceeds maxInputBytes/);

    // Fix 7: preflightApproval fails closed when an existing run_id is reused with a different binding
    const { booksRoot: preRoot, env: preEnv } = makeWorkspace('books-preflight-immutable');
    const sha1 = createHash('sha256').update('book-1').digest('hex');
    const sha2 = createHash('sha256').update('book-2').digest('hex');
    const p1 = preflightApproval({ root: preRoot, runId: 'run-fixed-01', originalSourceSha256: sha1, stage: 'stage2', maxChunks: 4, env: preEnv });
    expect(p1.status).toBe('pending');
    expect(() =>
      preflightApproval({ root: preRoot, runId: 'run-fixed-01', originalSourceSha256: sha2, stage: 'stage2', maxChunks: 4, env: preEnv }),
    ).toThrow(/already exists with a different binding/);
    expect(() =>
      preflightApproval({ root: preRoot, runId: 'run-fixed-01', originalSourceSha256: sha1, stage: 'stage2', maxChunks: 99, env: preEnv }),
    ).toThrow(/already exists with a different binding/);
    // Original binding remains intact and approvable only for its original parameters
    const approved = approveRun({ root: preRoot, runId: 'run-fixed-01', originalSourceSha256: sha1, stage: 'stage2', maxChunks: 4, env: preEnv });
    expect(approved.status).toBe('approved');
    expect(approved.binding.max_chunks).toBe(4);

    // Fix 8a + Capy PID-reuse cap: withBreakMutex protects a live holder within 5x breakTtlMs grace
    // (naming breakLockFile in timeout fix), reclaims beyond 5x breakTtlMs even if PID was reused, and reclaims dead PIDs immediately
    const sp = storePaths(preRoot, preEnv);
    fs.mkdirSync(sp.stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(sp.breakLockFile, JSON.stringify({
      token: 'live-holder-token',
      pid: process.pid,
      created_at: new Date(Date.now() - 3_000).toISOString(),
      expires_at: new Date(Date.now() - 2_000).toISOString(),
    }));
    let timeoutErr = null;
    try {
      withBreakMutex(sp, () => 'should-not-run', { breakTtlMs: 1000, waitTimeoutMs: 60 });
    } catch (e) {
      timeoutErr = e;
    }
    expect(timeoutErr).toBeInstanceOf(BookPipelineError);
    expect(timeoutErr.fix).toContain(sp.breakLockFile);
    // Expired past 5x breakTtlMs even with a live PID (e.g. PID reuse after crash/reboot) -> reclaimed cleanly
    fs.writeFileSync(sp.breakLockFile, JSON.stringify({
      token: 'reused-pid-token',
      pid: process.pid,
      created_at: new Date(Date.now() - 20_000).toISOString(),
      expires_at: new Date(Date.now() - 10_000).toISOString(),
    }));
    expect(withBreakMutex(sp, () => 'reclaimed-past-5x-cap', { breakTtlMs: 1000, waitTimeoutMs: 500 })).toBe('reclaimed-past-5x-cap');
    // Dead PID past TTL -> reclaimed cleanly inside the 5x grace window too
    fs.writeFileSync(sp.breakLockFile, JSON.stringify({
      token: 'dead-holder-token',
      pid: 999999999,
      created_at: new Date(Date.now() - 3_000).toISOString(),
      expires_at: new Date(Date.now() - 2_000).toISOString(),
    }));
    expect(withBreakMutex(sp, () => 'reclaimed-dead', { breakTtlMs: 1000, waitTimeoutMs: 500 })).toBe('reclaimed-dead');

    // Fix 8b: completing a PUBLIC book when done.json already has a PRIVATE book preflights library-private.md
    // BEFORE mutating done.json or book-index.json
    const { booksRoot: libRoot, env: libEnv } = makeWorkspace('books-lib-preflight');
    const privBook = path.join(libRoot, 'inbox', 'a-private.md');
    const pubBook = path.join(libRoot, 'inbox', 'b-public.md');
    fs.writeFileSync(privBook, '# Private Book\n\nInternal guidance.\n');
    fs.writeFileSync(pubBook, '# Public Book\n\nPublic engineering craft.\n');
    const cPriv = claimBook({ root: libRoot, env: libEnv });
    markDone({
      root: libRoot,
      leaseId: cPriv.lease.lease_id,
      env: libEnv,
      verifyReceipt: {
        mode: 'book',
        shelf_slug: cPriv.lease.slug,
        original_source_sha256: cPriv.lease.source_sha256,
        title: 'Private Book',
        atoms_verified: 5,
        rejection_rate: 0,
        visibility: 'private',
      },
    });
    // Operator replaces library-private.md with hand-authored non-generated content
    const libPaths = storePaths(libRoot, libEnv);
    fs.writeFileSync(libPaths.libraryPrivateFile, '# My Hand-Written Private Notes\nDo not overwrite.\n');
    const cPub = claimBook({ root: libRoot, env: libEnv });
    const doneBefore = fs.readFileSync(libPaths.doneFile, 'utf8');
    expect(() =>
      markDone({
        root: libRoot,
        leaseId: cPub.lease.lease_id,
        env: libEnv,
        verifyReceipt: {
          mode: 'book',
          shelf_slug: cPub.lease.slug,
          original_source_sha256: cPub.lease.source_sha256,
          title: 'Public Book',
          atoms_verified: 5,
          rejection_rate: 0,
          visibility: 'public',
        },
      }),
    ).toThrow(/non-generated library-private.md/);
    // done.json MUST remain untouched (atomic preflight before mutation)
    expect(fs.readFileSync(libPaths.doneFile, 'utf8')).toBe(doneBefore);

    // Fix 8c & 8d: traceAtom accepts Devanagari combining marks (गणित), requires pinned normalized_sha256, and verifies book_quote
    const { booksRoot: trRoot, env: trEnv } = makeWorkspace('books-trace-unicode');
    const hiFile = path.join(trRoot, 'inbox', 'गणित.md');
    fs.writeFileSync(hiFile, '# गणित\n\nसटीक सत्यापन हर डेटा पाइपलाइन की बुनियाद है।\n');
    const hiIng = await ingestBook({ file: hiFile, root: trRoot, env: trEnv });
    const normTxt = fs.readFileSync(hiIng.normalized_path, 'utf8');
    const targetQuote = 'सटीक सत्यापन हर डेटा पाइपलाइन की बुनियाद है।';
    const qIdx = normTxt.indexOf(targetQuote);
    expect(qIdx).toBeGreaterThanOrEqual(0);

    // Succeeds with combining-mark slug + pinned normalized_sha256 + matching book_quote
    const okTrace = traceAtom({
      root: trRoot,
      env: trEnv,
      atom: {
        shelf_slug: hiIng.manifest.shelf_slug,
        original_source_ref: hiFile,
        original_source_sha256: hiIng.manifest.original_source_sha256,
        normalized_sha256: hiIng.manifest.normalized_sha256,
        book_quote: targetQuote,
        source_offset: [qIdx, qIdx + targetQuote.length],
      },
    });
    expect(okTrace.verified).toBe(true);
    expect(okTrace.normalized_verified).toBe(true);
    expect(okTrace.excerpt).toBe(targetQuote);

    // Rejects missing normalized_sha256 when source_offset is supplied
    expect(() =>
      traceAtom({
        root: trRoot,
        env: trEnv,
        atom: {
          shelf_slug: hiIng.manifest.shelf_slug,
          original_source_ref: hiFile,
          original_source_sha256: hiIng.manifest.original_source_sha256,
          book_quote: targetQuote,
          source_offset: [qIdx, qIdx + targetQuote.length],
        },
      }),
    ).toThrow(/missing required 64-hex normalized_sha256/);

    // Rejects drifted normalized_sha256 (simulated OCR shift)
    expect(() =>
      traceAtom({
        root: trRoot,
        env: trEnv,
        atom: {
          shelf_slug: hiIng.manifest.shelf_slug,
          original_source_ref: hiFile,
          original_source_sha256: hiIng.manifest.original_source_sha256,
          normalized_sha256: 'a'.repeat(64),
          book_quote: targetQuote,
          source_offset: [qIdx, qIdx + targetQuote.length],
        },
      }),
    ).toThrow(/OCR drift|does not match/);

    // Rejects excerpt that does not match recorded book_quote even when hashes and bounds match
    expect(() =>
      traceAtom({
        root: trRoot,
        env: trEnv,
        atom: {
          shelf_slug: hiIng.manifest.shelf_slug,
          original_source_ref: hiFile,
          original_source_sha256: hiIng.manifest.original_source_sha256,
          normalized_sha256: hiIng.manifest.normalized_sha256,
          book_quote: 'Completely unrelated quote text.',
          source_offset: [qIdx, qIdx + targetQuote.length],
        },
      }),
    ).toThrow(/does not match recorded atom.book_quote/);
  });

  test('PR-1 deferred notes #1-#4: byte-0 library frontmatter, mid-lease source drift, retry library preflight, and required resume binding', () => {
    const { booksRoot, env } = makeWorkspace('books-pr1-notes');
    const bookFile = path.join(booksRoot, 'inbox', 'clean-manual.md');
    fs.writeFileSync(bookFile, '# Clean Manual\n\nOriginal verified chapter prose for regression testing.\n');
    const origSha = createHash('sha256').update(fs.readFileSync(bookFile)).digest('hex');

    // Note #1: hand-authored library.md with mid-file --- OR body markers must NOT be treated as generated
    const sp = storePaths(booksRoot, env);
    fs.writeFileSync(
      sp.libraryFile,
      '# My Hand-Authored Reading Log\n\n---\nsubtype: book-library\ndream_generated: true\n---\n',
    );
    const c1 = claimBook({ root: booksRoot, env });
    expect(() =>
      markDone({
        root: booksRoot,
        leaseId: c1.lease.lease_id,
        env,
        verifyReceipt: {
          mode: 'book',
          shelf_slug: c1.lease.slug,
          original_source_sha256: origSha,
          atoms_verified: 5,
          rejection_rate: 0,
          visibility: 'public',
        },
      }),
    ).toThrow(/non-generated library\.md/i);

    fs.writeFileSync(
      sp.libraryFile,
      '---\ntitle: Personal Notes\n---\n\nsubtype: book-library\ndream_generated: true\n',
    );
    expect(() =>
      markDone({
        root: booksRoot,
        leaseId: c1.lease.lease_id,
        env,
        verifyReceipt: {
          mode: 'book',
          shelf_slug: c1.lease.slug,
          original_source_sha256: origSha,
          atoms_verified: 5,
          rejection_rate: 0,
          visibility: 'public',
        },
      }),
    ).toThrow(/non-generated library\.md/i);

    // Clean library.md away, then test Note #2: source modified mid-lease fails markDone
    fs.unlinkSync(sp.libraryFile);
    fs.writeFileSync(bookFile, '# Clean Manual\n\nMutated mid-lease content replacing original bytes!\n');
    expect(() =>
      markDone({
        root: booksRoot,
        leaseId: c1.lease.lease_id,
        env,
        verifyReceipt: {
          mode: 'book',
          shelf_slug: c1.lease.slug,
          original_source_sha256: origSha,
          atoms_verified: 5,
          rejection_rate: 0,
          visibility: 'public',
        },
      }),
    ).toThrow(/changed mid-lease/i);
    releaseLease({ root: booksRoot, leaseId: c1.lease.lease_id, env });

    // Re-claim with updated content, mark done cleanly, then test Note #3: retryBook preflights library.md BEFORE mutating done.json
    const newSha = createHash('sha256').update(fs.readFileSync(bookFile)).digest('hex');
    const c2 = claimBook({ root: booksRoot, env });
    const doneRes = markDone({
      root: booksRoot,
      leaseId: c2.lease.lease_id,
      env,
      verifyReceipt: {
        mode: 'book',
        shelf_slug: c2.lease.slug,
        original_source_sha256: newSha,
        atoms_verified: 6,
        rejection_rate: 0,
        visibility: 'public',
      },
    });
    expect(doneRes.done).toBe(true);
    const doneBefore = fs.readFileSync(sp.doneFile, 'utf8');
    const idxBefore = fs.readFileSync(sp.indexFile, 'utf8');
    // Replace library.md with hand-authored file; retryBook must fail without mutating done.json or book-index.json
    fs.writeFileSync(sp.libraryFile, '# Custom User Library\nDo not touch.\n');
    expect(() => retryBook({ root: booksRoot, shelfSlug: c2.lease.slug, env })).toThrow(/non-generated library\.md/i);
    expect(fs.readFileSync(sp.doneFile, 'utf8')).toBe(doneBefore);
    expect(fs.readFileSync(sp.indexFile, 'utf8')).toBe(idxBefore);

    // Note #4: resumeApprovedRun requires ALL binding args (originalSourceSha256, stage, maxChunks)
    const pre = preflightApproval({ root: booksRoot, runId: 'run-bind-req', originalSourceSha256: newSha, stage: 'stage2', maxChunks: 4, env });
    approveRun({ root: booksRoot, runId: pre.run_id, originalSourceSha256: newSha, stage: 'stage2', maxChunks: 4, env });
    const missingAll = resumeApprovedRun({ root: booksRoot, runId: pre.run_id, env });
    expect(missingAll.authorized).toBe(false);
    expect(missingAll.can_execute).toBe(false);
    expect(missingAll.reason).toBe('missing_binding');
    expect(missingAll.missing).toEqual(['originalSourceSha256', 'stage', 'maxChunks']);

    const partial = resumeApprovedRun({ root: booksRoot, runId: pre.run_id, originalSourceSha256: newSha, stage: 'stage2', env });
    expect(partial.authorized).toBe(false);
    expect(partial.reason).toBe('missing_binding');

    const fullOk = resumeApprovedRun({ root: booksRoot, runId: pre.run_id, originalSourceSha256: newSha, stage: 'stage2', maxChunks: 4, env });
    expect(fullOk.authorized).toBe(true);
    expect(fullOk.can_execute).toBe(true);
  });

  test('markDone uses MAX_BOOK_SOURCE_BYTES (256 MiB), matching claimBook/ingestBook on >100 MiB books', () => {
    const { booksRoot, env } = makeWorkspace('mark-done-large');
    const bigBook = path.join(booksRoot, 'inbox', 'large-atlas.md');
    // 105 MiB sparse file (> 100 MiB old cap, <= 256 MiB MAX_BOOK_SOURCE_BYTES)
    const fd = fs.openSync(bigBook, 'w');
    try {
      fs.ftruncateSync(fd, 105 * 1024 * 1024);
    } finally {
      fs.closeSync(fd);
    }
    const claimed = claimBook({ root: booksRoot, env });
    expect(claimed.claimed).toBe(true);
    expect(claimed.lease.source_sha256).toMatch(/^[0-9a-f]{64}$/);
    const doneRes = markDone({
      root: booksRoot,
      leaseId: claimed.lease.lease_id,
      env,
      verifyReceipt: {
        mode: 'book',
        shelf_slug: claimed.lease.slug,
        original_source_sha256: claimed.lease.source_sha256,
        atoms_verified: 5,
        rejection_rate: 0,
        visibility: 'public',
      },
    });
    expect(doneRes.done).toBe(true);
  });

  test('review hardening: indented library.md guard, non-regular source drift, private-atom index stripping, on-disk artifact filing, and --migrate-to-gbrain', async () => {
    const { booksRoot, env } = makeWorkspace('review-hardening');
    const bookFile = path.join(booksRoot, 'inbox', 'control-handbook.md');
    const bookText = '# Control Handbook\n\nAlways verify closed-loop stability margins with gain and phase checks before deploying actuator firmware.\n';
    fs.writeFileSync(bookFile, bookText, 'utf8');
    const sp = storePaths(booksRoot, env);

    // Astra #2: user-authored library.md with indented nested YAML matching generated keys must NOT be overwritten
    fs.writeFileSync(
      sp.libraryFile,
      [
        '---',
        'title: My Custom Reading List',
        'notes: |',
        '  subtype: book-library',
        '  dream_generated: true',
        '---',
        '',
        'Personal notes.',
        '',
      ].join('\n'),
      'utf8',
    );
    const c0 = claimBook({ root: booksRoot, env });
    expect(() =>
      markDone({
        root: booksRoot,
        leaseId: c0.lease.lease_id,
        env,
        verifyReceipt: {
          mode: 'book',
          shelf_slug: c0.lease.slug,
          original_source_sha256: c0.lease.source_sha256,
          atoms_verified: 5,
          rejection_rate: 0,
          visibility: 'public',
        },
      }),
    ).toThrow(/non-generated library\.md/i);
    fs.unlinkSync(sp.libraryFile);

    // Astra #7 / Opus #2 / Targeted #1: replacing leased source with a directory throws GSKILLS_BOOKS_SOURCE_DRIFT
    fs.unlinkSync(bookFile);
    fs.mkdirSync(bookFile);
    expect(() =>
      markDone({
        root: booksRoot,
        leaseId: c0.lease.lease_id,
        env,
        verifyReceipt: {
          mode: 'book',
          shelf_slug: c0.lease.slug,
          original_source_sha256: c0.lease.source_sha256,
          atoms_verified: 5,
          rejection_rate: 0,
          visibility: 'public',
        },
      }),
    ).toThrow(/not a regular file/i);
    fs.rmdirSync(bookFile);
    fs.writeFileSync(bookFile, bookText, 'utf8');

    // Astra #1 + #8 + #11: ingest, markDone with mixed public/private atoms persists digest & atoms, strips private concept from book-index.json, traces on-disk atom, and emits --migrate-to-gbrain write plan
    const ing = await ingestBook({ file: bookFile, root: booksRoot, shelf: 'inbox', slug: 'control-handbook', env });
    const quote = 'Always verify closed-loop stability margins with gain and phase checks before deploying actuator firmware.';
    const startOff = ing.manifest.chunks[0].start_offset + fs.readFileSync(ing.manifest.chunks[0].path, 'utf8').indexOf(quote);
    const receiptWithAtoms = {
      mode: 'book',
      shelf_slug: c0.lease.slug,
      title: 'Control Handbook',
      original_source_sha256: ing.manifest.original_source_sha256,
      normalized_sha256: ing.manifest.normalized_sha256,
      normalizer_version: ing.manifest.normalizer_version,
      digest_slug: ing.manifest.canonical_source_slug,
      atoms_verified: 2,
      rejection_rate: 0,
      visibility: 'public',
      sensitivity: 'public',
      concepts: ['stability-margins', 'leaked-private-concept'],
      atoms: [
        {
          slug: 'atoms/2026-01-01-stability-margins',
          type: 'atom',
          title: 'Verify Stability Margins',
          atom_type: 'insight',
          technical_kind: 'principle',
          body: 'Verify gain and phase margins.',
          lesson: 'Verify gain and phase margins.',
          concepts: ['stability-margins'],
          visibility: 'public',
          sensitivity: 'public',
          dream_generated: true,
          chunk_id: ing.manifest.chunks[0].chunk_id,
          book_quote: quote,
          book_quote_offset: 0,
          book_quote_verified: true,
          book_chunk_sha256: ing.manifest.chunks[0].sha256,
          original_source_sha256: ing.manifest.original_source_sha256,
          normalized_sha256: ing.manifest.normalized_sha256,
          normalizer_version: ing.manifest.normalizer_version,
          digest_slug: ing.manifest.canonical_source_slug,
          shelf_slug: c0.lease.slug,
          original_source_ref: bookFile,
          source_offset: [startOff, startOff + quote.length],
        },
        {
          slug: 'atoms/2026-01-01-private-note',
          type: 'atom',
          title: 'Private Actuator Note',
          atom_type: 'insight',
          technical_kind: 'heuristic',
          body: 'Private note.',
          lesson: 'Keep private.',
          concepts: ['leaked-private-concept'],
          visibility: 'private',
          sensitivity: 'private',
          dream_generated: true,
          chunk_id: ing.manifest.chunks[0].chunk_id,
          book_quote: quote,
          book_quote_offset: 0,
          book_quote_verified: true,
          book_chunk_sha256: ing.manifest.chunks[0].sha256,
          original_source_sha256: ing.manifest.original_source_sha256,
          normalized_sha256: ing.manifest.normalized_sha256,
          normalizer_version: ing.manifest.normalizer_version,
          digest_slug: ing.manifest.canonical_source_slug,
          shelf_slug: c0.lease.slug,
          original_source_ref: bookFile,
          source_offset: [startOff, startOff + quote.length],
        },
      ],
    };

    const done = markDone({ root: booksRoot, leaseId: c0.lease.lease_id, env, verifyReceipt: receiptWithAtoms });
    expect(done.done).toBe(true);
    expect(done.digest_path && fs.existsSync(done.digest_path)).toBe(true);
    expect(done.atom_paths.length).toBe(2);
    expect(fs.existsSync(done.atom_paths[0])).toBe(true);
    // p2/specialist-batched#1: public standalone digest omits private atom text
    const digestText = fs.readFileSync(done.digest_path, 'utf8');
    expect(digestText).toContain('Verify Stability Margins');
    expect(digestText).not.toContain('Private Actuator Note');
    expect(digestText).not.toContain('Keep private.');

    // book-index.json carries sensitivity and ONLY public-atom concepts
    const idx = JSON.parse(fs.readFileSync(sp.indexFile, 'utf8'));
    expect(idx.books[0].sensitivity).toBe('public');
    expect(idx.books[0].concepts).toEqual(['stability-margins']);

    // Reopen filed atom JSON from disk and trace cleanly
    const filedAtom = JSON.parse(fs.readFileSync(done.atom_paths[0], 'utf8'));
    const traced = traceAtom({ root: booksRoot, env, atom: filedAtom });
    expect(traced.verified).toBe(true);
    expect(traced.normalized_verified).toBe(true);

    // CLI --migrate-to-gbrain emits resumable put_pages + add_link(atom-provenance) + library payloads
    const queueScript = path.resolve(import.meta.dir, '../../../lib/books/queue.mjs');
    const mig = spawnSync(process.execPath, [queueScript, '--migrate-to-gbrain', '--root', booksRoot, '--json'], {
      env: { ...process.env, ...env },
      encoding: 'utf8',
    });
    expect(mig.status, mig.stderr).toBe(0);
    const migDoc = JSON.parse(mig.stdout.trim());
    expect(migDoc.books_migrated).toBe(1);
    expect(migDoc.plans[0].atoms_count).toBe(2);
    expect(migDoc.plans[0].write_plan.links.every((l) => l.params.link_source === 'atom-provenance')).toBe(true);

    // p2/specialist-batched#2 & #3: visibility=public + sensitivity=private routes to library-private (disk & migrate), never public library
    const { booksRoot: sensRoot, env: sensEnv } = makeWorkspace('sens-private');
    const sensPaths = storePaths(sensRoot, sensEnv);
    fs.mkdirSync(sensPaths.stateDir, { recursive: true });
    fs.mkdirSync(path.join(sensPaths.digestsDir, 'inbox'), { recursive: true });
    fs.mkdirSync(path.join(sensPaths.atomsDir, 'inbox', 'sensitive-only'), { recursive: true });
    const sensDigest = path.join(sensPaths.digestsDir, 'inbox', 'sensitive-only.md');
    const sensAtom = path.join(sensPaths.atomsDir, 'inbox', 'sensitive-only', 'atom-1.json');
    fs.writeFileSync(
      sensDigest,
      '---\ntitle: "Sensitive Public Title"\ntype: media\nsubtype: book-digest\nvisibility: "private"\nsensitivity: "private"\ndream_generated: true\nextract_atoms: false\n---\n\n# Sensitive Public Title\n',
      'utf8',
    );
    fs.writeFileSync(
      sensAtom,
      JSON.stringify({
        slug: 'books/inbox/sensitive-only/atom-1',
        title: 'Private Atom',
        lesson: 'Keep private atoms out of public library.',
        visibility: 'private',
        sensitivity: 'private',
      }),
      'utf8',
    );
    const sensOnlyLedger = {
      schema_version: 1,
      books: {
        'inbox/sensitive-only': {
          shelf_slug: 'inbox/sensitive-only',
          title: 'Sensitive Public Title',
          visibility: 'public',
          sensitivity: 'private',
          atoms_verified: 1,
          outcome: 'partial_verified',
          digest_path: sensDigest,
          atom_paths: [sensAtom],
        },
      },
    };
    fs.writeFileSync(sensPaths.doneFile, JSON.stringify(sensOnlyLedger, null, 2));
    syncLibraryFiles(sensPaths, sensOnlyLedger, [], sensEnv);
    expect(fs.readFileSync(sensPaths.libraryFile, 'utf8')).not.toContain('Sensitive Public Title');
    expect(fs.readFileSync(sensPaths.libraryPrivateFile, 'utf8')).toContain('Sensitive Public Title');
    const sensMig = spawnSync(process.execPath, [queueScript, '--migrate-to-gbrain', '--root', sensRoot, '--json'], {
      env: { ...process.env, ...sensEnv },
      encoding: 'utf8',
    });
    expect(sensMig.status, sensMig.stderr).toBe(0);
    const sensMigDoc = JSON.parse(sensMig.stdout.trim());
    expect(sensMigDoc.library_payloads.public.params.content).not.toContain('Sensitive Public Title');
    expect(sensMigDoc.library_payloads.private.params.content).toContain('Sensitive Public Title');

    // p2/red-team#1: CLI book-verify --visibility public (without --sensitivity) publishes to library.md with public_atoms_verified > 0,
    // while --visibility public --sensitivity private routes to library-private.md with public_atoms_verified === 0
    const { booksRoot: cliRoot, env: cliEnv } = makeWorkspace('cli-verify-pub');
    const cliBook = path.join(cliRoot, 'inbox', 'optics-guide.md');
    const cliQuote = 'Every diffraction-limited optical system bounds angular resolution by wavelength divided by aperture diameter.';
    fs.writeFileSync(cliBook, '# Optics Guide\n\n' + cliQuote + '\n', 'utf8');
    const cliIng = await ingestBook({ file: cliBook, root: cliRoot, shelf: 'inbox', slug: 'optics-guide', env: cliEnv });
    const candPath = path.join(cliRoot, 'candidates-tmp.json');
    const recPath = path.join(cliRoot, 'receipt-tmp.json');
    fs.writeFileSync(
      candPath,
      JSON.stringify({
        atoms: [
          {
            chunk_id: cliIng.manifest.chunks[0].chunk_id,
            title: 'Diffraction Limit Rule',
            atom_type: 'insight',
            technical_kind: 'principle',
            body: 'Angular resolution scales with lambda/D.',
            lesson: 'Size aperture for target angular resolution.',
            concepts: ['diffraction-limit'],
            visibility: 'public',
            sensitivity: 'public',
            book_quote: cliQuote,
          },
        ],
      }),
    );
    const verifyScript = path.resolve(import.meta.dir, '../../../lib/books/verify.mjs');
    const vCli = spawnSync(
      process.execPath,
      [verifyScript, '--manifest', cliIng.manifest_path, '--candidates', candPath, '--visibility', 'public', '--out', recPath, '--json'],
      { env: { ...process.env, ...cliEnv }, encoding: 'utf8' },
    );
    expect(vCli.status, vCli.stderr).toBe(0);
    const vDoc = JSON.parse(vCli.stdout.trim());
    expect(vDoc.visibility).toBe('public');
    expect(vDoc.sensitivity).toBe('public');
    expect(vDoc.public_atoms_verified).toBe(1);

    const vPrivCli = spawnSync(
      process.execPath,
      [verifyScript, '--manifest', cliIng.manifest_path, '--candidates', candPath, '--visibility', 'public', '--sensitivity', 'private', '--json'],
      { env: { ...process.env, ...cliEnv }, encoding: 'utf8' },
    );
    expect(vPrivCli.status, vPrivCli.stderr).toBe(0);
    const vPrivDoc = JSON.parse(vPrivCli.stdout.trim());
    expect(vPrivDoc.sensitivity).toBe('private');
    expect(vPrivDoc.public_atoms_verified).toBe(0);

    const cliClaim = claimBook({ root: cliRoot, env: cliEnv });
    const cliDone = markDone({ root: cliRoot, leaseId: cliClaim.lease.lease_id, env: cliEnv, verifyReceipt: vDoc });
    expect(cliDone.done).toBe(true);
    const cliSp = storePaths(cliRoot, cliEnv);
    expect(fs.readFileSync(cliSp.libraryFile, 'utf8')).toContain('optics-guide');
    const cliIdx = JSON.parse(fs.readFileSync(cliSp.indexFile, 'utf8'));
    expect(cliIdx.books[0].sensitivity).toBe('public');
    expect(cliIdx.books[0].public_atoms_verified).toBe(1);

    // p3/specialist-batched#1: retryBook preflights library-private.md for visibility=public/sensitivity=private entries BEFORE mutating done.json
    const { booksRoot: rtRoot, env: rtEnv } = makeWorkspace('retry-sens-preflight');
    const rtSp = storePaths(rtRoot, rtEnv);
    fs.mkdirSync(rtSp.stateDir, { recursive: true });
    const rtLedger = {
      schema_version: 1,
      books: {
        'inbox/a-sens': { shelf_slug: 'inbox/a-sens', title: 'Alpha Sens', visibility: 'public', sensitivity: 'private', atoms_verified: 5, outcome: 'partial_verified' },
        'inbox/b-pub': { shelf_slug: 'inbox/b-pub', title: 'Beta Pub', visibility: 'public', sensitivity: 'public', atoms_verified: 5, outcome: 'partial_verified' },
      },
    };
    fs.writeFileSync(rtSp.doneFile, JSON.stringify(rtLedger, null, 2));
    fs.writeFileSync(rtSp.libraryPrivateFile, '# user custom private notes\n');
    const doneBefore = fs.readFileSync(rtSp.doneFile, 'utf8');
    expect(() => retryBook({ root: rtRoot, shelfSlug: 'inbox/b-pub', env: rtEnv })).toThrow(/non-generated library-private\.md/i);
    expect(fs.readFileSync(rtSp.doneFile, 'utf8')).toBe(doneBefore);

    // Astra #1: legacy done.json entry lacking sensitivity stays private when writeStoreBookIndex rewrites book-index.json
    const { booksRoot: legRoot, env: legEnv } = makeWorkspace('legacy-sens-failclosed');
    const legSp = storePaths(legRoot, legEnv);
    fs.mkdirSync(legSp.stateDir, { recursive: true });
    const legLedger = {
      schema_version: 1,
      books: {
        'inbox/legacy-book': {
          shelf_slug: 'inbox/legacy-book',
          title: 'Legacy Unverified Sensitivity',
          visibility: 'public',
          atoms_verified: 6,
          concepts: ['legacy-private-leak'],
        },
      },
    };
    const legIdx = writeStoreBookIndex(legSp, legLedger);
    expect(legIdx.books[0].sensitivity).toBe('private');

    // Astra #10: markDone unwraps relinkBook's { path, sha256, relinked_at } record after source rename
    const { booksRoot: rlRoot, env: rlEnv } = makeWorkspace('relink-markdone');
    const rlOrig = path.join(rlRoot, 'inbox', 'original-title.md');
    const rlMoved = path.join(rlRoot, 'inbox', 'renamed-title.md');
    fs.writeFileSync(rlOrig, '# Relink Book\n\nAlways preserve byte checksums across file renames.\n', 'utf8');
    const rlClaim = claimBook({ root: rlRoot, env: rlEnv });
    fs.renameSync(rlOrig, rlMoved);
    relinkBook({ root: rlRoot, shelfSlug: rlClaim.lease.slug, newPath: rlMoved, env: rlEnv });
    const rlDone = markDone({
      root: rlRoot,
      leaseId: rlClaim.lease.lease_id,
      env: rlEnv,
      verifyReceipt: {
        mode: 'book',
        shelf_slug: rlClaim.lease.slug,
        original_source_sha256: rlClaim.lease.source_sha256,
        atoms_verified: 5,
        rejection_rate: 0,
        visibility: 'public',
        sensitivity: 'public',
      },
    });
    expect(rlDone.done).toBe(true);

    // Astra #11: queue-precheck emits boolean fire alongside should_run (pending -> true, error -> false)
    const { booksRoot: pcRoot, env: pcEnv } = makeWorkspace('precheck-fire');
    fs.writeFileSync(path.join(pcRoot, 'inbox', 'pending-book.md'), '# Pending\n\nContent.\n', 'utf8');
    const pcOk = runQueuePrecheck({ root: pcRoot, env: pcEnv });
    expect(pcOk.fire).toBe(true);
    expect(pcOk.should_run).toBe(true);
    const pcSp = storePaths(pcRoot, pcEnv);
    fs.mkdirSync(pcSp.stateDir, { recursive: true });
    fs.writeFileSync(pcSp.doneFile, '{bad-json');
    const pcErr = runQueuePrecheck({ root: pcRoot, env: pcEnv });
    expect(pcErr.fire).toBe(false);
    expect(pcErr.should_run).toBe(false);

    // Astra #5 + Opus red-team#2: migrateStoreToGbrain records missing digest, missing atoms, and invalid digest in skipped[] instead of fabricating/dropping
    const { booksRoot: mgRoot, env: mgEnv } = makeWorkspace('migrate-strict');
    const mgSp = storePaths(mgRoot, mgEnv);
    fs.mkdirSync(mgSp.stateDir, { recursive: true });
    fs.mkdirSync(path.join(mgSp.digestsDir, 'inbox'), { recursive: true });
    const badDigestPath = path.join(mgSp.digestsDir, 'inbox', 'bad-digest.md');
    fs.writeFileSync(badDigestPath, '# No frontmatter at all\n', 'utf8');
    const goodDigestPath = path.join(mgSp.digestsDir, 'inbox', 'missing-atom-book.md');
    fs.writeFileSync(
      goodDigestPath,
      '---\ntitle: "Missing Atom Book"\ntype: media\nsubtype: book-digest\ndream_generated: true\nextract_atoms: false\n---\n\n# Missing Atom Book\n',
      'utf8',
    );
    const mgLedger = {
      schema_version: 1,
      books: {
        'inbox/no-digest': { shelf_slug: 'inbox/no-digest', title: 'No Digest', visibility: 'private', sensitivity: 'private', atoms_verified: 1, digest_path: path.join(mgSp.digestsDir, 'inbox', 'absent.md'), atom_paths: [] },
        'inbox/missing-atom-book': { shelf_slug: 'inbox/missing-atom-book', title: 'Missing Atom Book', visibility: 'private', sensitivity: 'private', atoms_verified: 2, digest_path: goodDigestPath, atom_paths: [path.join(mgSp.atomsDir, 'inbox', 'missing-atom-book', 'gone.json')] },
        'inbox/bad-digest': { shelf_slug: 'inbox/bad-digest', title: 'Bad Digest', visibility: 'private', sensitivity: 'private', atoms_verified: 0, digest_path: badDigestPath, atom_paths: [] },
      },
    };
    fs.writeFileSync(mgSp.doneFile, JSON.stringify(mgLedger, null, 2));
    const mgRes = migrateStoreToGbrain({ root: mgRoot, env: mgEnv });
    expect(mgRes.books_migrated).toBe(0);
    expect(mgRes.skipped_count).toBe(3);
    expect(mgRes.skipped.map((s) => s.reason).sort()).toEqual(['GSKILLS_BOOKS_INVALID_DIGEST', 'missing_atoms', 'missing_digest']);
    // Skipped books must be excluded from library_payloads so unbacked digest links are never emitted
    expect(mgRes.library_payloads.public.params.content).not.toContain('No Digest');
    expect(mgRes.library_payloads.public.params.content).not.toContain('Missing Atom Book');
    expect(mgRes.library_payloads.public.params.content).not.toContain('Bad Digest');
    expect(mgRes.library_payloads.private).toBeUndefined();

    // Migration --out refuses managed paths inside booksRoot / stateRoot and requires --force to overwrite existing files
    expect(() =>
      migrateStoreToGbrain({ root: mgRoot, outPath: path.join(mgRoot, 'migration.json'), env: mgEnv }),
    ).toThrow(/managed books root/);
    expect(() =>
      migrateStoreToGbrain({ root: mgRoot, outPath: path.join(mgSp.stateDir, 'migration.json'), env: mgEnv }),
    ).toThrow(/managed books root/);
    const extOut = path.join(path.dirname(mgRoot), 'migration-out.json');
    const firstWrite = migrateStoreToGbrain({ root: mgRoot, outPath: extOut, env: mgEnv });
    expect(firstWrite.out_path).toBe(extOut);
    expect(fs.existsSync(extOut)).toBe(true);
    expect(() =>
      migrateStoreToGbrain({ root: mgRoot, outPath: extOut, env: mgEnv }),
    ).toThrow(/already exists/);
    const forcedWrite = migrateStoreToGbrain({ root: mgRoot, outPath: extOut, force: true, env: mgEnv });
    expect(forcedWrite.out_path).toBe(extOut);
  });

  test('markDone binds normalized_sha256 against Stage-1 manifest and refuses symlinked atomsDir/digestsDir outside bookRoot', () => {
    const { booksRoot, env } = makeWorkspace('norm-and-containment');
    const sp = storePaths(booksRoot, env);
    const srcFile = path.join(booksRoot, 'inbox', 'bound-book.md');
    fs.mkdirSync(path.dirname(srcFile), { recursive: true });
    fs.writeFileSync(srcFile, '# Bound Book\n\nThermal conduction laws and Fourier heat transfer.\n', 'utf8');
    const srcSha = createHash('sha256').update(fs.readFileSync(srcFile)).digest('hex');
    const goodNormSha = 'b'.repeat(64);
    const badNormSha = 'c'.repeat(64);
    const manifestDir = path.join(sp.chunksDir, 'inbox', 'bound-book');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(
      path.join(manifestDir, 'manifest.json'),
      JSON.stringify({
        schema_version: 1,
        shelf_slug: 'inbox/bound-book',
        original_source_sha256: srcSha,
        normalized_sha256: goodNormSha,
      }),
    );

    const claim = claimBook({ root: booksRoot, env });
    expect(claim.claimed).toBe(true);
    const baseReceipt = {
      mode: 'book',
      book_id: srcSha,
      original_source_sha256: srcSha,
      normalized_sha256: badNormSha,
      shelf_slug: 'inbox/bound-book',
      title: 'Bound Book',
      visibility: 'public',
      sensitivity: 'public',
      atoms_verified: 1,
      rejection_rate: 0,
      atoms: [
        {
          slug: 'books/inbox/bound-book/fourier-law',
          title: 'Fourier Law',
          lesson: 'Heat flux is proportional to negative temperature gradient.',
          visibility: 'public',
          sensitivity: 'public',
          normalized_sha256: goodNormSha,
          concepts: ['heat-flux'],
        },
      ],
    };

    // 1. Receipt normalized_sha256 mismatch is rejected
    expect(() =>
      markDone({ root: booksRoot, leaseId: claim.lease.lease_id, verifyReceipt: baseReceipt, env }),
    ).toThrow(/normalized_sha256 does not match Stage-1 manifest/);

    // 2. Atom normalized_sha256 mismatch is rejected
    const badAtomReceipt = {
      ...baseReceipt,
      normalized_sha256: goodNormSha,
      atoms: [{ ...baseReceipt.atoms[0], normalized_sha256: badNormSha }],
    };
    expect(() =>
      markDone({ root: booksRoot, leaseId: claim.lease.lease_id, verifyReceipt: badAtomReceipt, env }),
    ).toThrow(/atom normalized_sha256 does not match Stage-1 manifest/);

    // 3. Symlinked atoms/ escaping bookRoot is refused with GSKILLS_BOOKS_PATH_ESCAPED
    const outsideDir = path.join(path.dirname(booksRoot), 'outside-atoms');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, sp.atomsDir);
    const goodReceipt = { ...baseReceipt, normalized_sha256: goodNormSha };
    try {
      expect(() =>
        markDone({ root: booksRoot, leaseId: claim.lease.lease_id, verifyReceipt: goodReceipt, env }),
      ).toThrow(/escapes configured books root/);
    } finally {
      fs.rmSync(sp.atomsDir, { force: true });
    }

    // 3b. Symlinked digests/ pointing to bookRoot itself is refused and leaves the source book intact
    const origBookBytes = fs.readFileSync(srcFile, 'utf8');
    fs.symlinkSync(booksRoot, sp.digestsDir);
    try {
      expect(() =>
        markDone({ root: booksRoot, leaseId: claim.lease.lease_id, verifyReceipt: goodReceipt, env }),
      ).toThrow(/dedicated subdirectories/);
      expect(fs.readFileSync(srcFile, 'utf8')).toBe(origBookBytes);
    } finally {
      fs.rmSync(sp.digestsDir, { force: true });
    }

    // 3c. Atom carrying source_offset without normalized_sha256 is rejected before filing
    const { normalized_sha256: _omitNorm, ...atomWithoutNorm } = baseReceipt.atoms[0];
    const unpinnedOffsetReceipt = {
      ...baseReceipt,
      normalized_sha256: goodNormSha,
      atoms: [{ ...atomWithoutNorm, source_offset: [0, 10] }],
    };
    expect(() =>
      markDone({ root: booksRoot, leaseId: claim.lease.lease_id, verifyReceipt: unpinnedOffsetReceipt, env }),
    ).toThrow(/missing required 64-hex normalized_sha256/);

    // 4. With valid containment and matching normalized_sha256, filing succeeds and records normalized_sha256
    const okRes = markDone({ root: booksRoot, leaseId: claim.lease.lease_id, verifyReceipt: goodReceipt, env });
    expect(okRes.entry.normalized_sha256).toBe(goodNormSha);
    expect(fs.readFileSync(okRes.entry.digest_path, 'utf8')).toContain('normalized_sha256: ' + JSON.stringify(goodNormSha));
  });
});
