import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ResearchError } from '../../tools/research/errors.mjs';
import {
  acquireSkillLock,
  commitJournaledFiles,
  defaultStateDir,
  journalPathFor,
  lockPathFor,
  recoverJournal,
} from '../../tools/research/journal.mjs';

const tempDirs = [];

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-journal-test-'));
  const stateDir = path.join(root, '.state');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(stateDir, 0o700);
  tempDirs.push(root);
  return { root, stateDir };
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('journaled multi-file staging & crash recovery', () => {
  test('commits all files atomically and removes journal and staging artifacts', () => {
    const { root, stateDir } = makeSandbox();
    const f1 = path.join(root, 'skills/demo/RESEARCH.md');
    const f2 = path.join(root, 'skills/demo/evals/tasks/t01-ec-1.json');

    const res = commitJournaledFiles({
      root,
      skill: 'demo',
      stateDir,
      files: [
        { rel_path: 'skills/demo/RESEARCH.md', abs_path: f1, content: 'research content\n' },
        { rel_path: 'skills/demo/evals/tasks/t01-ec-1.json', abs_path: f2, content: '{"id":"t01"}\n' },
      ],
    });

    expect(res.written.length).toBe(2);
    expect(fs.readFileSync(f1, 'utf8')).toBe('research content\n');
    expect(fs.readFileSync(f2, 'utf8')).toBe('{"id":"t01"}\n');
    expect(fs.existsSync(journalPathFor(stateDir))).toBe(false);
    const leftoverTemps = fs.readdirSync(path.dirname(f1)).filter((n) => n.endsWith('.tmp'));
    expect(leftoverTemps).toEqual([]);
  });

  test('rolls back newly created partial file after mid-rename interruption without --force', () => {
    const { root, stateDir } = makeSandbox();
    const f1 = path.join(root, 'skills/demo/RESEARCH.md');
    const f2 = path.join(root, 'skills/demo/evals/tasks/t01-ec-1.json');

    let caught = null;
    try {
      commitJournaledFiles({
        root,
        skill: 'demo',
        stateDir,
        files: [
          { rel_path: 'skills/demo/RESEARCH.md', abs_path: f1, content: 'new research\n' },
          { rel_path: 'skills/demo/evals/tasks/t01-ec-1.json', abs_path: f2, content: '{"id":"t01"}\n' },
        ],
        hooks: {
          afterRename(_entry, idx) {
            if (idx === 0) {
              const err = new Error('simulated power loss between renames');
              err.simulatedCrash = true;
              throw err;
            }
          },
        },
      });
    } catch (e) {
      caught = e;
    }

    expect(caught?.simulatedCrash).toBe(true);
    // File 1 landed, file 2 did not, and the staging journal persists.
    expect(fs.existsSync(f1)).toBe(true);
    expect(fs.existsSync(f2)).toBe(false);
    expect(fs.existsSync(journalPathFor(stateDir))).toBe(true);

    const rec = recoverJournal(stateDir, { root, skill: 'demo' });
    expect(rec.recovered).toBe(true);
    expect(rec.conflicts).toEqual([]);
    expect(rec.rolled_back).toEqual([{ rel_path: 'skills/demo/RESEARCH.md', action: 'removed_generated' }]);
    expect(fs.existsSync(f1)).toBe(false);
    expect(fs.existsSync(f2)).toBe(false);
    expect(fs.existsSync(journalPathFor(stateDir))).toBe(false);
    const leftoverTemps = fs.readdirSync(path.dirname(f2)).filter((n) => n.endsWith('.tmp'));
    expect(leftoverTemps).toEqual([]);
  });

  test('restores exact pre-existing bytes on rollback after mid-rename interruption', () => {
    const { root, stateDir } = makeSandbox();
    const f1 = path.join(root, 'skills/demo/RESEARCH.md');
    const f2 = path.join(root, 'skills/demo/evals/tasks/t01-ec-1.json');
    fs.mkdirSync(path.dirname(f2), { recursive: true });
    fs.writeFileSync(f1, 'prior v1 research\n');
    fs.writeFileSync(f2, '{"version":1}\n');

    expect(() =>
      commitJournaledFiles({
        root,
        skill: 'demo',
        stateDir,
        files: [
          { rel_path: 'skills/demo/RESEARCH.md', abs_path: f1, content: 'updated v2 research\n' },
          { rel_path: 'skills/demo/evals/tasks/t01-ec-1.json', abs_path: f2, content: '{"version":2}\n' },
        ],
        hooks: {
          afterRename(_entry, idx) {
            if (idx === 0) {
              const err = new Error('interrupted after first rename');
              err.simulatedCrash = true;
              throw err;
            }
          },
        },
      }),
    ).toThrow();

    expect(fs.readFileSync(f1, 'utf8')).toBe('updated v2 research\n');
    expect(fs.readFileSync(f2, 'utf8')).toBe('{"version":1}\n');

    const rec = recoverJournal(stateDir, { root, skill: 'demo' });
    expect(rec.recovered).toBe(true);
    expect(rec.rolled_back).toEqual([{ rel_path: 'skills/demo/RESEARCH.md', action: 'restored_prior' }]);
    expect(fs.readFileSync(f1, 'utf8')).toBe('prior v1 research\n');
    expect(fs.readFileSync(f2, 'utf8')).toBe('{"version":1}\n');
  });

  test('preserves externally modified conflict while rolling back unchanged generated siblings', () => {
    const { root, stateDir } = makeSandbox();
    const f1 = path.join(root, 'skills/demo/RESEARCH.md');
    const f2 = path.join(root, 'skills/demo/evals/tasks/t01-ec-1.json');
    const f3 = path.join(root, 'skills/demo/evals/tasks/t02-ec-2.json');

    expect(() =>
      commitJournaledFiles({
        root,
        skill: 'demo',
        stateDir,
        files: [
          { rel_path: 'skills/demo/RESEARCH.md', abs_path: f1, content: 'generated research\n' },
          { rel_path: 'skills/demo/evals/tasks/t01-ec-1.json', abs_path: f2, content: '{"id":"t01"}\n' },
          { rel_path: 'skills/demo/evals/tasks/t02-ec-2.json', abs_path: f3, content: '{"id":"t02"}\n' },
        ],
        hooks: {
          afterRename(_entry, idx) {
            if (idx === 1) {
              const err = new Error('interrupted before third rename');
              err.simulatedCrash = true;
              throw err;
            }
          },
        },
      }),
    ).toThrow();

    // Human edits f1 externally before recovery runs; f2 stays identical to generated output.
    fs.writeFileSync(f1, 'human edited research notes\n');

    let conflictErr = null;
    try {
      recoverJournal(stateDir, { root, skill: 'demo' });
    } catch (e) {
      conflictErr = e;
    }

    expect(conflictErr).toBeInstanceOf(ResearchError);
    expect(conflictErr.code).toBe('GSKILLS_RESEARCH_JOURNAL_CONFLICT');
    expect(conflictErr.details.conflicts.length).toBe(1);
    expect(conflictErr.details.conflicts[0].rel_path).toBe('skills/demo/RESEARCH.md');
    expect(conflictErr.details.rolled_back).toEqual([
      { rel_path: 'skills/demo/evals/tasks/t01-ec-1.json', action: 'removed_generated' },
    ]);

    // Human edits preserved verbatim; unchanged generated sibling removed.
    expect(fs.readFileSync(f1, 'utf8')).toBe('human edited research notes\n');
    expect(fs.existsSync(f2)).toBe(false);
    expect(fs.existsSync(f3)).toBe(false);
    expect(fs.existsSync(journalPathFor(stateDir))).toBe(true);

    // Explicit --accept-conflicts clears journal while keeping human edits.
    const accepted = recoverJournal(stateDir, { root, skill: 'demo', acceptConflicts: true });
    expect(accepted.accepted_conflicts).toBe(true);
    expect(fs.readFileSync(f1, 'utf8')).toBe('human edited research notes\n');
    expect(fs.existsSync(journalPathFor(stateDir))).toBe(false);
  });

  test('aborts and rolls back on concurrent external modification before rename', () => {
    const { root, stateDir } = makeSandbox();
    const f1 = path.join(root, 'skills/demo/RESEARCH.md');
    const f2 = path.join(root, 'skills/demo/evals/tasks/t01-ec-1.json');

    let err = null;
    try {
      commitJournaledFiles({
        root,
        skill: 'demo',
        stateDir,
        files: [
          { rel_path: 'skills/demo/RESEARCH.md', abs_path: f1, content: 'generated research\n' },
          { rel_path: 'skills/demo/evals/tasks/t01-ec-1.json', abs_path: f2, content: '{"id":"t01"}\n' },
        ],
        hooks: {
          afterRename(_entry, idx) {
            if (idx === 0) {
              fs.mkdirSync(path.dirname(f2), { recursive: true });
              fs.writeFileSync(f2, '{"hand":"created concurrently"}\n');
            }
          },
        },
      });
    } catch (e) {
      err = e;
    }

    expect(err).toBeInstanceOf(ResearchError);
    expect(err.code).toBe('GSKILLS_RESEARCH_JOURNAL_CONFLICT');
    expect(fs.existsSync(f1)).toBe(false);
    expect(fs.readFileSync(f2, 'utf8')).toBe('{"hand":"created concurrently"}\n');
  });

  test('refuses cross-root, cross-skill, or path-escaping planted journals without deleting victim files', () => {
    const { root, stateDir } = makeSandbox();
    const victim = path.join(root, 'README.md');
    fs.writeFileSync(victim, 'important file\n');
    const crypto = require('node:crypto');
    const victimSha = crypto.createHash('sha256').update('important file\n').digest('hex');

    // Plant a malicious journal pointing outside skills/demo/
    fs.writeFileSync(
      journalPathFor(stateDir),
      JSON.stringify({
        schema_version: 1,
        run_id: '20261208T000000Z-deadbeef',
        skill: 'demo',
        root,
        status: 'applying',
        entries: [
          {
            rel_path: 'README.md',
            abs_path: victim,
            temp_path: victim + '.tmp',
            backup_path: null,
            existed_before: false,
            prior_sha256: null,
            intended_sha256: victimSha,
            state: 'applied',
          },
        ],
      }),
    );

    let err = null;
    try {
      recoverJournal(stateDir, { root, skill: 'demo' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ResearchError);
    expect(err.code).toBe('GSKILLS_RESEARCH_JOURNAL_IO');
    expect(fs.existsSync(victim)).toBe(true);
    expect(fs.readFileSync(victim, 'utf8')).toBe('important file\n');

    // Cross-root refusal
    let crossErr = null;
    try {
      recoverJournal(stateDir, { root: path.join(root, 'other-checkout'), skill: 'demo' });
    } catch (e) {
      crossErr = e;
    }
    expect(crossErr).toBeInstanceOf(ResearchError);
    expect(crossErr.code).toBe('GSKILLS_RESEARCH_JOURNAL_IO');
  });

  test('serializes concurrent runs with exclusive per-skill lock and cleans stale dead-PID locks', () => {
    const { root, stateDir } = makeSandbox();
    expect(defaultStateDir(root, 'demo').startsWith(os.tmpdir())).toBe(false);

    const release = acquireSkillLock(stateDir, { skill: 'demo' });
    let lockErr = null;
    try {
      acquireSkillLock(stateDir, { skill: 'demo' });
    } catch (e) {
      lockErr = e;
    }
    expect(lockErr).toBeInstanceOf(ResearchError);
    expect(lockErr.code).toBe('GSKILLS_RESEARCH_LOCKED');
    release();

    // Plant a stale lock with a non-existent PID and confirm automatic takeover.
    fs.writeFileSync(lockPathFor(stateDir), JSON.stringify({ pid: 99999999, skill: 'demo' }) + '\n');
    const release2 = acquireSkillLock(stateDir, { skill: 'demo' });
    expect(fs.existsSync(lockPathFor(stateDir))).toBe(true);
    release2();
    expect(fs.existsSync(lockPathFor(stateDir))).toBe(false);

    // An empty or half-written lock file created moments ago must be treated as HELD (never unlinked).
    fs.writeFileSync(lockPathFor(stateDir), '');
    let emptyErr = null;
    try {
      acquireSkillLock(stateDir, { skill: 'demo' });
    } catch (e) {
      emptyErr = e;
    }
    expect(emptyErr).toBeInstanceOf(ResearchError);
    expect(emptyErr.code).toBe('GSKILLS_RESEARCH_LOCKED');

    // Explicit breakLock clears an unreadable lock cleanly.
    const release3 = acquireSkillLock(stateDir, { skill: 'demo', breakLock: true });
    release3();
    expect(fs.existsSync(lockPathFor(stateDir))).toBe(false);

    // A stale container lock carrying our own PID from a prior run is reclaimed safely.
    fs.writeFileSync(lockPathFor(stateDir), JSON.stringify({ pid: process.pid, token: 'prior-run', skill: 'demo' }) + '\n');
    const release4 = acquireSkillLock(stateDir, { skill: 'demo' });
    release4();
    expect(fs.existsSync(lockPathFor(stateDir))).toBe(false);

    // A lock owned by a different hostname is treated as HELD until explicitly cleared with breakLock.
    fs.writeFileSync(
      lockPathFor(stateDir),
      JSON.stringify({ pid: 99999999, host: 'other-container.example', token: 'remote', skill: 'demo' }) + '\n',
    );
    let foreignErr = null;
    try {
      acquireSkillLock(stateDir, { skill: 'demo' });
    } catch (e) {
      foreignErr = e;
    }
    expect(foreignErr).toBeInstanceOf(ResearchError);
    expect(foreignErr.code).toBe('GSKILLS_RESEARCH_LOCKED');
    const release5 = acquireSkillLock(stateDir, { skill: 'demo', breakLock: true });
    release5();
    expect(fs.existsSync(lockPathFor(stateDir))).toBe(false);
  });

  test('refuses to overwrite file created before commit when expected_prior_sha256 is null', () => {
    const { root, stateDir } = makeSandbox();
    const f1 = path.join(root, 'skills/demo/RESEARCH.md');
    fs.mkdirSync(path.dirname(f1), { recursive: true });
    fs.writeFileSync(f1, 'created by editor during probe\n');

    let err = null;
    try {
      commitJournaledFiles({
        root,
        skill: 'demo',
        stateDir,
        files: [
          {
            rel_path: 'skills/demo/RESEARCH.md',
            abs_path: f1,
            content: 'generated\n',
            expected_prior_sha256: null,
          },
        ],
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ResearchError);
    expect(err.code).toBe('GSKILLS_RESEARCH_JOURNAL_CONFLICT');
    expect(fs.readFileSync(f1, 'utf8')).toBe('created by editor during probe\n');
  });
});
