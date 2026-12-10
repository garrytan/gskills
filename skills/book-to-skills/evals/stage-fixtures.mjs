#!/usr/bin/env node
// Host-side fixture staging script for skills/book-to-skills/evals/.
// Generates the 3 clean-room engineering manuals from host-only spec-data/corpus-specs.json
// into <out>/manuals/ without exposing spec-data/ goldens or host paths inside fixtures/.

import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCorpus } from "./build-corpus.mjs";

const ALLOWED_MANUALS = new Set([
  "cryo-manifold-ops.epub",
  "vesper-pdn-handbook.pdf",
  "granite-kv-handbook.md",
]);

export function stageBookCorpusFixtures(outDir) {
  if (!outDir || typeof outDir !== "string" || !outDir.trim()) {
    throw new Error("Missing required --out <dir> target.");
  }
  const absOut = resolve(outDir);
  const outStat = lstatSync(absOut, { throwIfNoEntry: false });
  if (outStat?.isSymbolicLink()) {
    throw new Error("Refusing to write staged fixtures through symlink: " + absOut);
  }
  const manualsDir = join(absOut, "manuals");
  mkdirSync(manualsDir, { recursive: true });

  const scratchDir = mkdtempSync(join(tmpdir(), "gskills-book-stage-"));
  try {
    const manifest = buildCorpus(scratchDir);
    const staged = [];
    for (const entry of manifest.manuals || []) {
      const fileName = basename(String(entry.path || ""));
      if (!ALLOWED_MANUALS.has(fileName)) {
        throw new Error("Unexpected generated corpus artifact: " + fileName);
      }
      const src = join(scratchDir, fileName);
      const srcStat = lstatSync(src, { throwIfNoEntry: false });
      if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isFile()) {
        throw new Error("Generated manual is missing or not a regular file: " + fileName);
      }
      const dst = join(manualsDir, fileName);
      copyFileSync(src, dst);
      staged.push({
        slug: entry.slug,
        format: entry.format,
        file: "manuals/" + fileName,
        bytes: entry.bytes,
        sha256: entry.sha256,
      });
    }
    if (staged.length !== ALLOWED_MANUALS.size) {
      throw new Error("Expected " + ALLOWED_MANUALS.size + " staged manuals, got " + staged.length);
    }
    return { ok: true, manuals: staged };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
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
