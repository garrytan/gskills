import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadPublicEvalPack, stagePublicEvalPack } from '../../../runner/src/co-located.ts';

setDefaultTimeout(30_000);

const REPO = path.resolve(import.meta.dir, '..', '..', '..');
const PROBE_TEST = path.join(REPO, 'skills', 'book-to-skills', 'evals', 'probe-contract-test.mjs');

const LOCKED_MANUAL_SHA256 = {
  'manuals/cryo-manifold-ops.epub': '5c4395ebda5a7c3e36ea0ccb2f5d7bcccc4e0c9e2cf241dcf4162cf0b7b74869',
  'manuals/vesper-pdn-handbook.pdf': '2b5f5b23afafaff3f296ee82f54230c4dda381757c24e38c7e30baca494a7a39',
  'manuals/granite-kv-handbook.md': 'b5e53580e4449ff2507a0783d5ce5771b03b26397b0fea55a35298a80e4f47e6',
};

const REQUIRED_FONTS = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf',
];

const HAS_BOOK_CORPUS_DEPS =
  REQUIRED_FONTS.some((fp) => fs.existsSync(fp)) &&
  spawnSync('python3', ['-c', 'import PIL'], { encoding: 'utf8' }).status === 0;

describe('skills/book-to-skills/evals — probe.v1 contract test and clean-room staging', () => {
  test('probe-contract-test.mjs passes all 68 tasks, 136 precheck pairs, and immutable SHA-256 locks offline', () => {
    const res = spawnSync('node', [PROBE_TEST], {
      cwd: REPO,
      encoding: 'utf8',
    });
    expect(res.status, res.stderr || res.stdout).toBe(0);
    const summary = JSON.parse(res.stdout.trim());
    expect(summary.ok).toBe(true);
    expect(summary.schema).toBe('probe.v1');
    expect(summary.tasks_validated).toBe(68);
    expect(summary.precheck_pairs_verified).toBe(136);
    expect(summary.tasks_bundle_sha256_verified).toBe(true);
    expect(summary.corpus_specs_sha256_verified).toBe(true);
    expect(summary.edges_covered).toEqual(['EC-1', 'EC-2', 'EC-3', 'EC-4', 'EC-5', 'EC-6']);
  });

  test.skipIf(!HAS_BOOK_CORPUS_DEPS)(
    'stagePublicEvalPack materializes clean-room manuals via stage-fixtures.mjs (including through symlinked checkout paths) without leaking spec-data/',
    () => {
      const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-book-stage-test-'));
      try {
        const repoLink = path.join(tmpBase, 'repo-symlink');
        fs.symlinkSync(REPO, repoLink);
        const pack = loadPublicEvalPack('book-to-skills', { root: repoLink });
        expect(pack.ok).toBe(true);
        if (!pack.ok) return;

        const staged = stagePublicEvalPack(pack, path.join(tmpBase, 'compiled'));
        expect(staged.fixtures).toContain('README.md');
        for (const [rel, expectedSha] of Object.entries(LOCKED_MANUAL_SHA256)) {
          expect(staged.fixtures).toContain(rel);
          const abs = path.join(staged.dir, 'fixtures', rel);
          expect(fs.existsSync(abs)).toBe(true);
          const actualSha = createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
          expect(actualSha).toBe(expectedSha);
        }

        // Withheld spec-data/ goldens and host corpus-manifest.json must never appear in agent-visible fixtures/
        const forbidden = ['corpus-specs.json', 'probe-v1-golden.json', 'probe-v1-invalid.json', 'corpus-manifest.json'];
        for (const f of staged.fixtures) {
          expect(f.includes('spec-data')).toBe(false);
          expect(forbidden).not.toContain(path.basename(f));
        }
        expect(fs.existsSync(path.join(staged.dir, 'spec-data'))).toBe(false);
        expect(staged.tasks.length).toBe(68);
        expect(staged.tasks[0]?.setup).toContain('SKILL_EVAL_FIXTURES/fixtures');
      } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
      }
    },
  );
});
