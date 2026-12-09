#!/usr/bin/env node
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ingestBook } from "../../../lib/books/ingest.mjs";
import {
  claimBook,
  main as queueMain,
  markDone,
  queryBooks,
  traceAtom,
} from "../../../lib/books/queue.mjs";
import { verifyBookAtoms } from "../../../lib/books/verify.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SAMPLE_HANDBOOK = resolve(HERE, "..", "references", "sample-handbook.md");

export async function runDemo({ json = false } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "gskills-books-demo-"));
  try {
    const bookRoot = join(scratch, "books");
    const stateRoot = join(scratch, "state");
    mkdirSync(join(bookRoot, "sources", "demo"), { recursive: true });
    mkdirSync(stateRoot, { recursive: true });
    const sampleDest = join(bookRoot, "sources", "demo", "synthetic-handbook.md");
    writeFileSync(sampleDest, readFileSync(SAMPLE_HANDBOOK, "utf8"), "utf8");

    const env = { ...process.env, GSKILLS_STATE_ROOT: stateRoot, GSKILLS_BOOKS_DIR: bookRoot };
    const claim = claimBook({ root: bookRoot, env, ownerRunId: "demo-walkthrough" });
    const ingest = await ingestBook({
      file: claim.book.path,
      root: bookRoot,
      shelf: claim.book.shelf,
      slug: claim.book.slug,
      env,
    });

    const chunkText = readFileSync(ingest.manifest.chunks[0].path, "utf8");
    const quote1 = "Never report a durable state transition as complete until the replacement payload has been written to a sibling temporary file, flushed to storage, and atomically renamed over the target path.";
    const quote2 = "Short-lived command-line workers must never rely solely on operating-system process IDs to detect stale locks.";
    const quote3 = "Every external parser or rasterizer invoked on untrusted input must execute with shell disabled, bounded stdout and stderr buffers, a hard per-item wall-clock deadline, and a live scratch-directory disk quota check.";

    const verified = verifyBookAtoms({
      manifest: ingest.manifest,
      chunksById: { [ingest.manifest.chunks[0].chunk_id]: chunkText },
      visibility: "public",
      sensitivity: "public",
      candidates: [
        {
          chunk_id: ingest.manifest.chunks[0].chunk_id,
          title: "Atomic Rename Before Acknowledging Durable State",
          atom_type: "framework",
          technical_kind: "principle",
          lesson: "Write to a sibling temporary file, fsync, and atomically rename before acknowledging durable writes.",
          concepts: ["atomic-durability", "fsync-rename"],
          book_quote: quote1,
          chapter: "Chapter 1: Atomic Durability Before Acknowledgment",
        },
        {
          chunk_id: ingest.manifest.chunks[0].chunk_id,
          title: "Use Fenced UUID Leases Instead of Bare PID Locks",
          atom_type: "strategy",
          technical_kind: "heuristic",
          lesson: "Fence every pipeline commit and release with a renewable UUID lease token rather than bare PID checks.",
          concepts: ["fenced-lease", "queue-locking"],
          book_quote: quote2,
          chapter: "Chapter 2: Fenced Leases Over Bare PID Files",
        },
        {
          chunk_id: ingest.manifest.chunks[0].chunk_id,
          title: "Enforce Live Scratch Disk Quota on Subprocess Parsers",
          atom_type: "insight",
          technical_kind: "failure_mode",
          lesson: "Poll scratch directory size while external parsers run so malformed inputs cannot exhaust disk space.",
          concepts: ["subprocess-quota", "disk-safety"],
          book_quote: quote3,
          chapter: "Chapter 3: Bounded Subprocess Quotas",
        },
      ],
    });

    const done = markDone({
      root: bookRoot,
      leaseId: claim.lease.lease_id,
      env,
      verifyReceipt: {
        mode: "book",
        shelf_slug: claim.lease.slug,
        title: "Synthetic Telemetry & Durability Mini-Handbook",
        original_source_sha256: ingest.manifest.original_source_sha256,
        normalizer_version: ingest.manifest.normalizer_version,
        atoms_verified: verified.atoms_verified,
        rejection_rate: verified.rejection_rate,
        visibility: "public",
        concepts: ["atomic-durability", "fenced-lease", "subprocess-quota"],
      },
    });

    const query = queryBooks({ root: bookRoot, query: "fenced-lease", env });
    const firstAtom = (verified.atoms ?? verified.verified)[0];
    const trace = traceAtom({
      root: bookRoot,
      env,
      atom: {
        shelf_slug: ingest.manifest.shelf_slug,
        original_source_ref: claim.book.path,
        original_source_sha256: ingest.manifest.original_source_sha256,
        normalized_sha256: ingest.manifest.normalized_sha256,
        book_quote: firstAtom.book_quote,
        source_offset: firstAtom.source_offset,
      },
    });

    const summary = {
      demo: true,
      cost_usd: 0,
      stages_completed: ["stage0", "stage1", "stage2-fixture", "stage3"],
      stage4_status: "gated_opt_in",
      shelf_slug: claim.lease.slug,
      chunk_count: ingest.manifest.chunks.length,
      atoms_verified: verified.atoms_verified,
      library_entries: done.book_count,
      query_matches: query.matches.length,
      trace_verified: trace.verified && trace.normalized_verified,
    };

    if (json) process.stdout.write(JSON.stringify(summary) + "\n");
    else process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    return summary;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes("--demo")) {
    await runDemo({ json: argv.includes("--json") });
    return 0;
  }
  return queueMain(argv);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
