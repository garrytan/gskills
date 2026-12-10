#!/usr/bin/env node
// Host-side fixture staging script for skills/book-to-skills/evals/.
// Generates the 3 clean-room engineering manuals from host-only spec-data/corpus-specs.json
// into <out>/manuals/ without exposing spec-data/ goldens or host paths inside fixtures/.

import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCorpus } from "./build-corpus.mjs";

// Preregistered clean-room corpus SHA-256 locks (PREREGISTRATION.md).
const LOCKED_MANUAL_SHA256 = Object.freeze({
  "cryo-manifold-ops.epub": "5c4395ebda5a7c3e36ea0ccb2f5d7bcccc4e0c9e2cf241dcf4162cf0b7b74869",
  "vesper-pdn-handbook.pdf": "2b5f5b23afafaff3f296ee82f54230c4dda381757c24e38c7e30baca494a7a39",
  "granite-kv-handbook.md": "b5e53580e4449ff2507a0783d5ce5771b03b26397b0fea55a35298a80e4f47e6",
});

function isDirectRun() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(argv1) === realpathSync(selfPath);
  } catch {
    return resolve(argv1) === resolve(selfPath);
  }
}

export function stageBookCorpusFixtures(outDir) {
  if (!outDir || typeof outDir !== "string" || !outDir.trim()) {
    throw new Error("Missing required --out <dir> target.");
  }
  const absOut = resolve(outDir);
  const outStat = lstatSync(absOut, { throwIfNoEntry: false });
  if (outStat && (outStat.isSymbolicLink() || !outStat.isDirectory())) {
    throw new Error("Refusing to write staged fixtures into non-directory or symlink: " + absOut);
  }
  const manualsDir = join(absOut, "manuals");
  const manualsStat = lstatSync(manualsDir, { throwIfNoEntry: false });
  if (manualsStat && (manualsStat.isSymbolicLink() || !manualsStat.isDirectory())) {
    throw new Error("Refusing to write staged fixtures into non-directory or symlink: " + manualsDir);
  }
  mkdirSync(manualsDir, { recursive: true });

  const scratchDir = mkdtempSync(join(tmpdir(), "gskills-book-stage-"));
  try {
    const manifest = buildCorpus(scratchDir);
    const staged = [];
    const expectedCount = Object.keys(LOCKED_MANUAL_SHA256).length;
    for (const entry of manifest.manuals || []) {
      const fileName = basename(String(entry.path || ""));
      const expectedSha = LOCKED_MANUAL_SHA256[fileName];
      if (!expectedSha) {
        throw new Error("Unexpected generated corpus artifact: " + fileName);
      }
      const src = join(scratchDir, fileName);
      const srcStat = lstatSync(src, { throwIfNoEntry: false });
      if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isFile()) {
        throw new Error("Generated manual is missing or not a regular file: " + fileName);
      }
      const dst = join(manualsDir, fileName);
      const dstStat = lstatSync(dst, { throwIfNoEntry: false });
      if (dstStat && (dstStat.isSymbolicLink() || !dstStat.isFile())) {
        throw new Error("Refusing to overwrite non-regular or symlinked target: " + dst);
      }
      copyFileSync(src, dst);
      const actualSha = createHash("sha256").update(readFileSync(dst)).digest("hex");
      if (actualSha !== expectedSha) {
        throw new Error(
          "Staged manual SHA-256 mismatch for " + fileName + ": expected " + expectedSha + ", got " + actualSha,
        );
      }
      staged.push({
        slug: entry.slug,
        format: entry.format,
        file: "manuals/" + fileName,
        bytes: entry.bytes,
        sha256: actualSha,
      });
    }
    if (staged.length !== expectedCount) {
      throw new Error("Expected " + expectedCount + " staged manuals, got " + staged.length);
    }
    return { ok: true, manuals: staged };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

if (isDirectRun()) {
  const idx = process.argv.indexOf("--out");
  const outDir = idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
  if (!outDir) {
    console.error("Usage: node stage-fixtures.mjs --out <dir>");
    process.exit(2);
  }
  try {
    const result = stageBookCorpusFixtures(outDir);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } catch (err) {
    console.error(String(err?.message || err));
    process.exit(1);
  }
}
