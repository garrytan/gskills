import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSkillIndex, resolveSkills } from '../../lib/core/resolver.js';
import { listingKey } from '../../packages/core/src/resolver/catalog-files.ts';
import { buildManifest, dirSource, manifestDigest } from '../../lib/install/manifest.mjs';
import { check } from '../../tools/check/run.mjs';
import { computeClosureDigests, computeSkillContentDigest } from '../../tools/provenance/lib.mjs';

const REPO = path.resolve(import.meta.dir, '../..');

function makeRuntime(stateRoot) {
  fs.mkdirSync(stateRoot, { recursive: true });
  return {
    hostId: 'gskills',
    hostVersion: '0.0.0',
    rebuildCommandPrefix: ['gskills'],
    allowedRebuildPrefixes: ['gskills'],
    now: () => 1_760_000_000_000,
    paths: { stateRoot, configFile: path.join(stateRoot, 'config.json') },
  };
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ent.name === 'evals') continue;
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}

describe('top-level provenance/<slug>.json causes ZERO routing, resolver, contract-lines, or install-manifest delta', () => {
  test('adding provenance/<slug>.json for reliability-dfmea and engineering-blueprint-pdf leaves resolver index, queries, listingKey, contract-lines, and release manifest byte-identical', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-prov-nonrouting-'));
    try {
      const repoCopy = path.join(tmp, 'repo');
      fs.mkdirSync(path.join(repoCopy, 'skills'), { recursive: true });
      fs.mkdirSync(path.join(repoCopy, 'cases'), { recursive: true });

      const targetSlugs = ['reliability-dfmea', 'engineering-blueprint-pdf'];
      for (const slug of targetSlugs) {
        copyTree(path.join(REPO, 'skills', slug), path.join(repoCopy, 'skills', slug));
      }
      // Minimal repo metadata required by buildManifest(dirSource(...))
      fs.writeFileSync(
        path.join(repoCopy, 'sets.json'),
        JSON.stringify({
          schema: 1,
          default: 'default',
          sets: {
            default: {
              description: 'Test default set',
              skills: targetSlugs,
            },
          },
        }, null, 2) + '\n',
      );
      fs.writeFileSync(path.join(repoCopy, 'levels.json'), JSON.stringify({ schema: 1, levels: {} }, null, 2) + '\n');
      fs.writeFileSync(path.join(repoCopy, 'gskills.json'), fs.readFileSync(path.join(REPO, 'gskills.json')));
      fs.writeFileSync(path.join(repoCopy, 'guard.json'), fs.readFileSync(path.join(REPO, 'guard.json')));
      fs.writeFileSync(path.join(repoCopy, 'brain-modes.json'), JSON.stringify({ schema: 1, skills: {} }, null, 2) + '\n');
      fs.writeFileSync(path.join(repoCopy, 'install.mjs'), '// stub\n');
      fs.mkdirSync(path.join(repoCopy, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(repoCopy, 'hooks'), { recursive: true });
      fs.mkdirSync(path.join(repoCopy, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(repoCopy, 'config'), { recursive: true });

      const skillsDir = path.join(repoCopy, 'skills');

      // Snapshot BEFORE adding provenance/*.json
      const rtBefore = makeRuntime(path.join(tmp, 'state-before'));
      const buildBefore = await buildSkillIndex(
        { catalog: 'non-routing', harness: 'codex', scope: 'user', dirs: [skillsDir] },
        { runtime: rtBefore },
      );
      const queries = [
        'Run a reliability DFMEA failure modes and effects analysis with RPN scoring',
        'Review this engineering blueprint PDF drawing for GD&T tolerances and title block callouts',
        'quantum-provenance-sentinel-token-never-indexed',
      ];
      const resolveBefore = [];
      for (let i = 0; i < queries.length; i++) {
        resolveBefore.push(await resolveSkills(
          { message: queries[i], harness: 'codex', session_id: 'before-' + i },
          { runtime: rtBefore, catalogs: ['non-routing'], offline: true },
        ));
      }
      const listingBefore = targetSlugs.map((slug) => {
        const dir = path.join(skillsDir, slug);
        return listingKey(dir, fs.readdirSync(dir, { withFileTypes: true }));
      });
      const fullManifestBefore = buildManifest(dirSource(repoCopy));
      const installManifestBefore = manifestDigest(buildManifest(dirSource(repoCopy), { inventory: false }));
      const contractsBefore = check(repoCopy, { only: ['contract-lines'] }).findings;

      // Add top-level provenance/<slug>.json files carrying a unique sentinel token
      fs.mkdirSync(path.join(repoCopy, 'provenance'), { recursive: true });
      for (const slug of targetSlugs) {
        const skillDigest = computeSkillContentDigest(repoCopy, slug);
        expect(skillDigest.ok).toBe(true);
        computeClosureDigests(repoCopy, slug);
        fs.writeFileSync(
          path.join(repoCopy, 'provenance', slug + '.json'),
          JSON.stringify({
            $schema: '../docs/schemas/provenance.v1.schema.json',
            schema_version: 1,
            authored_by: 'human',
            updated_at: '2026-12-17',
            do_not_use_when: [
              'Do not trigger for quantum-provenance-sentinel-token-never-indexed unrelated requests.',
            ],
          }, null, 2) + '\n',
        );
      }

      // Snapshot AFTER adding provenance/*.json
      const rtAfter = makeRuntime(path.join(tmp, 'state-after'));
      const buildAfter = await buildSkillIndex(
        { catalog: 'non-routing', harness: 'codex', scope: 'user', dirs: [skillsDir] },
        { runtime: rtAfter },
      );
      const resolveAfter = [];
      for (let i = 0; i < queries.length; i++) {
        resolveAfter.push(await resolveSkills(
          { message: queries[i], harness: 'codex', session_id: 'after-' + i },
          { runtime: rtAfter, catalogs: ['non-routing'], offline: true },
        ));
      }
      const listingAfter = targetSlugs.map((slug) => {
        const dir = path.join(skillsDir, slug);
        return listingKey(dir, fs.readdirSync(dir, { withFileTypes: true }));
      });
      const fullManifestAfter = buildManifest(dirSource(repoCopy));
      const installManifestAfter = manifestDigest(buildManifest(dirSource(repoCopy), { inventory: false }));
      const contractsAfter = check(repoCopy, { only: ['contract-lines'] }).findings;

      // Exact zero-delta invariance assertions
      expect(buildAfter.catalog.catalog_hash).toBe(buildBefore.catalog.catalog_hash);
      expect(buildAfter.index.index_hash).toBe(buildBefore.index.index_hash);
      expect(listingAfter).toEqual(listingBefore);
      expect(installManifestAfter).toBe(installManifestBefore);
      expect(fullManifestAfter.payload_digest).toBe(fullManifestBefore.payload_digest);
      expect(fullManifestAfter.runtime_digest).toBe(fullManifestBefore.runtime_digest);
      expect(fullManifestAfter.skills).toEqual(fullManifestBefore.skills);
      expect(contractsAfter).toEqual(contractsBefore);
      for (let i = 0; i < queries.length; i++) {
        expect(resolveAfter[i].output.suggestions).toEqual(resolveBefore[i].output.suggestions);
        expect(resolveAfter[i].output.block).toBe(resolveBefore[i].output.block);
      }
      // Confirm positive routing hits worked and sentinel token inside provenance/*.json never surfaced
      expect(resolveBefore[0].output.suggestions.some((s) => s.id === 'reliability-dfmea')).toBe(true);
      expect(resolveBefore[1].output.suggestions.some((s) => s.id === 'engineering-blueprint-pdf')).toBe(true);
      expect(resolveAfter[2].output.suggestions).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
