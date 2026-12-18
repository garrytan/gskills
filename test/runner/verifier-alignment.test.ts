import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadPublicEvalPack, stagePublicEvalPack } from '../../runner/src/co-located.ts';
import {
  hashGraderTree,
  hashGraderTreeLegacyV1,
  regradeRunDir,
} from '../../runner/src/verifier.ts';
import {
  computeGraderTreeDigest,
  computeSuiteDigests,
  PROVENANCE_CODES,
} from '../../tools/provenance/lib.mjs';

const REPO = path.resolve(import.meta.dir, '../..');

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyDir(src: string, dst: string, skip?: (rel: string) => boolean, relBase = ''): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const rel = relBase ? relBase + '/' + ent.name : ent.name;
    if (skip?.(rel)) continue;
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(s, d, skip, rel);
    else if (ent.isFile()) {
      fs.copyFileSync(s, d);
      fs.chmodSync(d, fs.statSync(s).mode & 0o777);
    }
  }
}

describe('Decision 3B lockstep grader_tree_sha256 alignment (verifier.ts == co-located.ts == tools/provenance/lib.mjs)', () => {
  test('byte-for-byte parity across all 10 live co-located repo suites', () => {
    const slugs = fs
      .readdirSync(path.join(REPO, 'skills'))
      .sort()
      .filter((s) => fs.existsSync(path.join(REPO, 'skills', s, 'evals', 'manifest.json')));
    expect(slugs.length).toBeGreaterThanOrEqual(10);

    for (const slug of slugs) {
      const tmp = makeTmp('gskills-ver-parity-');
      try {
        const evalsDir = path.join(REPO, 'skills', slug, 'evals');
        const verDigest = hashGraderTree(evalsDir);
        const provTree = computeGraderTreeDigest(evalsDir);
        expect(provTree.ok, slug + ' computeGraderTreeDigest failed').toBe(true);
        expect(provTree.sha256).toBe(verDigest);

        const provSuite = computeSuiteDigests(REPO, slug);
        if (slug === 'skill-author') {
          // skills/skill-author/evals/lib/validate-compose.mjs dynamically imports lib/compose-check.mjs
          // without declaring inputs[] in manifest.json -> must fail closed with DYNAMIC_IMPORT.
          expect(provSuite.available).toBe(false);
          expect(provSuite.code).toBe(PROVENANCE_CODES.DYNAMIC_IMPORT);
        } else {
          expect(provSuite.available, slug + ' computeSuiteDigests failed').toBe(true);
          expect(provSuite.grader_tree_sha256).toBe(verDigest);
        }

        // Suites with a host-only stage-fixtures.mjs (e.g. Python PIL rasterization in book-to-skills)
        // are staged via a temp copy omitting stage-fixtures.mjs so CI runners without optional Python
        // packages still verify full stagePublicEvalPack <-> hashGraderTree <-> computeSuiteDigests parity.
        const hasHostStageScript = fs.existsSync(path.join(evalsDir, 'stage-fixtures.mjs'));
        let stageRoot = REPO;
        let stageEvalsDir = evalsDir;
        let stageProvSuite = provSuite;
        if (hasHostStageScript) {
          stageRoot = path.join(tmp, 'repo');
          copyDir(
            path.join(REPO, 'skills', slug),
            path.join(stageRoot, 'skills', slug),
            (rel) => rel === 'evals/stage-fixtures.mjs',
          );
          if (fs.existsSync(path.join(REPO, 'lib'))) {
            copyDir(path.join(REPO, 'lib'), path.join(stageRoot, 'lib'));
          }
          stageEvalsDir = path.join(stageRoot, 'skills', slug, 'evals');
          stageProvSuite = computeSuiteDigests(stageRoot, slug, { trackedFiles: null });
          expect(stageProvSuite.available, slug + ' staged-copy computeSuiteDigests failed').toBe(true);
        }

        const pack = loadPublicEvalPack(slug, { root: stageRoot });
        expect(pack.ok, slug + ' failed loadPublicEvalPack').toBe(true);
        if (!pack.ok) continue;
        const staged = stagePublicEvalPack(pack, path.join(tmp, 'compiled'));
        const stageVerDigest = hashGraderTree(stageEvalsDir);
        expect(staged.graderLock.precheck_sha256).toBe(stageVerDigest);

        if (slug !== 'skill-author') {
          expect(stageProvSuite.grader_tree_sha256).toBe(staged.graderLock.precheck_sha256);
          expect(stageProvSuite.tasks_sha256).toBe(staged.graderLock.raw_tasks_sha256);
          expect(stageProvSuite.sidecar_sha256).toBe(staged.graderLock.sidecar_sha256);
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  test('results/, receipts/, and runs/ writes do not invalidate grader_tree_sha256; umask 0664 vs 0644 matches while 0755 vs 0644 changes', () => {
    const tmp = makeTmp('gskills-ver-umask-');
    try {
      const evalsDir = path.join(tmp, 'evals');
      fs.mkdirSync(path.join(evalsDir, 'tasks'), { recursive: true });
      fs.mkdirSync(path.join(evalsDir, 'fixtures'), { recursive: true });
      const precheckPath = path.join(evalsDir, 'precheck.mjs');
      const helperPath = path.join(evalsDir, 'helper.mjs');
      fs.writeFileSync(precheckPath, '#!/usr/bin/env node\nexport const x = 1;\n');
      fs.writeFileSync(helperPath, 'export const y = 2;\n');
      fs.chmodSync(precheckPath, 0o755);
      fs.chmodSync(helperPath, 0o644);

      const baselineVer = hashGraderTree(evalsDir);
      const baselineProv = computeGraderTreeDigest(evalsDir);
      expect(baselineProv.ok).toBe(true);
      expect(baselineProv.sha256).toBe(baselineVer);

      // Adding files under results/, receipts/, and runs/ must NOT change grader_tree_sha256
      for (const dirName of ['results', 'receipts', 'runs']) {
        fs.mkdirSync(path.join(evalsDir, dirName), { recursive: true });
        fs.writeFileSync(path.join(evalsDir, dirName, 'pilot.json'), '{"ok":true}\n');
      }
      expect(hashGraderTree(evalsDir)).toBe(baselineVer);
      expect(computeGraderTreeDigest(evalsDir).sha256).toBe(baselineVer);
      // Contrast: legacy v1 DOES hash results/receipts/runs and raw mode bits
      expect(hashGraderTreeLegacyV1(evalsDir)).not.toBe(baselineVer);

      // Umask group-write drift (0644 -> 0664) must NOT change git-portable digest
      fs.chmodSync(helperPath, 0o664);
      expect(hashGraderTree(evalsDir)).toBe(baselineVer);
      expect(computeGraderTreeDigest(evalsDir).sha256).toBe(baselineVer);

      // Owner-exec bit drift (D1: 0755 -> 0644) MUST change digest in both verifier and provenance
      fs.chmodSync(precheckPath, 0o644);
      const afterExecDropVer = hashGraderTree(evalsDir);
      const afterExecDropProv = computeGraderTreeDigest(evalsDir);
      expect(afterExecDropProv.ok).toBe(true);
      expect(afterExecDropVer).not.toBe(baselineVer);
      expect(afterExecDropProv.sha256).toBe(afterExecDropVer);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('regradeRunDir honors historical hashGraderTreeLegacyV1 lock fallback while rejecting tampered graders', async () => {
    const tmp = makeTmp('gskills-ver-v1fallback-');
    try {
      // Build a minimal self-contained repo + run directory whose archived grader lock uses legacy v1 hash
      const repoDir = path.join(tmp, 'repo');
      const skillDir = path.join(repoDir, 'skills', 'demo-v1');
      const evalsDir = path.join(skillDir, 'evals');
      fs.mkdirSync(path.join(evalsDir, 'tasks'), { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        '---\nname: demo-v1\ndescription: Demo skill for legacy v1 regrade verification.\n---\n\n# Demo\n',
      );
      fs.mkdirSync(path.join(evalsDir, 'results'), { recursive: true });
      const precheckCode = [
        '#!/usr/bin/env node',
        'const mode = process.argv[2];',
        'if (mode === "static") { console.log(JSON.stringify({ pass: true, checks: [] })); process.exit(0); }',
        'let input = "";',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (c) => { input += c; });',
        'process.stdin.on("end", () => {',
        '  console.log(JSON.stringify({ pass: true, reward: 1, checks: [{ id: "ok", pass: true, detail: "ok" }] }));',
        '  process.exit(0);',
        '});',
      ].join('\n') + '\n';
      fs.writeFileSync(path.join(evalsDir, 'precheck.mjs'), precheckCode);
      fs.chmodSync(path.join(evalsDir, 'precheck.mjs'), 0o755);
      fs.writeFileSync(path.join(evalsDir, 'results', 'old.json'), '{"historical":true}\n');
      const taskObj = { id: 't01', prompt: 'Do demo.', check: 'false # gskills-host-precheck', answer_source: 'reply_only' };
      fs.writeFileSync(path.join(evalsDir, 'tasks', 't01.json'), JSON.stringify(taskObj) + '\n');
      fs.writeFileSync(
        path.join(evalsDir, 'manifest.json'),
        JSON.stringify({
          schema_version: 1,
          skill: 'demo-v1',
          tier: 1,
          layer: 'layer1_only',
          research_eligible: false,
          flagship: false,
          safety_probe: false,
          set: 'default',
          tasks: [{ id: 't01', file: 'tasks/t01.json', safety: false, edges: [] }],
        }) + '\n',
      );

      const runDir = path.join(tmp, 'run');
      const archivedGraderDir = path.join(runDir, 'gskills-grader');
      copyDir(evalsDir, archivedGraderDir);
      // Confirm legacy v1 hash differs from v2 git-portable hash
      const v1Sha = hashGraderTreeLegacyV1(archivedGraderDir);
      const v2Sha = hashGraderTree(archivedGraderDir);
      expect(v1Sha).not.toBe(v2Sha);

      const stagedPack = loadPublicEvalPack('demo-v1', { root: repoDir });
      expect(stagedPack.ok).toBe(true);
      if (!stagedPack.ok) return;
      const staged = stagePublicEvalPack(stagedPack, path.join(tmp, 'compiled'));
      fs.copyFileSync(staged.tasksPath, path.join(runDir, 'tasks.json'));
      fs.writeFileSync(path.join(archivedGraderDir, 'raw-tasks.json'), JSON.stringify(staged.rawTasks) + '\n');
      const graderLockObj = {
        precheck_sha256: v1Sha,
        raw_tasks_sha256: staged.graderLock.raw_tasks_sha256,
        sidecar_sha256: staged.graderLock.sidecar_sha256,
      };
      fs.writeFileSync(
        path.join(runDir, 'gskills-arms.json'),
        JSON.stringify({ call: { skill: 'demo-v1', grader_lock: graderLockObj } }, null, 2) + '\n',
      );
      fs.writeFileSync(
        path.join(runDir, 'run.json'),
        JSON.stringify({ skill: 'demo-v1', grader_lock: graderLockObj }, null, 2) + '\n',
      );

      const cellDir = path.join(runDir, 'runs', 'claude-opus-5-5', 'full', 't01', 'r1-t0');
      fs.mkdirSync(path.join(cellDir, 'host'), { recursive: true });
      fs.mkdirSync(path.join(cellDir, 'deliverables'), { recursive: true });
      const trialRec = {
        model: 'claude-opus-5-5',
        arm: 'full',
        task: 't01',
        round: 1,
        trial: 0,
        termination: { kind: 'completed' },
        check: true,
        turns: ['Completed demo answer.'],
      };
      fs.writeFileSync(path.join(cellDir, 'host', 'calls.json'), JSON.stringify({ calls: [] }));
      fs.writeFileSync(path.join(cellDir, 'trial.json'), JSON.stringify({ record: trialRec }) + '\n');
      fs.writeFileSync(
        path.join(runDir, 'cells.ndjson'),
        JSON.stringify({
          cell: { model: 'claude-opus-5-5', arm: 'full', task: 't01', round: 1, trial: 0 },
          record: trialRec,
        }) + '\n',
      );

      // Historical v1 lock verifies cleanly via fallback
      const resOk = await regradeRunDir(runDir, { repoRoot: repoDir });
      expect(resOk.precheck_sha256).toBe(v1Sha);
      expect(resOk.trials_regraded).toBe(1);

      // Tampering precheck.mjs breaks BOTH v2 and v1 locks -> must refuse!
      fs.writeFileSync(path.join(archivedGraderDir, 'precheck.mjs'), precheckCode + '// tampered\n');
      await expect(regradeRunDir(runDir, { repoRoot: repoDir })).rejects.toThrow(/grader/i);

      // Archive-less legacy runDir (no gskills-grader/ folder) falls back to repoRoot/skills/<slug>/evals/ and verifies v1 lock!
      fs.rmSync(archivedGraderDir, { recursive: true, force: true });
      const resNoArchive = await regradeRunDir(runDir, { repoRoot: repoDir });
      expect(resNoArchive.precheck_sha256).toBe(v1Sha);
      expect(resNoArchive.trials_regraded).toBe(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('hashGraderTree matches computeSuiteDigests flat POSIX order on lib/ vs lib.mjs prefix collision', () => {
    const tmp = makeTmp('gskills-ver-prefix-');
    try {
      const skillDir = path.join(tmp, 'skills', 'prefix-demo');
      const evalsDir = path.join(skillDir, 'evals');
      fs.mkdirSync(path.join(evalsDir, 'tasks'), { recursive: true });
      fs.mkdirSync(path.join(evalsDir, 'lib'), { recursive: true });
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: prefix-demo\ndescription: Prefix collision test.\n---\n\n# Demo\n');
      fs.writeFileSync(path.join(evalsDir, 'lib.mjs'), 'export const dot = 1;\n');
      fs.writeFileSync(path.join(evalsDir, 'lib', 'a.mjs'), 'export const slash = 2;\n');
      fs.writeFileSync(path.join(evalsDir, 'precheck.mjs'), 'import { dot } from "./lib.mjs"; import { slash } from "./lib/a.mjs"; console.log(dot + slash);\n');
      fs.writeFileSync(path.join(evalsDir, 'tasks', 't01.json'), JSON.stringify({ id: 't01', prompt: 'x', answer_source: 'reply_only' }) + '\n');
      fs.writeFileSync(path.join(evalsDir, 'manifest.json'), JSON.stringify({
        schema_version: 1, skill: 'prefix-demo', tier: 1, layer: 'layer1_only', research_eligible: false, flagship: false, safety_probe: false, set: 'default',
        tasks: [{ id: 't01', file: 'tasks/t01.json', safety: false, edges: [] }],
      }) + '\n');

      const tsHash = hashGraderTree(evalsDir);
      const jsSuite = computeSuiteDigests(tmp, 'prefix-demo');
      expect(jsSuite.available).toBe(true);
      expect(jsSuite.grader_tree_sha256).toBe(tsHash);
      expect(jsSuite.files.some((f) => f.path === 'skills/prefix-demo/evals/lib.mjs')).toBe(true);
      expect(jsSuite.files.some((f) => f.path === 'skills/prefix-demo/evals/lib/a.mjs')).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
