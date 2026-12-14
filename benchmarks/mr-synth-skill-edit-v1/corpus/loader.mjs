import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractExcerptLf, normalizeLf, sha256Hex } from './hash-utils.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const CORPUS_ROOT = HERE;
export const BENCHMARK_ROOT = resolve(HERE, '..');

function readJson(absPath) {
  return JSON.parse(readFileSync(absPath, 'utf8'));
}

export function loadCorpusIndex(corpusRoot = CORPUS_ROOT) {
  return readJson(join(corpusRoot, 'manifests', 'corpus-index.json'));
}

export function loadReferenceManifest(corpusRoot = CORPUS_ROOT) {
  return readJson(join(corpusRoot, 'manifests', 'reference-manifest.json'));
}

export function loadAllShards(corpusRoot = CORPUS_ROOT) {
  return readJson(join(corpusRoot, 'manifests', 'shards.json'));
}

export function loadSliceManifest(sliceSize, corpusRoot = CORPUS_ROOT) {
  const allowed = new Set([1, 5, 20, 100]);
  if (!allowed.has(sliceSize)) {
    throw new RangeError(`Unsupported slice size ${sliceSize}; expected one of 1, 5, 20, 100`);
  }
  return readJson(join(corpusRoot, 'manifests', `slice-${sliceSize}.json`));
}

export function loadSliceShards(sliceSize, corpusRoot = CORPUS_ROOT) {
  const slice = loadSliceManifest(sliceSize, corpusRoot);
  const all = loadAllShards(corpusRoot);
  const byId = new Map(all.shards.map((s) => [s.shard_id, s]));
  return slice.shard_ids.map((id) => {
    const shard = byId.get(id);
    if (!shard) throw new Error(`Missing shard ${id} referenced by slice-${sliceSize}`);
    return shard;
  });
}

export function loadShardSkillMarkdown(shard, corpusRoot = CORPUS_ROOT) {
  const abs = join(corpusRoot, shard.skill_rel_path);
  return normalizeLf(readFileSync(abs, 'utf8'));
}

export function loadDistractorSkillMarkdown(shard, corpusRoot = CORPUS_ROOT) {
  const abs = join(corpusRoot, shard.distractor_rel_path);
  return normalizeLf(readFileSync(abs, 'utf8'));
}

export function loadReferenceSkillMarkdown(refEntry, corpusRoot = CORPUS_ROOT) {
  const abs = join(corpusRoot, refEntry.corpus_rel_path);
  const raw = readFileSync(abs, 'utf8');
  const norm = normalizeLf(raw);
  return {
    text: norm,
    byte_length: Buffer.byteLength(norm, 'utf8'),
    sha256: sha256Hex(norm),
  };
}

export function readReferenceExcerpt(refEntry, lineStart, lineEnd, corpusRoot = CORPUS_ROOT) {
  const doc = loadReferenceSkillMarkdown(refEntry, corpusRoot);
  const { byte_length: excerpt_byte_length, ...excerpt } = extractExcerptLf(doc.text, lineStart, lineEnd);
  return {
    qualified_id: refEntry.qualified_id,
    revision: refEntry.revision,
    byte_length: doc.byte_length,
    sha256: doc.sha256,
    excerpt_byte_length,
    ...excerpt,
  };
}

export function loadRealShapedSlice(corpusRoot = CORPUS_ROOT) {
  return readJson(join(corpusRoot, 'real-shaped', 'real-shaped-slice.json'));
}
