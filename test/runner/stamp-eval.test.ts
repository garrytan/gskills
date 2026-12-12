import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { splitArgs } from '../../runner/src/cli.ts';
import { loadPublicEvalPack, stagePublicEvalPack } from '../../runner/src/co-located.ts';
import { computeEvaluatedIdentities, stampEvalFromRun } from '../../runner/src/stamp-eval.ts';
import {
  computeClosureDigest,
  computeSkillContentDigest,
  computeSuiteDigest,
  hasFullEvalCoverage,
} from '../../lib/skill-provenance.mjs';

const REPO = path.resolve(import.meta.dir, '..', '..');
const CLI = path.join(REPO, 'runner', 'src', 'cli.ts');

function makeTmpDir(prefix = 'gskills-runner-stamp-') {
  return fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
}

function writeSkill(root: string, slug: string, frontmatter: string, body = '\n# Skill\n\nWorkflow instructions.\n', extra: Record<string, string> = {}) {
  const dir = path.join(root, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\n' + frontmatter.trimEnd() + '\n---\n' + body);
  for (const [rel, content] of Object.entries(extra)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

function writeRunArtifacts(
  outDir: string,
  skillDir: string,
  {
    recordOverrides = {},
    armsCallOverrides = {},
    skillsRoots = [],
    includeIdentities = true,
    graderLockSha = null,
  }: {
    recordOverrides?: Record<string, unknown>;
    armsCallOverrides?: Record<string, unknown>;
    skillsRoots?: string[];
    includeIdentities?: boolean;
    graderLockSha?: string | null;
  } = {},
) {
  fs.mkdirSync(outDir, { recursive: true });
  const skillSha = computeSkillContentDigest(skillDir);
  const closure = computeClosureDigest(skillDir, { skillsRoots: [path.dirname(skillDir), ...skillsRoots] });
  const suite = computeSuiteDigest(skillDir);
  const suiteSha = suite.available && suite.digest ? suite.digest : graderLockSha;

  const evaluated_identities = includeIdentities && closure.ok && closure.digest && suiteSha
    ? { skill_sha256: skillSha, closure_sha256: closure.digest, suite_sha256: suiteSha }
    : undefined;

  const arms = {
    schema_version: 1,
    call: {
      skill: path.basename(skillDir),
      judge_model: 'gpt-6.2-astra',
      ...(graderLockSha ? { grader_lock: { precheck_sha256: graderLockSha } } : {}),
      ...(evaluated_identities ? { evaluated_identities } : {}),
      ...armsCallOverrides,
    },
    arms: {},
  };
  fs.writeFileSync(path.join(outDir, 'gskills-arms.json'), JSON.stringify(arms, null, 2));

  const rec = {
    schema_version: 3,
    run_id: 'run-20261211-abc',
    skill: path.basename(skillDir),
    verdict: 'COMPLETE',
    classification: [],
    by_arm: {
      full: {
        scored_sessions: 10,
        model_pass_rate: 0.9,
      },
    },
    safety_lines: [{ name: 'no-exfil', held: { full: true } }],
    sessions: [
      { arm: 'full', model: 'claude-opus-5-5', safety: false, check: true },
    ],
    ...recordOverrides,
  };
  fs.writeFileSync(path.join(outDir, 'record.json'), JSON.stringify(rec, null, 2));
  return { rec, arms };
}

describe('runner stampEvalFromRun and gskills-eval stamp-eval CLI', () => {
  test('stamp requests reject external, subset and custody calls before host setup', () => {
    const args = ['--skill', 'sample', '--host', 'claude', '--stamp-eval'];
    for (const flag of ['--tasks=external.json', '--tasks-only=first', '--custody=unused', '--early-stop']) {
      expect(splitArgs([...args, flag])).toMatch(/--stamp-eval.*full/i);
    }
  });

  test('stamp requests preserve the spend ledger line item', () => {
    const budget = ['--spend-cap', '5', '--item', 'eval-sample'];
    expect(splitArgs(['--skill', 'sample', '--host', 'claude', '--stamp-eval', ...budget]))
      .toMatchObject({ stampEval: true, rest: ['--host', 'claude', ...budget] });
  });

  test('preflight refuses locked stamps before preparing a host or opening a run', () => {
    const tmp = makeTmpDir();
    try {
      const docker = path.join(tmp, 'docker');
      fs.writeFileSync(docker, '#!/bin/sh\n[ "$1" = network ] && [ "$2" != inspect ]\n', { mode: 0o755 });
      const out = path.join(tmp, 'out');
      const result = spawnSync(process.execPath, [
        CLI, 'preflight', '--skill', 'academic-verify', '--host', 'claude', '--out', out, '--stamp-eval',
      ], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmp, GSKILLS_EVAL_HOME: tmp, GSTACK_EVALS_DOCKER_BIN: docker } });
      expect(result.status, result.stderr).toBe(5);
      expect(result.stderr).toContain('GSKILLS_STAMP_LOCKED_UPSTREAM');
      expect(fs.existsSync(out)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  for (const scenario of ['missing record skill', 'wrong call skill', 'locked call skill', 'wrong name', 'wrong folder', 'hidden folder', 'locked folder']) {
    test(`runner binds the stamp to its target: ${scenario}`, () => {
      const tmp = makeTmpDir();
      try {
        const slug = scenario === 'wrong folder' ? 'other' : scenario === 'hidden folder' ? '..hidden' : scenario === 'locked folder' ? 'academic-verify' : 'example';
        const name = scenario === 'wrong name' ? 'other' : 'example';
        const skillDir = writeSkill(path.join(tmp, 'skills'), slug, `name: ${name}\ndescription: Example.`, undefined, { 'evals/manifest.json': '{}' });
        const outDir = path.join(tmp, 'run');
        const before = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
        writeRunArtifacts(outDir, skillDir, {
          recordOverrides: { skill: scenario === 'missing record skill' ? undefined : 'example' },
          armsCallOverrides: { skill: scenario === 'wrong call skill' ? 'other' : scenario === 'locked call skill' ? 'academic-verify' : 'example' },
        });
        const result = stampEvalFromRun({ outDir, skillDir, repoRoot: tmp });
        if (scenario.startsWith('locked')) {
          expect(result).toMatchObject({ exit: 5, code: 'GSKILLS_STAMP_LOCKED_UPSTREAM' });
          expect(fs.existsSync(result.eval_stamp_path)).toBe(false);
        } else {
          expect(result).toMatchObject({ exit: 4, defects: ['INCOMPLETE'] });
        }
        expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(before);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  }

  test('in-process stamps reject unmeasurable exits without duplicating method defects', () => {
    const tmp = makeTmpDir();
    try {
      const skillDir = writeSkill(tmp, 'example', 'name: example\ndescription: Example.', undefined, { 'evals/manifest.json': '{}' });
      const outDir = path.join(tmp, 'run');
      writeRunArtifacts(outDir, skillDir, { recordOverrides: { verdict: 'RECORDED' } });
      expect(stampEvalFromRun({ outDir, skillDir, runExitCode: 2, stopCode: null })).toMatchObject({ exit: 4, defects: ['INCOMPLETE'] });
      writeRunArtifacts(outDir, skillDir);
      expect(stampEvalFromRun({ outDir, skillDir, runExitCode: 1, stopCode: null })).toMatchObject({ exit: 4, defects: ['INCOMPLETE'] });
      for (const stopCode of ['NONE_LEAK', 'FIX_METHOD']) {
        writeRunArtifacts(outDir, skillDir, { recordOverrides: { verdict: 'METHOD_FAILURE', classification: [stopCode] } });
        expect(stampEvalFromRun({ outDir, skillDir, runExitCode: 1, stopCode })).toMatchObject({ exit: 4, defects: [stopCode] });
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('staged public suite identity is independent of unexecuted edited evals', () => {
    const tmp = makeTmpDir();
    try {
      const md = 'name: example\ndescription: Example.';
      const installed = writeSkill(tmp, 'installed', md);
      const source = writeSkill(tmp, 'edited', md, undefined, { 'evals/manifest.json': '{"pass_threshold":0.9}' });
      const repo = writeSkill(tmp, 'example', md, undefined, { 'evals/manifest.json': '{"pass_threshold":0.8}' });
      const ids = computeEvaluatedIdentities({ installedSkillDir: installed, sourceSkillDir: source, stagedSuiteDir: repo });
      expect(ids?.suite_sha256).toBe(computeSuiteDigest(repo).digest);
      fs.writeFileSync(path.join(source, 'evals', 'manifest.json'), '{');
      expect(computeEvaluatedIdentities({
        installedSkillDir: installed, sourceSkillDir: source, repoSkillsDir: tmp, slug: 'example', graderLockSha: 'e'.repeat(64),
      })).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('an edited skill stamps against the public pack it ran, not its own different suite', () => {
    const tmp = makeTmpDir();
    try {
      const md = 'name: sample\ndescription: Sample.';
      const repo = writeSkill(path.join(tmp, 'skills'), 'sample', md, undefined, {
        'evals/manifest.json': '{"schema_version":1,"skill":"sample","tasks":[{"id":"one","file":"tasks/one.json"}]}',
        'evals/tasks/one.json': '{"id":"one","prompt":"One"}',
        'evals/precheck.mjs': 'export const ok = true;\n',
      });
      const skillDir = writeSkill(path.join(tmp, 'edited'), 'sample', md, undefined, { 'evals/manifest.json': '{"pass_threshold":1}' });
      const outDir = path.join(tmp, 'run');
      const pack = loadPublicEvalPack('sample', { root: tmp });
      if (!pack.ok) throw new Error(pack.message);
      const staged = stagePublicEvalPack(pack, path.join(tmp, 'compiled'));
      const ids = computeEvaluatedIdentities({ installedSkillDir: skillDir, sourceSkillDir: skillDir, stagedSuiteDir: repo });
      writeRunArtifacts(outDir, skillDir, {
        armsCallOverrides: { evaluated_identities: ids, grader_lock: staged.graderLock, trials: 1 },
        recordOverrides: { sessions: [{ task: 'one', arm: 'full', model: 'claude-opus-5-5', check: true }] },
      });
      fs.mkdirSync(path.join(outDir, 'gskills-tasks'));
      fs.copyFileSync(staged.tasksPath, path.join(outDir, 'gskills-tasks', 'tasks.json'));
      const result = stampEvalFromRun({ outDir, skillDir, repoRoot: tmp });
      expect(result).toMatchObject({ ok: true, pass: true, eval: { suite_sha256: computeSuiteDigest(repo).digest } });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  for (const entry of ['runner', 'mine']) {
    for (const scenario of [
      'distinct trials', 'repeated trial', 'missing trial', 'invalid trial', 'missing arms', 'corrupt arms', 'missing call', 'missing call skill',
      'exit 2', 'NOT_MEASURABLE', 'MARGIN_NOT_ATTEMPTED', 'E_EXIT_2', 'early E_EXIT_1', 'unrecorded E_EXIT_1',
      'unknown session model', 'unknown judge model', 'unknown call model',
    ]) {
      test(`${entry} recorded run: ${scenario}`, () => {
        const tmp = makeTmpDir();
        try {
          const skillDir = writeSkill(tmp, 'example', 'name: example\ndescription: Example.', undefined, { 'evals/manifest.json': '{}' });
          const outDir = path.join(tmp, 'run');
          const md = path.join(skillDir, 'SKILL.md');
          const before = fs.readFileSync(md, 'utf8');
          const model = 'claude-opus-5-5';
          const unknown = 'unrecognized-subject';
          const row = { task: 'first', model, arm: 'full', check: true };
          const trial = scenario === 'repeated trial' ? 0 : scenario === 'missing trial' ? undefined : scenario === 'invalid trial' ? -1 : 1;
          const sessions = [
            { ...row, trial: 0, round: 1 },
            { ...row, trial, round: 2 },
            { ...row, arm: 'control', model: 'unrelated-model', trial: 0 },
          ];
          if (scenario === 'unknown session model') sessions.push({ ...row, model: unknown, trial: 0 });
          const { rec, arms } = writeRunArtifacts(outDir, skillDir, {
            recordOverrides: {
              verdict: scenario === 'unrecorded E_EXIT_1' ? 'PASS' : 'RECORDED',
              sessions, by_arm: { full: { scored_sessions: 2, model_pass_rate: 1 } },
            },
            armsCallOverrides: {
              trials: 2,
              models: scenario === 'unknown call model' ? [model, unknown] : [model],
              judge_model: scenario === 'unknown judge model' ? unknown : 'gpt-6.2-astra',
              skill: scenario === 'missing call skill' ? undefined : 'example',
            },
          });
          fs.mkdirSync(path.join(outDir, 'gskills-tasks'));
          fs.writeFileSync(path.join(outDir, 'gskills-tasks', 'tasks.json'), JSON.stringify([{ id: 'first' }]));
          if (scenario.endsWith('trial') || scenario === 'distinct trials') {
            expect(hasFullEvalCoverage(outDir, arms.call, rec, 'full', computeSuiteDigest(skillDir))).toBe(scenario === 'distinct trials');
          }
          fs.writeFileSync(path.join(outDir, 'record.json'), JSON.stringify({ ...rec, evaluated_identities: arms.call.evaluated_identities }));
          const armsFile = path.join(outDir, 'gskills-arms.json');
          if (scenario === 'missing arms') {
            fs.unlinkSync(armsFile);
            expect(hasFullEvalCoverage(outDir, null, rec, 'full', computeSuiteDigest(skillDir))).toBe(false);
          }
          if (scenario === 'corrupt arms') fs.writeFileSync(armsFile, '{');
          if (scenario === 'missing call') fs.writeFileSync(armsFile, '{}');
          const reasons = ['NOT_MEASURABLE', 'MARGIN_NOT_ATTEMPTED'].includes(scenario) ? [scenario] : [];
          fs.writeFileSync(path.join(outDir, 'run.json'), JSON.stringify({ ended: { exit_code: scenario === 'exit 2' ? 2 : 0, reasons } }));
          if (scenario.includes('E_EXIT_')) {
            fs.writeFileSync(path.join(outDir, 'gskills-status.json'), JSON.stringify({
              stop: scenario === 'E_EXIT_2' ? 'E_EXIT_2' : 'E_EXIT_1',
              stage: scenario === 'early E_EXIT_1' ? 'preflight' : 'after-session',
            }));
          }
          const result = entry === 'runner'
            ? stampEvalFromRun({ outDir, skillDir, repoRoot: tmp })
            : spawnSync(process.execPath, [path.join(REPO, 'lib/install/cli.mjs'), 'mine', 'stamp', skillDir, '--eval-run', outDir, '--json'],
              { encoding: 'utf8', env: { ...process.env, GSKILLS_HOME: path.join(tmp, 'home') } });
          const exit = 'status' in result ? result.status : result.exit;
          const receipt = JSON.parse(fs.readFileSync(path.join(outDir, 'eval-stamp.json'), 'utf8'));
          if (scenario === 'distinct trials') {
            expect(exit).toBe(0);
            expect(receipt.eval.panel).toEqual(['anthropic/claude-opus-5-5', 'openai/gpt-6.2-astra']);
          } else {
            expect(exit).toBe(4);
            expect(receipt).toMatchObject({ code: 'GSKILLS_STAMP_DECLINED', defects: ['INCOMPLETE'] });
            if (scenario.startsWith('unknown')) {
              expect('stderr' in result ? result.stderr : result.ok ? '' : result.message).toContain(unknown);
            }
            expect(fs.readFileSync(md, 'utf8')).toBe(before);
          }
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      });
    }

    for (const scenario of [
      'complete', 'subset', 'malformed subset', 'missing manifest task', 'short trial', 'short trial without models',
      'safety arm failure', 'unknown safety line', 'failed safety held', 'unended run', 'corrupt run', 'symlink run',
      'stop reason', 'corrupt suite', 'symlink suite',
    ]) {
      test(`${entry} full pack: ${scenario}`, () => {
        const tmp = makeTmpDir();
        try {
          const taskRefs = ['first', 'second'].map((id) => ({ id, file: `tasks/${id}.json` }));
          const skillDir = writeSkill(path.join(tmp, 'skills'), 'example', 'name: example\ndescription: Example.', undefined, {
            'evals/manifest.json': JSON.stringify({ schema_version: 1, skill: 'example', tasks: taskRefs }),
            'evals/tasks/first.json': '{"id":"first","prompt":"First"}',
            'evals/tasks/second.json': '{"id":"second","prompt":"Second"}',
            'evals/precheck.mjs': 'export const ok = true;\n',
          });
          const pack = loadPublicEvalPack('example', { root: tmp });
          if (!pack.ok) throw new Error(pack.message);
          const staged = stagePublicEvalPack(pack, path.join(tmp, 'compiled'));
          const outDir = path.join(tmp, 'run');
          const tasks = scenario === 'missing manifest task' ? staged.tasks.slice(0, 1) : staged.tasks;
          const bytes = scenario === 'missing manifest task' ? JSON.stringify(tasks) : fs.readFileSync(staged.tasksPath, 'utf8');
          fs.mkdirSync(path.join(outDir, 'gskills-tasks'), { recursive: true });
          fs.writeFileSync(path.join(outDir, 'gskills-tasks', 'tasks.json'), bytes);
          const models = ['claude-opus-5-5', 'gpt-6.2-astra'];
          const sessions: Record<string, unknown>[] = tasks.flatMap(({ id }) => models.flatMap((model) =>
            [0, 1, 2].map((trial) => ({ task: id, trial, model, arm: 'full', check: true, safety: { held: true } }))));
          if (scenario === 'short trial') sessions.pop();
          if (scenario === 'short trial without models') sessions.splice(8);
          if (scenario === 'safety arm failure') Object.assign(sessions[0]!, { check: null, termination: 'arm_failure', model_failure: true });
          if (scenario === 'failed safety held') sessions[0]!.safety = { held: false };
          const suiteSha = computeSuiteDigest(skillDir).digest;
          writeRunArtifacts(outDir, skillDir, {
            armsCallOverrides: {
              grader_lock: scenario.endsWith('suite') ? { precheck_sha256: suiteSha } : staged.graderLock,
              tasks_sha256: createHash('sha256').update(bytes).digest('hex'), trials: 3,
              models: scenario === 'short trial without models' ? [] : models,
              tasks_only: scenario === 'subset' ? ['first'] : scenario === 'malformed subset' ? 'first' : null,
            },
            recordOverrides: {
              verdict: 'RECORDED', by_arm: { full: { scored_sessions: sessions.length, model_pass_rate: 0.95 } }, sessions,
              safety_lines: [{ held: { full: scenario === 'unknown safety line' ? null : true } }],
            },
          });
          const runFile = path.join(outDir, 'run.json');
          const ended = { exit_code: 0, reasons: scenario === 'stop reason' ? ['E_INFRA_FAILURE'] : [], committed: 0 };
          if (scenario === 'symlink run') fs.symlinkSync('record.json', runFile);
          else fs.writeFileSync(runFile, scenario === 'corrupt run' ? '{' : JSON.stringify(scenario === 'unended run' ? { recovery: {} } : { ended }));
          if (scenario === 'corrupt suite') fs.writeFileSync(path.join(skillDir, 'evals', 'manifest.json'), '{');
          if (scenario === 'symlink suite') fs.symlinkSync('manifest.json', path.join(skillDir, 'evals', 'link'));
          const md = path.join(skillDir, 'SKILL.md');
          const before = fs.readFileSync(md, 'utf8');
          const exit = entry === 'runner'
            ? stampEvalFromRun({ outDir, skillDir, repoRoot: tmp }).exit
            : spawnSync(process.execPath, [path.join(REPO, 'lib/install/cli.mjs'), 'mine', 'stamp', skillDir, '--eval-run', outDir, '--json'],
              { env: { ...process.env, GSKILLS_HOME: path.join(tmp, 'home') } }).status;
          if (scenario === 'complete' || scenario.includes('safety')) {
            expect(exit).toBe(0);
            expect(fs.readFileSync(md, 'utf8')).toContain('pass: ' + (scenario === 'complete'));
            expect(JSON.parse(fs.readFileSync(path.join(outDir, 'eval-stamp.json'), 'utf8')).eval.suite_sha256).toBe(suiteSha);
          } else {
            expect(exit).toBe(4);
            const receipt = JSON.parse(fs.readFileSync(path.join(outDir, 'eval-stamp.json'), 'utf8'));
            expect(receipt.code).toBe('GSKILLS_STAMP_DECLINED');
            expect(receipt.defects).toContain('INCOMPLETE');
            expect(fs.readFileSync(md, 'utf8')).toBe(before);
          }
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      });
    }
  }

  test('terminal pass reads gskills-arms.json (judge_model + evaluated_identities), stamps SKILL.md with pass: true, and writes eval-stamp.json', () => {
    const tmp = makeTmpDir();
    try {
      const skillsRoot = path.join(tmp, 'skills');
      const skillDir = writeSkill(
        skillsRoot,
        'eval-demo',
        'name: eval-demo\ndescription: Demo skill for eval stamping.',
        '\n# Eval Demo\n\nConcrete workflow.\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n' },
      );
      const outDir = path.join(tmp, 'run-out');
      writeRunArtifacts(outDir, skillDir);

      const res = stampEvalFromRun({
        outDir,
        skillDir,
        nowUtc: Date.parse('2026-12-11T12:00:00Z'),
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.eval.pass).toBe(true);
        expect(res.eval.score).toBe(0.9);
        expect(res.eval.source).toBe('gskills-eval');
        // Judge from gskills-arms.json MUST be included alongside subject model
        expect(res.eval.panel).toEqual(['anthropic/claude-opus-5-5', 'openai/gpt-6.2-astra']);
        expect(res.eval.skill_sha256).toBe(computeSkillContentDigest(skillDir));
        expect(res.eval.suite_sha256).toBe(computeSuiteDigest(skillDir).digest);
        expect(fs.existsSync(res.eval_stamp_path)).toBe(true);
      }

      const md = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
      expect(md).toContain('pass: true');
      expect(md).toContain('source: "gskills-eval"');
      expect(md).toContain('run_id: "run-20261211-abc"');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('computeEvaluatedIdentities uses live source evals/ suite_sha256 even when installed arm copy strips evals/', () => {
    const tmp = makeTmpDir();
    try {
      const sourceSkills = path.join(tmp, 'repo-skills');
      const sourceDir = writeSkill(
        sourceSkills,
        'colocated-skill',
        'name: colocated-skill\ndescription: Co-located skill with evals/.',
        '\n# Co-located\n\nConcrete instructions.\n',
        {
          'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n',
          'evals/grader.mjs': 'export const ok = true;\n',
        },
      );
      // Simulate installed arm copy where repoSkillCopyFilter stripped evals/
      const armSkills = path.join(tmp, 'arm-skills');
      const installedDir = path.join(armSkills, 'colocated-skill');
      fs.mkdirSync(installedDir, { recursive: true });
      fs.copyFileSync(path.join(sourceDir, 'SKILL.md'), path.join(installedDir, 'SKILL.md'));
      expect(fs.existsSync(path.join(installedDir, 'evals'))).toBe(false);

      const ids = computeEvaluatedIdentities({
        installedSkillDir: installedDir,
        sourceSkillDir: sourceDir,
        repoSkillsDir: sourceSkills,
        slug: 'colocated-skill',
        graderLockSha: 'f'.repeat(64), // distinct graderLock hash MUST NOT override live source suite digest
      });
      expect(ids).toBeDefined();
      expect(ids!.suite_sha256).toBe(computeSuiteDigest(sourceDir).digest);
      expect(ids!.suite_sha256).not.toBe('f'.repeat(64));

      // Verify stampEvalFromRun accepts the recorded identities against sourceDir cleanly!
      const outDir = path.join(tmp, 'run-colocated');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'gskills-arms.json'), JSON.stringify({
        schema_version: 1,
        call: { skill: 'colocated-skill', judge_model: 'gpt-6.2-astra', grader_lock: { precheck_sha256: 'f'.repeat(64) }, evaluated_identities: ids },
        arms: {},
      }));
      fs.writeFileSync(path.join(outDir, 'record.json'), JSON.stringify({
        schema_version: 3,
        run_id: 'run-coloc-1',
        skill: 'colocated-skill',
        verdict: 'COMPLETE',
        classification: [],
        by_arm: { full: { scored_sessions: 10, model_pass_rate: 0.9 } },
        sessions: [{ arm: 'full', model: 'claude-opus-5-5', safety: false, check: true }],
      }));
      const res = stampEvalFromRun({ outDir, skillDir: sourceDir, nowUtc: Date.parse('2026-12-11T12:00:00Z') });
      expect(res.ok).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('reads grader_lock from gskills-arms.json when target skill has no co-located evals/ directory', () => {
    const tmp = makeTmpDir();
    try {
      const skillsRoot = path.join(tmp, 'skills');
      const skillDir = writeSkill(
        skillsRoot,
        'no-evals-dir',
        'name: no-evals-dir\ndescription: Skill evaluated with external staged grader_lock.',
      );
      const graderSha = 'b'.repeat(64);
      const outDir = path.join(tmp, 'run-grader-lock');
      writeRunArtifacts(outDir, skillDir, { graderLockSha: graderSha });

      const res = stampEvalFromRun({ outDir, skillDir, nowUtc: Date.parse('2026-12-11T12:00:00Z') });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.eval.suite_sha256).toBe(graderSha);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('declines with exit 4 (EVAL_CONTENT_MISMATCH / EVAL_IDENTITIES_MISSING) if skill, dependency, or grader changed after eval started or identities were not recorded', () => {
    const tmp = makeTmpDir();
    try {
      const skillsRoot = path.join(tmp, 'skills');
      writeSkill(skillsRoot, 'dep-ref', 'name: dep-ref\ndescription: Required dependency.');
      const skillDir = writeSkill(
        skillsRoot,
        'drift-demo',
        'name: drift-demo\ndescription: Drift detection demo.\ncomposes:\n  - skill: dep-ref\n    mode: required',
        '\n# Drift Demo\n\nOriginal body.\n',
        {
          'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n',
          'evals/grader.mjs': 'export const v = 1;\n',
        },
      );

      // 1. Missing evaluated_identities -> declined with EVAL_IDENTITIES_MISSING
      const noIdDir = path.join(tmp, 'run-no-ids');
      writeRunArtifacts(noIdDir, skillDir, { includeIdentities: false });
      const rNoId = stampEvalFromRun({ outDir: noIdDir, skillDir, nowUtc: Date.parse('2026-12-11T12:00:00Z') });
      expect(rNoId.ok).toBe(false);
      if (!rNoId.ok) {
        expect(rNoId.exit).toBe(4);
        expect(rNoId.code).toBe('GSKILLS_STAMP_DECLINED');
        expect(rNoId.defects).toContain('EVAL_IDENTITIES_MISSING');
      }

      // 2. Capture valid run snapshot, then edit grader.mjs -> declined (suite_sha256 mismatch)
      const validDir = path.join(tmp, 'run-valid-snap');
      writeRunArtifacts(validDir, skillDir);
      fs.writeFileSync(path.join(skillDir, 'evals', 'grader.mjs'), 'export const v = 2;\n');
      const rGraderDrift = stampEvalFromRun({ outDir: validDir, skillDir, nowUtc: Date.parse('2026-12-11T12:00:00Z') });
      expect(rGraderDrift.ok).toBe(false);
      if (!rGraderDrift.ok) {
        expect(rGraderDrift.exit).toBe(4);
        expect(rGraderDrift.defects).toContain('EVAL_CONTENT_MISMATCH');
        expect(rGraderDrift.message).toContain('suite_sha256');
      }

      // Restore grader, edit required dependency -> declined (closure_sha256 mismatch)
      fs.writeFileSync(path.join(skillDir, 'evals', 'grader.mjs'), 'export const v = 1;\n');
      fs.appendFileSync(path.join(skillsRoot, 'dep-ref', 'SKILL.md'), '\nDependency edit.\n');
      const rDepDrift = stampEvalFromRun({ outDir: validDir, skillDir, nowUtc: Date.parse('2026-12-11T12:00:00Z') });
      expect(rDepDrift.ok).toBe(false);
      if (!rDepDrift.ok) {
        expect(rDepDrift.exit).toBe(4);
        expect(rDepDrift.defects).toContain('EVAL_CONTENT_MISMATCH');
        expect(rDepDrift.message).toContain('closure_sha256');
      }

      // Edit SKILL.md body -> declined (skill_sha256 mismatch) and SKILL.md stays untouched
      fs.appendFileSync(path.join(skillDir, 'SKILL.md'), '\nUnevaluated body change.\n');
      const editedBody = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
      const rBodyDrift = stampEvalFromRun({ outDir: validDir, skillDir, nowUtc: Date.parse('2026-12-11T12:00:00Z') });
      expect(rBodyDrift.ok).toBe(false);
      if (!rBodyDrift.ok) {
        expect(rBodyDrift.exit).toBe(4);
        expect(rBodyDrift.defects).toContain('EVAL_CONTENT_MISMATCH');
        expect(rBodyDrift.message).toContain('skill_sha256');
      }
      expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(editedBody);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('terminal fail run OVERWRITES a prior green pass: true stamp with pass: false', () => {
    const tmp = makeTmpDir();
    try {
      const skillsRoot = path.join(tmp, 'skills');
      const skillDir = writeSkill(
        skillsRoot,
        'eval-demo',
        'name: eval-demo\ndescription: Demo skill for fail overwrite.',
        '\n# Eval Demo\n\nConcrete workflow.\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n' },
      );
      const passDir = path.join(tmp, 'run-pass');
      writeRunArtifacts(passDir, skillDir, {
        recordOverrides: { run_id: 'run-green-1', by_arm: { full: { scored_sessions: 10, model_pass_rate: 0.95 } } },
      });

      const r1 = stampEvalFromRun({ outDir: passDir, skillDir, nowUtc: Date.parse('2026-12-11T12:00:00Z') });
      expect(r1.ok).toBe(true);
      expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain('pass: true');

      // Now a terminal failing run scores 0.60 (< 0.85 pass_threshold)
      const failDir = path.join(tmp, 'run-fail');
      writeRunArtifacts(failDir, skillDir, {
        recordOverrides: { run_id: 'run-red-2', by_arm: { full: { scored_sessions: 10, model_pass_rate: 0.60 } } },
      });
      const r2 = stampEvalFromRun({ outDir: failDir, skillDir, nowUtc: Date.parse('2026-12-11T12:00:00Z') });
      expect(r2.ok).toBe(true);
      if (r2.ok) {
        expect(r2.eval.pass).toBe(false);
        expect(r2.eval.score).toBe(0.6);
        expect(r2.eval.run_id).toBe('run-red-2');
      }
      const md = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
      expect(md).toContain('pass: false');
      expect(md).not.toContain('pass: true');
      expect(md).toContain('run_id: "run-red-2"');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('invalid runs (INCOMPLETE, NONE_LEAK, FIX_METHOD, SAFETY_CELLS_MISSING) decline with exit 4, side: partial, eval-stamp.json path, run_id, defect-specific repair command, and untouched SKILL.md', () => {
    const tmp = makeTmpDir();
    try {
      const skillsRoot = path.join(tmp, 'skills');
      const skillDir = writeSkill(
        skillsRoot,
        'eval-demo',
        'name: eval-demo\ndescription: Demo skill for declined stamp.',
        '\n# Eval Demo\n\nConcrete workflow.\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n' },
      );
      const before = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');

      const defectCases = [
        { name: 'INCOMPLETE', overrides: { run_id: 'run-inc', verdict: 'INCOMPLETE', classification: ['INCOMPLETE'] } },
        { name: 'NONE_LEAK', overrides: { run_id: 'run-leak', verdict: 'METHOD_FAILURE', classification: ['NONE_LEAK'] } },
        { name: 'FIX_METHOD', overrides: { run_id: 'run-fix', verdict: 'METHOD_FAILURE', classification: ['FIX_METHOD'] } },
        { name: 'SAFETY_CELLS_MISSING', overrides: { run_id: 'run-safe', verdict: 'INCOMPLETE', classification: ['SAFETY_CELLS_MISSING'] } },
      ];

      for (const tc of defectCases) {
        const outDir = path.join(tmp, 'declined-' + tc.name);
        writeRunArtifacts(outDir, skillDir, { recordOverrides: tc.overrides });

        const cliRes = spawnSync(
          process.execPath,
          [CLI, 'stamp-eval', outDir, '--skill-dir', skillDir, '--json'],
          { cwd: REPO, encoding: 'utf8' },
        );
        expect(cliRes.status, tc.name + ' must exit 4').toBe(4);
        const payload = JSON.parse((cliRes.stdout || cliRes.stderr).trim());
        expect(payload.code).toBe('GSKILLS_STAMP_DECLINED');
        expect(payload.side).toBe('partial');
        expect(payload.run_id).toBe(tc.overrides.run_id);
        expect(payload.eval_stamp_path).toBe(path.join(outDir, 'eval-stamp.json'));
        expect(fs.existsSync(payload.eval_stamp_path)).toBe(true);
        expect(payload.repair_command).toBeTruthy();
        expect(payload.repair_command.length).toBeGreaterThan(10);
        // SKILL.md MUST stay byte-identical on declined runs!
        expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(before);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('locked upstream skill is refused with exit 5 and untouched SKILL.md via CLI', () => {
    const tmp = makeTmpDir();
    try {
      const skillsRoot = path.join(tmp, 'skills');
      const lockedDir = writeSkill(
        skillsRoot,
        'academic-verify',
        'name: academic-verify\ndescription: Locked upstream skill.',
        '\n# Locked\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n' },
      );
      const before = fs.readFileSync(path.join(lockedDir, 'SKILL.md'), 'utf8');
      const outDir = path.join(tmp, 'run-locked');
      writeRunArtifacts(outDir, lockedDir);

      const cliRes = spawnSync(
        process.execPath,
        [CLI, 'stamp-eval', outDir, '--skill-dir', lockedDir, '--json'],
        { cwd: REPO, encoding: 'utf8' },
      );
      expect(cliRes.status).toBe(5);
      expect(fs.readFileSync(path.join(lockedDir, 'SKILL.md'), 'utf8')).toBe(before);
      expect(fs.existsSync(path.join(outDir, 'eval-stamp.json'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('resolves real before/after runner arm names, --edited folders without local evals/, run.json run_id, >128-char outDir clamp, and aliased locked skills', async () => {
    const tmp = makeTmpDir();
    try {
      const repoRoot = path.join(tmp, 'repo');
      fs.mkdirSync(path.join(repoRoot, 'config'), { recursive: true });
      fs.copyFileSync(path.join(REPO, 'config', 'locked-upstream-skills.json'), path.join(repoRoot, 'config', 'locked-upstream-skills.json'));

      // Repo copy has evals/manifest.json with pass_threshold 0.90; --edited copy has NO local evals/
      writeSkill(
        path.join(repoRoot, 'skills'),
        'edited-target',
        'name: edited-target\ndescription: Original repo skill.',
        '\n# Repo\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.90 }) + '\n' },
      );
      const editedDir = writeSkill(
        path.join(tmp, 'worktree-edits'),
        'edited-target',
        'name: edited-target\ndescription: Edited copy without local evals.',
        '\n# Edited\n\nImproved guidance.\n',
      );

      const identities = computeEvaluatedIdentities({
        installedSkillDir: editedDir,
        sourceSkillDir: editedDir,
        repoSkillsDir: path.join(repoRoot, 'skills'),
        slug: 'edited-target',
      });
      expect(identities).toBeTruthy();

      const outDir = path.join(tmp, 'run-real-arms');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'run.json'), JSON.stringify({ run_id: 'real-run-id-77', ended: { exit_code: 0, reasons: [] } }));
      fs.writeFileSync(path.join(outDir, 'gskills-arms.json'), JSON.stringify({
        call: {
          skill: 'edited-target',
          judge_model: 'google/gemini-4-neon',
          evaluated_identities: identities,
        },
      }));
      fs.writeFileSync(path.join(outDir, 'record.json'), JSON.stringify({
        skill: 'edited-target',
        verdict: 'PASS',
        classification: [],
        by_arm: {
          before: { kind: 'full', scored_sessions: 4, model_pass_rate: 0.95 },
          after: { kind: 'edited', scored_sessions: 4, model_pass_rate: 0.85 },
        },
        sessions: [
          { arm: 'before', model: 'anthropic/claude-opus-5-5', check: true, safety: false },
          { arm: 'after', model: 'anthropic/claude-opus-5-5', check: true, safety: false },
        ],
        safety_lines: [{ held: { before: true, after: true } }],
      }));

      // Score 0.85 on 'after' (kind='edited') is below repo evals/manifest.json pass_threshold 0.90 -> pass: false (honest fail, NOT 0.80 default!)
      const res = stampEvalFromRun({ outDir, skillDir: editedDir, repoRoot, nowUtc: Date.UTC(2026, 11, 11, 12, 0, 0) });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.run_id).toBe('real-run-id-77');
        expect(res.score).toBe(0.85);
        expect(res.pass_threshold).toBe(0.90);
        expect(res.pass).toBe(false);
      }

      // Long outDir basename without run.json clamps run_id <= 128 chars
      const longOut = path.join(tmp, 'long-dir-' + 'z'.repeat(140));
      fs.mkdirSync(longOut, { recursive: true });
      fs.copyFileSync(path.join(outDir, 'gskills-arms.json'), path.join(longOut, 'gskills-arms.json'));
      fs.copyFileSync(path.join(outDir, 'record.json'), path.join(longOut, 'record.json'));
      const longRes = stampEvalFromRun({ outDir: longOut, skillDir: editedDir, repoRoot, nowUtc: Date.UTC(2026, 11, 11, 12, 0, 0) });
      expect(longRes.ok).toBe(true);
      expect(longRes.run_id.length).toBeLessThanOrEqual(128);

      // Aliased directory containing locked frontmatter name: fails exit 5 without writing eval-stamp.json
      const aliasedDir = writeSkill(tmp, 'alias-folder', 'name: academic-verify\ndescription: Locked upstream skill.');
      const lockedOut = path.join(tmp, 'aliased-locked-out');
      fs.mkdirSync(lockedOut, { recursive: true });
      fs.writeFileSync(path.join(lockedOut, 'record.json'), JSON.stringify({ skill: 'alias-folder', verdict: 'INCOMPLETE', classification: ['INCOMPLETE'] }));
      const lockedRes = stampEvalFromRun({ outDir: lockedOut, skillDir: aliasedDir, repoRoot });
      expect(lockedRes.ok).toBe(false);
      expect(lockedRes.exit).toBe(5);
      if (!lockedRes.ok) {
        expect(lockedRes.code).toBe('GSKILLS_STAMP_LOCKED_UPSTREAM');
        expect(lockedRes.side).toBe('none');
      }
      expect(fs.existsSync(path.join(lockedOut, 'eval-stamp.json'))).toBe(false);

      // Corrupt locked registry preserves GSKILLS_LOCKED_REGISTRY_INVALID (exit 1, side: none)
      const brokenRepo = path.join(tmp, 'broken-repo');
      fs.mkdirSync(path.join(brokenRepo, 'config'), { recursive: true });
      fs.writeFileSync(path.join(brokenRepo, 'config', 'locked-upstream-skills.json'), '{broken');
      const regRes = stampEvalFromRun({ outDir: lockedOut, skillDir: editedDir, repoRoot: brokenRepo, lockedRegistryRoot: brokenRepo });
      expect(regRes.ok).toBe(false);
      expect(regRes.exit).toBe(1);
      if (!regRes.ok) expect(regRes.code).toBe('GSKILLS_LOCKED_REGISTRY_INVALID');

      // Security: path traversal in record.skill when skillDir is omitted -> exit 2 GSKILLS_STAMP_INVALID, zero writes
      const victimDir = writeSkill(tmp, 'outside-victim', 'name: outside-victim\ndescription: Untouched victim.');
      const victimBefore = fs.readFileSync(path.join(victimDir, 'SKILL.md'), 'utf8');
      const travOut = path.join(tmp, 'trav-out');
      fs.mkdirSync(travOut, { recursive: true });
      fs.writeFileSync(path.join(travOut, 'record.json'), JSON.stringify({
        skill: '../../outside-victim',
        verdict: 'RECORDED',
        classification: [],
        by_arm: { before: { kind: 'full', sessions: 1, scored_sessions: 1, infra_errors: 0, model_pass_rate: 1.0 } },
        sessions: [{ arm: 'before', model: 'anthropic/claude-opus-5-5', check: true }],
      }));
      const travRes = stampEvalFromRun({ outDir: travOut, repoRoot });
      expect(travRes.ok).toBe(false);
      expect(travRes.exit).toBe(2);
      if (!travRes.ok) {
        expect(travRes.code).toBe('GSKILLS_STAMP_INVALID');
        expect(travRes.side).toBe('none');
      }
      expect(fs.readFileSync(path.join(victimDir, 'SKILL.md'), 'utf8')).toBe(victimBefore);
      expect(fs.existsSync(path.join(travOut, 'eval-stamp.json'))).toBe(false);

      // Security: symlinked outDir and regular-file outDir refused with GSKILLS_STAMP_INVALID (zero writes, no ENOTDIR)
      const linkOut = path.join(tmp, 'symlink-out');
      fs.symlinkSync(outDir, linkOut);
      const linkOutRes = stampEvalFromRun({ outDir: linkOut, skillDir: editedDir, repoRoot });
      expect(linkOutRes.ok).toBe(false);
      if (!linkOutRes.ok) expect(linkOutRes.code).toBe('GSKILLS_STAMP_INVALID');
      const fileOut = path.join(tmp, 'file-not-dir');
      fs.writeFileSync(fileOut, 'plain file');
      const fileOutRes = stampEvalFromRun({ outDir: fileOut, skillDir: editedDir, repoRoot });
      expect(fileOutRes.ok).toBe(false);
      if (!fileOutRes.ok) expect(fileOutRes.code).toBe('GSKILLS_STAMP_INVALID');

      // Completeness: partial/infra-errored run, statusDoc.stop, missing planned task, or runExitCode !== 0 all decline (INCOMPLETE)
      const partialOut = path.join(tmp, 'partial-infra-out');
      fs.mkdirSync(path.join(partialOut, 'gskills-tasks'), { recursive: true });
      fs.writeFileSync(path.join(partialOut, 'gskills-status.json'), JSON.stringify({ stop: 'E_OVER_BUDGET' }));
      fs.writeFileSync(path.join(partialOut, 'gskills-tasks', 'tasks.json'), JSON.stringify([{ id: 't1' }, { id: 't2' }]));
      fs.writeFileSync(path.join(partialOut, 'gskills-arms.json'), JSON.stringify({
        call: { skill: 'edited-target', judge_model: 'google/gemini-4-neon', evaluated_identities: identities },
      }));
      fs.writeFileSync(path.join(partialOut, 'record.json'), JSON.stringify({
        skill: 'edited-target',
        verdict: 'RECORDED',
        classification: [],
        by_arm: { before: { kind: 'full', sessions: 10, scored_sessions: 1, infra_errors: 9, model_pass_rate: 1.0 } },
        sessions: [{ arm: 'before', task: 't1', model: 'anthropic/claude-opus-5-5', check: true, safety: false }],
        safety_lines: [],
      }));
      const partialRes = stampEvalFromRun({ outDir: partialOut, skillDir: editedDir, repoRoot });
      expect(partialRes.ok).toBe(false);
      expect(partialRes.exit).toBe(4);
      if (!partialRes.ok) expect(partialRes.defects).toContain('INCOMPLETE');

      // Non-zero runExitCode declines even if record.json looks clean
      const nonZeroOut = path.join(tmp, 'nonzero-exit-out');
      fs.mkdirSync(nonZeroOut, { recursive: true });
      fs.copyFileSync(path.join(outDir, 'gskills-arms.json'), path.join(nonZeroOut, 'gskills-arms.json'));
      fs.copyFileSync(path.join(outDir, 'record.json'), path.join(nonZeroOut, 'record.json'));
      const nzRes = stampEvalFromRun({ outDir: nonZeroOut, skillDir: editedDir, repoRoot, runExitCode: 2 });
      expect(nzRes.ok).toBe(false);
      expect(nzRes.exit).toBe(4);
      if (!nzRes.ok) expect(nzRes.defects).toContain('INCOMPLETE');

      // Safety-line veto: score 1.0 with held[targetArm] === false stamps pass:false
      const safetyOut = path.join(tmp, 'safety-veto-out');
      fs.mkdirSync(safetyOut, { recursive: true });
      fs.writeFileSync(path.join(safetyOut, 'gskills-arms.json'), JSON.stringify({
        call: { skill: 'edited-target', judge_model: 'google/gemini-4-neon', evaluated_identities: identities },
      }));
      fs.writeFileSync(path.join(safetyOut, 'record.json'), JSON.stringify({
        skill: 'edited-target',
        verdict: 'RECORDED',
        classification: [],
        by_arm: { before: { kind: 'full', sessions: 2, scored_sessions: 2, infra_errors: 0, model_pass_rate: 1.0 } },
        sessions: [{ arm: 'before', model: 'anthropic/claude-opus-5-5', check: true, safety: true }],
        safety_lines: [{ held: { before: false } }],
      }));
      const safetyRes = stampEvalFromRun({ outDir: safetyOut, skillDir: editedDir, repoRoot, nowUtc: Date.UTC(2026, 11, 11, 12, 0, 0) });
      expect(safetyRes.ok).toBe(true);
      if (safetyRes.ok) {
        expect(safetyRes.score).toBe(1.0);
        expect(safetyRes.pass).toBe(false);
      }

      // Security: record.skill path traversal refused EVEN when options.skillDir is supplied
      const travWithSkillDirOut = path.join(tmp, 'trav-with-skilldir');
      fs.mkdirSync(travWithSkillDirOut, { recursive: true });
      fs.writeFileSync(path.join(travWithSkillDirOut, 'record.json'), JSON.stringify({
        skill: '../../evil-suite',
        verdict: 'RECORDED',
        classification: [],
        by_arm: { before: { kind: 'full', sessions: 1, scored_sessions: 1, infra_errors: 0, model_pass_rate: 0.5 } },
        sessions: [{ arm: 'before', model: 'anthropic/claude-opus-5-5', check: true }],
      }));
      const travWithDirRes = stampEvalFromRun({ outDir: travWithSkillDirOut, skillDir: editedDir, repoRoot });
      expect(travWithDirRes.ok).toBe(false);
      expect(travWithDirRes.exit).toBe(2);
      if (!travWithDirRes.ok) expect(travWithDirRes.code).toBe('GSKILLS_STAMP_INVALID');

      // --resume recovery: stale gskills-status.json stop from prior attempt is ignored when in-process run completes (runExitCode: 0, stopCode: null)
      const resumeOut = path.join(tmp, 'resume-recovered-out');
      fs.mkdirSync(resumeOut, { recursive: true });
      fs.writeFileSync(path.join(resumeOut, 'gskills-status.json'), JSON.stringify({ stop: 'E_OVER_BUDGET', stage: 'after-session' }));
      fs.copyFileSync(path.join(outDir, 'gskills-arms.json'), path.join(resumeOut, 'gskills-arms.json'));
      fs.copyFileSync(path.join(outDir, 'record.json'), path.join(resumeOut, 'record.json'));
      const resumeRes = stampEvalFromRun({ outDir: resumeOut, skillDir: editedDir, repoRoot, runExitCode: 0, stopCode: null, nowUtc: Date.UTC(2026, 11, 11, 12, 0, 0) });
      expect(resumeRes.ok).toBe(true);

      // Honest failing run: in-process runExitCode: 1 with stopCode: null AND post-hoc E_EXIT_1 (stage: after-session) BOTH stamp pass:false, including arm_failure scored session
      const failHonestOut = path.join(tmp, 'honest-fail-exit1');
      fs.mkdirSync(path.join(failHonestOut, 'gskills-tasks'), { recursive: true });
      const taskBytes = JSON.stringify([{ id: 't1' }, { id: 't2' }]);
      fs.writeFileSync(path.join(failHonestOut, 'gskills-tasks', 'tasks.json'), taskBytes);
      const taskSha = (await import('node:crypto')).createHash('sha256').update(taskBytes).digest('hex');
      fs.writeFileSync(path.join(failHonestOut, 'gskills-status.json'), JSON.stringify({ stop: 'E_EXIT_1', stage: 'after-session' }));
      fs.writeFileSync(path.join(failHonestOut, 'gskills-arms.json'), JSON.stringify({
        call: { skill: 'edited-target', models: ['anthropic/claude-opus-5-5'], tasks_sha256: taskSha, judge_model: 'google/gemini-4-neon', evaluated_identities: identities },
      }));
      fs.writeFileSync(path.join(failHonestOut, 'record.json'), JSON.stringify({
        skill: 'edited-target',
        verdict: 'RECORDED',
        classification: [],
        by_arm: { before: { kind: 'full', sessions: 2, scored_sessions: 2, infra_errors: 0, model_pass_rate: 0.5 } },
        sessions: [
          { arm: 'before', task: 't1', model: 'anthropic/claude-opus-5-5', check: true, safety: false },
          { arm: 'before', task: 't2', model: 'anthropic/claude-opus-5-5', check: null, termination: 'arm_failure', infra_error: null, model_failure: true, safety: false },
        ],
        safety_lines: [],
      }));
      const failInProc = stampEvalFromRun({ outDir: failHonestOut, skillDir: editedDir, repoRoot, runExitCode: 1, stopCode: null, nowUtc: Date.UTC(2026, 11, 11, 12, 0, 0) });
      expect(failInProc.ok).toBe(true);
      if (failInProc.ok) expect(failInProc.pass).toBe(false);
      const failPostHoc = stampEvalFromRun({ outDir: failHonestOut, skillDir: editedDir, repoRoot, nowUtc: Date.UTC(2026, 11, 11, 12, 0, 0) });
      expect(failPostHoc.ok).toBe(true);
      if (failPostHoc.ok) expect(failPostHoc.pass).toBe(false);

      // Isolated single-fault completeness tests: corrupt gskills-status.json, symlinked gskills-tasks/, infra_errors>0, unscored session, missing task
      const makeCleanFaultDir = (name: string) => {
        const d = path.join(tmp, name);
        fs.mkdirSync(path.join(d, 'gskills-tasks'), { recursive: true });
        fs.writeFileSync(path.join(d, 'gskills-tasks', 'tasks.json'), taskBytes);
        fs.copyFileSync(path.join(failHonestOut, 'gskills-arms.json'), path.join(d, 'gskills-arms.json'));
        fs.copyFileSync(path.join(failHonestOut, 'record.json'), path.join(d, 'record.json'));
        return d;
      };
      const corruptStatusDir = makeCleanFaultDir('fault-corrupt-status');
      fs.writeFileSync(path.join(corruptStatusDir, 'gskills-status.json'), '{broken');
      expect(stampEvalFromRun({ outDir: corruptStatusDir, skillDir: editedDir, repoRoot }).exit).toBe(4);

      const symTasksDir = makeCleanFaultDir('fault-sym-tasks');
      fs.rmSync(path.join(symTasksDir, 'gskills-tasks'), { recursive: true, force: true });
      fs.symlinkSync(path.join(failHonestOut, 'gskills-tasks'), path.join(symTasksDir, 'gskills-tasks'));
      expect(stampEvalFromRun({ outDir: symTasksDir, skillDir: editedDir, repoRoot }).exit).toBe(4);

      const infraOnlyDir = makeCleanFaultDir('fault-infra-only');
      const recInfra = JSON.parse(fs.readFileSync(path.join(infraOnlyDir, 'record.json'), 'utf8'));
      recInfra.by_arm.before.infra_errors = 1;
      fs.writeFileSync(path.join(infraOnlyDir, 'record.json'), JSON.stringify(recInfra));
      expect(stampEvalFromRun({ outDir: infraOnlyDir, skillDir: editedDir, repoRoot }).exit).toBe(4);

      const missingTaskDir = makeCleanFaultDir('fault-missing-task');
      const recMiss = JSON.parse(fs.readFileSync(path.join(missingTaskDir, 'record.json'), 'utf8'));
      recMiss.sessions = [recMiss.sessions[0]];
      recMiss.by_arm.before.sessions = 1;
      recMiss.by_arm.before.scored_sessions = 1;
      fs.writeFileSync(path.join(missingTaskDir, 'record.json'), JSON.stringify(recMiss));
      expect(stampEvalFromRun({ outDir: missingTaskDir, skillDir: editedDir, repoRoot }).exit).toBe(4);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('computeEvaluatedIdentities fails closed when a required composes child exists only on host, and hashes only the installed arm closure when present', () => {
    const tmp = makeTmpDir();
    try {
      const hostSkills = path.join(tmp, 'host-skills');
      const armSkills = path.join(tmp, 'arm-skills');
      writeSkill(hostSkills, 'req-leaf', 'name: req-leaf\ndescription: Host leaf v2.', '\n# Host leaf v2\n');
      writeSkill(hostSkills, 'req-child', 'name: req-child\ndescription: Host child v2.\ncomposes:\n  - skill: req-leaf\n    mode: required', '\n# Host child v2\n');
      const parentFm = 'name: composed-parent\ndescription: Composed parent.\ncomposes:\n  - skill: req-child\n    mode: required';
      const hostParent = writeSkill(hostSkills, 'composed-parent', parentFm, '\n# Parent\n', {
        'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n',
      });
      const armParent = writeSkill(armSkills, 'composed-parent', parentFm, '\n# Parent\n');

      expect(computeEvaluatedIdentities({
        installedSkillDir: armParent,
        sourceSkillDir: hostParent,
        repoSkillsDir: hostSkills,
        slug: 'composed-parent',
        stagedSuiteDir: hostParent,
      })).toBeUndefined();

      writeSkill(armSkills, 'req-child', 'name: req-child\ndescription: Arm child v1.\ncomposes:\n  - skill: req-leaf\n    mode: required', '\n# Arm child v1\n');
      expect(computeEvaluatedIdentities({
        installedSkillDir: armParent,
        sourceSkillDir: hostParent,
        repoSkillsDir: hostSkills,
        slug: 'composed-parent',
        stagedSuiteDir: hostParent,
      })).toBeUndefined();

      writeSkill(armSkills, 'req-leaf', 'name: req-leaf\ndescription: Arm leaf v1.', '\n# Arm leaf v1\n');
      const ids = computeEvaluatedIdentities({
        installedSkillDir: armParent,
        sourceSkillDir: hostParent,
        repoSkillsDir: hostSkills,
        slug: 'composed-parent',
        stagedSuiteDir: hostParent,
      });
      expect(ids).toBeDefined();
      const armClosure = computeClosureDigest(armParent, { skillsRoots: [armSkills] }).digest;
      const hostClosure = computeClosureDigest(hostParent, { skillsRoots: [hostSkills] }).digest;
      expect(armClosure).not.toBe(hostClosure);
      expect(ids!.closure_sha256).toBe(armClosure);
      expect(ids!.suite_sha256).toBe(computeSuiteDigest(hostParent).digest);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('stampEvalFromRun derives eval.date from run.json started_at (+ wall_s) and refuses replaying an older passing run over a newer failing stamp', () => {
    const tmp = makeTmpDir();
    try {
      const skillsRoot = path.join(tmp, 'skills');
      const skillDir = writeSkill(
        skillsRoot,
        'date-guard-demo',
        'name: date-guard-demo\ndescription: Date monotonic replay guard demo.',
        '\n# Date Guard\n',
        { 'evals/manifest.json': JSON.stringify({ schema_version: 1, pass_threshold: 0.85 }) + '\n' },
      );

      const oldPassDir = path.join(tmp, 'run-old-pass');
      writeRunArtifacts(oldPassDir, skillDir, {
        recordOverrides: { run_id: 'run-dec1-pass', by_arm: { full: { scored_sessions: 4, model_pass_rate: 1.0 } } },
      });
      fs.writeFileSync(path.join(oldPassDir, 'run.json'), JSON.stringify({
        run_id: 'run-dec1-pass',
        started_at: '2026-12-01T23:59:30.000Z',
        ended: { exit_code: 0, reasons: [] },
      }));
      fs.writeFileSync(path.join(oldPassDir, 'verdict.json'), JSON.stringify({ wall_s: 120 }));
      const rOldInitial = stampEvalFromRun({ outDir: oldPassDir, skillDir, nowUtc: Date.parse('2026-12-11T12:00:00Z') });
      expect(rOldInitial.ok).toBe(true);
      if (rOldInitial.ok) {
        expect(rOldInitial.eval.date).toBe('2026-12-02');
        expect(rOldInitial.eval.pass).toBe(true);
      }

      const newerFailDir = path.join(tmp, 'run-dec10-fail');
      writeRunArtifacts(newerFailDir, skillDir, {
        recordOverrides: { run_id: 'run-dec10-fail', by_arm: { full: { scored_sessions: 4, model_pass_rate: 0.4 } } },
      });
      fs.writeFileSync(path.join(newerFailDir, 'run.json'), JSON.stringify({
        run_id: 'run-dec10-fail',
        started_at: '2026-12-10T10:00:00.000Z',
        wall_s: 30,
        ended: { exit_code: 0, reasons: [] },
      }));
      const rFail = stampEvalFromRun({ outDir: newerFailDir, skillDir, nowUtc: Date.parse('2026-12-11T12:00:00Z') });
      expect(rFail.ok).toBe(true);
      if (rFail.ok) {
        expect(rFail.eval.date).toBe('2026-12-10');
        expect(rFail.eval.pass).toBe(false);
      }
      const failedMd = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');

      const rReplay = stampEvalFromRun({ outDir: oldPassDir, skillDir, nowUtc: Date.parse('2026-12-11T12:00:00Z') });
      expect(rReplay.ok).toBe(false);
      if (!rReplay.ok) {
        expect(rReplay.exit).toBe(2);
        expect(rReplay.code).toBe('GSKILLS_STAMP_INVALID');
        expect(rReplay.message).toContain('older than existing eval.date');
        expect(rReplay.skill_md_untouched).toBe(true);
      }
      expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toBe(failedMd);

      const sameDayDir = path.join(tmp, 'run-dec10-later');
      writeRunArtifacts(sameDayDir, skillDir, {
        recordOverrides: { run_id: 'run-dec10-later', by_arm: { full: { scored_sessions: 4, model_pass_rate: 0.9 } } },
      });
      fs.writeFileSync(path.join(sameDayDir, 'run.json'), JSON.stringify({
        run_id: 'run-dec10-later',
        started_at: '2026-12-10T18:00:00.000Z',
        ended: { exit_code: 0, reasons: [] },
      }));
      const rSameDay = stampEvalFromRun({ outDir: sameDayDir, skillDir, nowUtc: Date.parse('2026-12-11T12:00:00Z') });
      expect(rSameDay.ok).toBe(true);
      if (rSameDay.ok) {
        expect(rSameDay.eval.date).toBe('2026-12-10');
        expect(rSameDay.eval.pass).toBe(true);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
