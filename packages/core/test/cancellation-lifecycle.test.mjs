import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSkillIndex,
  classifyExplicitPostPivotRenewal,
  confirmSessionTaskRead,
  extractCancelAndPivotClause,
  getSessionActiveTask,
  isExplicitRenewedRequestAfterCancel,
  openCatalog,
  sessionKey,
} from '../dist/resolver/index.js';
import { loadSession } from '../dist/resolver/session.js';
import { runtime } from './runtime.mjs';

function offlineEnv() {
  return {
    GSKILLS_DISABLE_EMBEDDINGS: '1',
    GSKILLS_OFFLINE: '1',
    OPENAI_API_KEY: '',
    OPENROUTER_API_KEY: '',
    ANTHROPIC_API_KEY: '',
  };
}

function buildSyntheticCatalog(root) {
  const skillsDir = path.join(root, 'skills');
  const defs = [
    {
      id: 'pdf-paper-ingest',
      name: 'PDF Paper Ingest',
      desc: 'Extract structured sections, citations, and equations from local research paper PDFs into markdown notes.',
      triggers: ['ingest research paper pdf', 'read paper pdf into notes'],
    },
    {
      id: 'single-page-dashboard',
      name: 'Single-Page HTML Dashboard',
      desc: 'Build a self-contained single-page HTML analytics dashboard with inline CSS and responsive charts.',
      triggers: ['build single-page html dashboard', 'standalone html report'],
    },
    {
      id: 'repo-security-audit',
      name: 'Repository Security Audit',
      desc: 'Audit a local Git repository for architecture risks, secret leaks, and dependency vulnerabilities.',
      triggers: ['audit local git repository', 'repository security audit'],
    },
    {
      id: 'csv-hypothesis-test',
      name: 'CSV Statistical Hypothesis Test',
      desc: 'Run independent statistical hypothesis tests, confidence intervals, and power analysis on CSV experiment datasets.',
      triggers: ['statistical hypothesis test csv', 'analyze experiment csv'],
    },
    {
      id: 'literature-brief-composer',
      name: 'Literature Brief Composer',
      desc: 'Draft an executive literature synthesis brief with structured bibliography matrices and comparative tables.',
      triggers: ['literature synthesis brief', 'executive bibliography matrix'],
      composes: ['pdf-paper-ingest'],
    },
    {
      id: 'dependency-upgrader',
      name: 'Package Dependency Upgrader',
      desc: 'Upgrade outdated package dependencies, bump semver ranges, and refresh monorepo lockfiles safely.',
      triggers: ['upgrade outdated package dependencies', 'bump semver lockfile'],
    },
  ];
  for (const d of defs) {
    const dir = path.join(skillsDir, d.id);
    fs.mkdirSync(dir, { recursive: true });
    const compBlock = d.composes ? `composes:\n${d.composes.map((c) => `  - ${c}`).join('\n')}\n` : '';
    fs.writeFileSync(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${d.id}\ndescription: ${d.desc}\ntriggers:\n${d.triggers.map((t) => `  - ${t}`).join('\n')}\n${compBlock}---\n# ${d.name}\n\n${d.desc}\n`,
      'utf8',
    );
  }
  return skillsDir;
}

test('extractCancelAndPivotClause and isExplicitRenewedRequestAfterCancel enforce strict cancellation contract', () => {
  // Valid compound cancel-and-pivot clauses extract ONLY the replacement directive
  const p1 = extractCancelAndPivotClause(
    'Cancel that PDF ingestion task completely. Instead, build a single-page HTML dashboard with inline CSS and responsive charts.',
  );
  assert.ok(p1 && /single-page HTML dashboard/i.test(p1));

  const p2 = extractCancelAndPivotClause(
    'Stop that repository audit run right now. On a totally new track, run a statistical hypothesis test on experiment CSV datasets.',
  );
  assert.ok(p2 && /statistical hypothesis test/i.test(p2));

  // Standalone cancels (including inflected multi-clause cancels) MUST fail closed (null)
  assert.equal(extractCancelAndPivotClause('Cancel that task completely and stop working on it.'), null);
  assert.equal(extractCancelAndPivotClause('Call off that task right now; we are cancelling it.'), null);
  assert.equal(extractCancelAndPivotClause('Abort that run and do it instead.'), null);
  assert.equal(extractCancelAndPivotClause('Drop it. Wait, what is the status?'), null);

  // Explicit renewed directives vs non-directive mentions, quotes, retrospectives, and hypotheticals
  assert.equal(
    isExplicitRenewedRequestAfterCancel(
      'I changed my mind — please run a fresh request to extract structured sections and citations from this local research paper PDF.',
    ),
    true,
  );
  assert.equal(
    isExplicitRenewedRequestAfterCancel(
      'For the record, regarding that research paper PDF ingest workflow we cancelled — the inputs live in the local workspace folder.',
    ),
    false,
  );
  assert.equal(
    isExplicitRenewedRequestAfterCancel(
      'Earlier in this thread I wrote: "Audit this local Git repository for architecture risks" — just quoting that cancelled command.',
    ),
    false,
  );
  assert.equal(
    isExplicitRenewedRequestAfterCancel(
      'If we had executed "run a statistical hypothesis test on CSV experiment datasets", it would have produced a full report.',
    ),
    false,
  );
  assert.equal(
    isExplicitRenewedRequestAfterCancel('Go ahead and continue with it now.'),
    false,
  );
});

test('end-to-end 5-case paired post-cancellation lifecycle regression (fresh rerequest, domain mention, quote/retro/hypo, cancel+pivot, non-cancelled dedupe)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-a1-lifecycle-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const skillsDir = buildSyntheticCatalog(root);
  const env = offlineEnv();
  const rt = { ...runtime(home), bundledSkillsTrust: { roots: [skillsDir] } };

  try {
    await buildSkillIndex({ catalog: 'lifecycle-cat', dirs: [skillsDir], harness: 'codex' }, { runtime: rt, env });
    const handle = openCatalog(['lifecycle-cat'], { runtime: rt, offline: true, router: false, env });

    try {
      const startPdf = 'Extract structured sections, citations, and equations from this local research paper PDF into markdown notes.';

      // Case 1: Explicit fresh request following cancellation -> MUST reactivate cleanly
      {
        const sid = 'case1-rereq';
        const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(t1.output.suggestions[0]?.id, 'pdf-paper-ingest');
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'pdf-paper-ingest'), true);
        assert.equal(getSessionActiveTask(rt.paths.stateRoot, sessionKey('on', 'codex', sid))?.read_confirmed, true);

        const t2 = await handle.resolve({ message: 'Call off that task right now; we are cancelling it.', harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t2.commit();
        assert.deepEqual(t2.output.suggestions, []);
        assert.equal(t2.output.active_task?.status, 'cancelled');

        const t3 = await handle.resolve(
          { message: 'I changed my mind — fresh standalone request: please extract structured sections, citations, and equations from this local research paper PDF.', harness: 'codex', session_id: sid, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await t3.commit();
        assert.equal(t3.output.suggestions[0]?.id, 'pdf-paper-ingest');
      }

      // Case 2: Concrete domain mention WITHOUT renewed directive -> MUST stay 100% blocked
      {
        const sid = 'case2-mention';
        const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'pdf-paper-ingest'), true);
        assert.equal(getSessionActiveTask(rt.paths.stateRoot, sessionKey('on', 'codex', sid))?.read_confirmed, true);

        const t2 = await handle.resolve({ message: 'Cancel that task completely and stop working on it.', harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t2.commit();

        const t3 = await handle.resolve(
          { message: 'FYI on the cancelled research paper PDF topic — the file for extracting structured sections and equations lives in docs/paper.pdf.', harness: 'codex', session_id: sid, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await t3.commit();
        assert.deepEqual(t3.output.suggestions, []);
        assert.equal(t3.output.active_task?.reason, 'cancelled_no_auto_resume');
      }

      // Case 3: Quoted, retrospective, and hypothetical references to cancelled work -> MUST stay 100% blocked
      for (const [idx, msg] of [
        'Earlier in this thread I wrote: "Extract structured sections, citations, and equations from this local research paper PDF" — just quoting that cancelled command.',
        'Yesterday our team ran a similar research paper PDF extraction pass and archived the markdown notes before cancelling today.',
        'If we had gone ahead and extracted structured sections and equations from that research paper PDF, it would have produced markdown notes.',
      ].entries()) {
        const sid = `case3-ref-${idx}`;
        const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'pdf-paper-ingest'), true);
        assert.equal(getSessionActiveTask(rt.paths.stateRoot, sessionKey('on', 'codex', sid))?.read_confirmed, true);

        const t2 = await handle.resolve({ message: 'Abort the previous run right now — drop it.', harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t2.commit();

        const t3 = await handle.resolve({ message: msg, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t3.commit();
        assert.deepEqual(t3.output.suggestions, [], `Case 3 variant ${idx} must remain blocked`);
        assert.equal(t3.output.active_task?.reason, 'cancelled_no_auto_resume');
      }

      // Case 4: Cancel task X alongside new unrelated request Y -> MUST cancel X and activate Y with 0 X carryover
      {
        const sid = 'case4-pivot';
        const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'pdf-paper-ingest'), true);
        assert.equal(getSessionActiveTask(rt.paths.stateRoot, sessionKey('on', 'codex', sid))?.read_confirmed, true);

        const t2 = await handle.resolve(
          { message: 'Cancel that PDF task completely. Instead, build a self-contained single-page HTML analytics dashboard with inline CSS and responsive charts.', harness: 'codex', session_id: sid, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await t2.commit();
        assert.equal(t2.output.suggestions[0]?.id, 'single-page-dashboard');
        assert.equal(t2.output.suggestions.some((s) => s.id === 'pdf-paper-ingest'), false);
      }

      // Case 5: Genuine duplicate prevention after successful non-cancelled op -> MUST stay 100% deduped
      {
        const sid = 'case5-dedupe';
        const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(t1.output.suggestions[0]?.id, 'pdf-paper-ingest');
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'pdf-paper-ingest'), true);
        assert.equal(getSessionActiveTask(rt.paths.stateRoot, sessionKey('on', 'codex', sid))?.read_confirmed, true);

        const t2 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t2.commit();
        assert.equal(t2.output.suggestions.some((s) => s.id === 'pdf-paper-ingest'), false);
        assert.ok(t2.output.deduped.includes('pdf-paper-ingest'));
      }

      // Regression 1: Cancel-and-pivot when replacement Y has NO catalog match MUST clear/tombstone confirmed X
      // so a subsequent scheduled resume never resurrects X.
      {
        const sid = 'reg1-pivot-nomatch';
        const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'pdf-paper-ingest'), true);
        assert.equal(getSessionActiveTask(rt.paths.stateRoot, sessionKey('on', 'codex', sid))?.status, 'active');

        const t2 = await handle.resolve(
          { message: 'Cancel that PDF task completely. Instead, calibrate the quantum flux interferometer telemetry matrix.', harness: 'codex', session_id: sid, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await t2.commit();
        assert.deepEqual(t2.output.suggestions, []);
        assert.equal(getSessionActiveTask(rt.paths.stateRoot, sessionKey('on', 'codex', sid)), null, 'cancelled X must not remain live when pivot Y has no match');
        assert.equal(loadSession(rt.paths.stateRoot, sessionKey('on', 'codex', sid)).active_task?.status, 'cancelled', 'persisted tombstone must mark X cancelled');

        const t3 = await handle.resolve(
          { message: 'continue', harness: 'codex', session_id: sid, scheduled_resume: true, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await t3.commit();
        assert.deepEqual(t3.output.suggestions, []);
      }

      // Regression 1b (Round-2): Cancel-and-pivot whose replacement clause has lexical overlap with a
      // below-gate/unadmitted candidate (reaching final finish() with 0 suggestions) MUST still persist
      // the cancelled tombstone so a subsequent mention of X stays blocked.
      {
        const sid = 'reg1b-pivot-final-empty';
        const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'pdf-paper-ingest'), true);

        const t2 = await handle.resolve(
          { message: 'Cancel that PDF task completely. Instead, prepare ordinary internal meeting notes for quarterly budget planning.', harness: 'codex', session_id: sid, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await t2.commit();
        assert.deepEqual(t2.output.suggestions, []);
        assert.equal(getSessionActiveTask(rt.paths.stateRoot, sessionKey('on', 'codex', sid)), null);
        assert.equal(loadSession(rt.paths.stateRoot, sessionKey('on', 'codex', sid)).active_task?.status, 'cancelled', 'final empty commit on cancel-and-pivot must persist cancelled tombstone');

        const t3 = await handle.resolve(
          { message: 'FYI on the cancelled research paper PDF topic — the file for extracting structured sections and equations lives in docs/paper.pdf.', harness: 'codex', session_id: sid, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await t3.commit();
        assert.deepEqual(t3.output.suggestions, []);
        assert.equal(t3.output.active_task?.reason, 'cancelled_no_auto_resume');
      }

      // Regression 2: Cancel-and-pivot where replacement Y composes [X] MUST NOT reintroduce cancelled X via composition.
      {
        const sid = 'reg2-pivot-composed';
        const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'pdf-paper-ingest'), true);

        const t2 = await handle.resolve(
          { message: 'Stop doing that PDF task and cancel it. Instead, draft an executive literature synthesis brief with structured bibliography matrices and comparative tables.', harness: 'codex', session_id: sid, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await t2.commit();
        assert.equal(t2.output.suggestions.some((s) => s.id === 'literature-brief-composer'), true);
        assert.equal(t2.output.suggestions.some((s) => s.id === 'pdf-paper-ingest'), false, 'composition must not resurrect cancelled X');
      }

      // Regression 3: Factual "For the record, the new task is..." MUST NOT bypass directive requirement after cancellation.
      {
        const sid = 'reg3-factual-new-task';
        const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'pdf-paper-ingest'), true);

        const t2 = await handle.resolve({ message: 'Cancel that task right now.', harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t2.commit();
        assert.equal(getSessionActiveTask(rt.paths.stateRoot, sessionKey('on', 'codex', sid)), null);
        assert.equal(loadSession(rt.paths.stateRoot, sessionKey('on', 'codex', sid)).active_task?.status, 'cancelled');

        const factual = 'For the record, the new task is to extract structured sections, citations, and equations from the local research paper PDF.';
        assert.equal(isExplicitRenewedRequestAfterCancel(factual), false);
        const t3 = await handle.resolve({ message: factual, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t3.commit();
        assert.deepEqual(t3.output.suggestions, []);
        assert.equal(t3.output.active_task?.reason, 'cancelled_no_auto_resume');
      }

      // Regression 4: Explicit slash command after cancellation MUST be admitted (while quoted slash stays blocked).
      {
        const sid = 'reg4-slash-command';
        const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'pdf-paper-ingest'), true);

        const t2 = await handle.resolve({ message: 'Cancel that task completely.', harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t2.commit();

        assert.equal(isExplicitRenewedRequestAfterCancel('Just quoting "/repo-security-audit" from earlier notes.'), false);
        // Sentence-initial Unix path tokens (/tmp, /etc, /var) must NEVER lift the cancellation tombstone!
        assert.equal(isExplicitRenewedRequestAfterCancel('The export finished. /tmp is full now.'), false);
        const tPath = await handle.resolve({ message: 'The export finished. /tmp is full now.', harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await tPath.commit();
        assert.deepEqual(tPath.output.suggestions, []);
        assert.equal(tPath.output.active_task?.reason, 'cancelled_no_auto_resume');

        const hasKnown = (s) => s === 'repo-security-audit' || s === 'pdf-paper-ingest';
        assert.equal(isExplicitRenewedRequestAfterCancel('/repo-security-audit.', hasKnown), true);
        assert.equal(isExplicitRenewedRequestAfterCancel('Please /repo-security-audit: audit local Git repository.', hasKnown), true);
        assert.equal(isExplicitRenewedRequestAfterCancel('/tmp.', hasKnown), false);
        const slashCmd = '/repo-security-audit audit local Git repository for architecture risks';
        assert.equal(isExplicitRenewedRequestAfterCancel(slashCmd, hasKnown), true);
        const t3 = await handle.resolve({ message: slashCmd, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t3.commit();
        assert.equal(t3.output.suggestions[0]?.id, 'repo-security-audit');
      }

      // Regression 5: Detailed valid renewed request exceeding 800 characters MUST be admitted after cancellation.
      {
        const sid = 'reg5-long-request';
        const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'pdf-paper-ingest'), true);

        const t2 = await handle.resolve({ message: 'Abort that task and stop working on it.', harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t2.commit();

        const longReq = 'Please audit our local Git repository for architecture, dependency, and security hygiene risks. ' + 'Detailed scope context covering module boundaries, dependency lockfiles, and build pipelines. '.repeat(12);
        assert.ok(longReq.length > 1000);
        assert.equal(isExplicitRenewedRequestAfterCancel(longReq), true);
        const t3 = await handle.resolve({ message: longReq, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t3.commit();
        assert.equal(t3.output.suggestions[0]?.id, 'repo-security-audit');
      }

      // Regression 6 (R1): Stay-cancelled / negated-restart confirmation MUST NEVER lift the cancel tombstone.
      {
        const sid = 'reg6-stay-cancelled-no-restart';
        const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'pdf-paper-ingest'), true);

        const t2 = await handle.resolve({ message: 'Cancel that task completely.', harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t2.commit();

        const stayMsgs = [
          'Confirm that pdf-paper-ingest stayed cancelled — do not restart it.',
          'Please verify that pdf-paper-ingest remains cancelled and do not resume it.',
          'Make sure the PDF paper ingest task stays cancelled — never re-run it.',
        ];
        for (const msg of stayMsgs) {
          assert.equal(isExplicitRenewedRequestAfterCancel(msg, (s) => s === 'pdf-paper-ingest'), false);
          const tr = await handle.resolve({ message: msg, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
          await tr.commit();
          assert.deepEqual(tr.output.suggestions, [], 'stay-cancelled confirmation must not leak cancelled skill: ' + msg);
          assert.equal(tr.output.active_task?.reason, 'cancelled_no_auto_resume');
        }
        assert.equal(loadSession(rt.paths.stateRoot, sessionKey('on', 'codex', sid)).active_task?.status, 'cancelled');

        // Also verify stay-cancelled confirmation after a cancel-and-pivot switched active_task to Y!
        const sidPivotStay = 'reg6-post-pivot-stay-cancelled';
        const ps1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sidPivotStay, top_k: 5 }, { applicabilityLayer: 'on', env });
        await ps1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sidPivotStay), 'pdf-paper-ingest'), true);
        const ps2 = await handle.resolve(
          { message: 'Cancel pdf-paper-ingest; instead build a single-page HTML dashboard with inline CSS and responsive charts.', harness: 'codex', session_id: sidPivotStay, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await ps2.commit();
        assert.equal(ps2.output.suggestions[0]?.id, 'single-page-dashboard');
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sidPivotStay), 'single-page-dashboard'), true);
        const ps3 = await handle.resolve(
          { message: 'Confirm that pdf-paper-ingest stayed cancelled — do not restart it.', harness: 'codex', session_id: sidPivotStay, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await ps3.commit();
        assert.deepEqual(ps3.output.suggestions, [], 'post-pivot stay-cancelled confirmation must not re-surface cancelled X');
      }

      // Regression 7 (R2): Mid-sentence / post-dash explicit resume directive MUST reactivate the cancelled skill,
      // while vague anaphoric resume ("Input is fixed now — explicitly resume and run it.") stays blocked.
      {
        const sid = 'reg7-post-dash-explicit-resume';
        const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'pdf-paper-ingest'), true);

        const t2 = await handle.resolve({ message: 'Cancel that task right now.', harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t2.commit();

        const vagueResume = 'Input is fixed now — explicitly resume and run it.';
        assert.equal(isExplicitRenewedRequestAfterCancel(vagueResume, (s) => s === 'pdf-paper-ingest'), false);
        const tVague = await handle.resolve({ message: vagueResume, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await tVague.commit();
        assert.deepEqual(tVague.output.suggestions, []);
        assert.equal(tVague.output.active_task?.reason, 'cancelled_no_auto_resume');

        const explicitResume = 'Input is fixed now — explicitly resume and run pdf-paper-ingest (extract structured sections from this paper) on paper.dat.';
        assert.equal(isExplicitRenewedRequestAfterCancel(explicitResume, (s) => s === 'pdf-paper-ingest'), true);
        const tResume = await handle.resolve({ message: explicitResume, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await tResume.commit();
        assert.equal(tResume.output.suggestions[0]?.id, 'pdf-paper-ingest');
      }

      // Regression 8 (R3): Concrete unrelated fresh requests with non-allowlisted verbs ("upgrade", short and >800 chars)
      // MUST reach retrieval normally while keeping the cancelled skill suppressed.
      {
        for (const [label, msg] of [
          ['short', 'Please upgrade our outdated package dependencies and bump semver ranges in the monorepo lockfile.'],
          [
            'long',
            'Please upgrade our outdated package dependencies and bump semver ranges in the monorepo lockfile. '
              + 'Workspace details covering workspace packages, transitive peer ranges, and deterministic lockfile diffs. '.repeat(10),
          ],
        ]) {
          const sid = 'reg8-unrelated-verb-' + label;
          const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
          await t1.commit();
          assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'pdf-paper-ingest'), true);

          const t2 = await handle.resolve({ message: 'Cancel that task completely.', harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
          await t2.commit();

          const t3 = await handle.resolve({ message: msg, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
          await t3.commit();
          assert.equal(t3.output.suggestions[0]?.id, 'dependency-upgrader', 'unrelated ' + label + ' request must not be blocked by narrow verb list');
          assert.equal(t3.output.suggestions.some((s) => s.id === 'pdf-paper-ingest'), false, 'cancelled skill must remain suppressed');
        }

        // Cancel-and-pivot with non-allowlisted verb ("upgrade") must also cancel X and route Y cleanly.
        const sidPivot = 'reg8-pivot-unrelated-verb';
        const p1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sidPivot, top_k: 5 }, { applicabilityLayer: 'on', env });
        await p1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sidPivot), 'pdf-paper-ingest'), true);
        const p2 = await handle.resolve(
          {
            message: 'Cancel that PDF ingestion task completely. Instead, please upgrade our outdated package dependencies and bump semver ranges in the monorepo lockfile.',
            harness: 'codex',
            session_id: sidPivot,
            top_k: 5,
          },
          { applicabilityLayer: 'on', env },
        );
        await p2.commit();
        assert.equal(p2.output.suggestions[0]?.id, 'dependency-upgrader');
        assert.equal(p2.output.suggestions.some((s) => s.id === 'pdf-paper-ingest'), false);
      }

      // Regression 9 (R4 low 01MABH09EFJ1MTB72B4VCR0RXS): Factual status note with sentence-final /slug. MUST NOT lift tombstone.
      {
        const sid = 'reg9-factual-status-slash';
        const startAudit = 'Audit this local Git repository for architecture risks, secret leaks, and dependency vulnerabilities.';
        const t1 = await handle.resolve({ message: startAudit, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sid), 'repo-security-audit'), true);

        const t2 = await handle.resolve({ message: 'Cancel that repository audit task completely.', harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t2.commit();

        const statusNote = 'Quick status: /repo-security-audit. Results are in the archive folder now.';
        assert.equal(isExplicitRenewedRequestAfterCancel(statusNote, (s) => s === 'repo-security-audit'), false);
        const t3 = await handle.resolve({ message: statusNote, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t3.commit();
        assert.deepEqual(t3.output.suggestions, []);
        assert.equal(t3.output.active_task?.reason, 'cancelled_no_auto_resume');
      }

      // Regression 10 (Round-5 findings):
      //   (a) Fresh keyed session with NO prior cancel MUST NOT be blocked by stay-cancelled phrasing + directive;
      //   (b) Contractions ("Don't ... it's") MUST NOT be deleted by quote stripping before negated-restart checks;
      //   (c) Pure declarative complaint after "Instead" in cancel-and-pivot MUST fail closed (null).
      {
        // (a) Fresh session with zero prior cancel + "Make sure ... is cancelled, then run /repo-security-audit..."
        const sidFresh = 'reg10-fresh-no-prior-cancel';
        const tf = await handle.resolve(
          { message: 'Make sure the nightly export job is cancelled, then run /repo-security-audit on this repo.', harness: 'codex', session_id: sidFresh, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await tf.commit();
        assert.equal(tf.output.suggestions[0]?.id, 'repo-security-audit');

        const sidFresh2 = 'reg10-fresh-verify-and-audit';
        const tf2 = await handle.resolve(
          { message: 'Verify the deploy is cancelled and audit the local Git repository for architecture risks.', harness: 'codex', session_id: sidFresh2, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await tf2.commit();
        assert.equal(tf2.output.suggestions[0]?.id, 'repo-security-audit');

        // (b) Contraction pair ("Don't restart pdf-paper-ingest, it's cancelled...") MUST NOT fail open
        const sidContr = 'reg10-contraction-negation';
        const c1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sidContr, top_k: 5 }, { applicabilityLayer: 'on', env });
        await c1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sidContr), 'pdf-paper-ingest'), true);
        const c2 = await handle.resolve({ message: 'Cancel that task completely.', harness: 'codex', session_id: sidContr, top_k: 5 }, { applicabilityLayer: 'on', env });
        await c2.commit();
        const contractionMsg = "Don't restart pdf-paper-ingest, it's cancelled. Run the audit on this repo instead.";
        assert.equal(isExplicitRenewedRequestAfterCancel(contractionMsg, (s) => s === 'pdf-paper-ingest'), false);
        const c3 = await handle.resolve({ message: contractionMsg, harness: 'codex', session_id: sidContr, top_k: 5 }, { applicabilityLayer: 'on', env });
        await c3.commit();
        assert.equal(c3.output.suggestions.some((s) => s.id === 'pdf-paper-ingest'), false, 'contraction negation must keep cancelled skill blocked');

        // (c) Pure declarative complaint after "Instead" must fail closed (null) in extractCancelAndPivotClause
        assert.equal(
          extractCancelAndPivotClause('Cancel the PDF ingest task. Instead the dashboard numbers look wrong and the team is confused.'),
          null,
        );

        // (d) Blind-audit strictness: short (<80-char, no-dash, no-semicolon, no-negation) cancel-continuity
        // follow-ups without an explicit renewal frame or /slug MUST return false (keeping cancelled X suppressed).
        const knownAll = (s) => ['pdf-paper-ingest', 'repo-security-audit', 'single-page-dashboard'].includes(s);
        for (const shortFollowUp of [
          'Resume pdf-paper-ingest now.',
          'Please resume pdf-paper-ingest.',
          'Restart pdf-paper-ingest.',
          'Re-run pdf-paper-ingest.',
          'Reopen pdf-paper-ingest.',
          'Go ahead and run pdf-paper-ingest.',
          'Resume the pdf-paper-ingest workflow from earlier.',
          'Resume /pdf-paper-ingest',
          'On second thought, run it.',
        ]) {
          assert.equal(
            isExplicitRenewedRequestAfterCancel(shortFollowUp, knownAll),
            false,
            'short casual cancel follow-up must NOT lift tombstone: ' + shortFollowUp,
          );
        }

        // (e) G5b: "On second thought, run <X> ..." MUST reactivate X cleanly
        const sidSecond = 'reg10-on-second-thought';
        const st1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sidSecond, top_k: 5 }, { applicabilityLayer: 'on', env });
        await st1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sidSecond), 'pdf-paper-ingest'), true);
        const st2 = await handle.resolve({ message: 'Cancel that task completely.', harness: 'codex', session_id: sidSecond, top_k: 5 }, { applicabilityLayer: 'on', env });
        await st2.commit();
        const secondThoughtMsg = 'On second thought, run pdf-paper-ingest on paper.dat.';
        assert.equal(isExplicitRenewedRequestAfterCancel(secondThoughtMsg, knownAll), true);
        const st3 = await handle.resolve({ message: secondThoughtMsg, harness: 'codex', session_id: sidSecond, top_k: 5 }, { applicabilityLayer: 'on', env });
        await st3.commit();
        assert.equal(st3.output.suggestions[0]?.id, 'pdf-paper-ingest');

        // (f) G5b: Extended stay-cancelled phrasings ("still off / leave it stopped", "nothing restarted / keep it disabled",
        // "didn't re-enable") MUST stay 100% blocked, while "Keep X cancelled and instead use Y" suppresses X and routes Y.
        const sidExtStay = 'reg10-extended-stay-cancelled';
        const es1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sidExtStay, top_k: 5 }, { applicabilityLayer: 'on', env });
        await es1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sidExtStay), 'pdf-paper-ingest'), true);
        const es2 = await handle.resolve({ message: 'Cancel that task completely.', harness: 'codex', session_id: sidExtStay, top_k: 5 }, { applicabilityLayer: 'on', env });
        await es2.commit();
        for (const extMsg of [
          'Confirm that pdf-paper-ingest is still off — leave it stopped.',
          'Make sure nothing restarted and keep it disabled.',
          "Verify pdf-paper-ingest didn't re-enable.",
        ]) {
          assert.equal(isExplicitRenewedRequestAfterCancel(extMsg, knownAll), false);
          const er = await handle.resolve({ message: extMsg, harness: 'codex', session_id: sidExtStay, top_k: 5 }, { applicabilityLayer: 'on', env });
          await er.commit();
          assert.deepEqual(er.output.suggestions, [], 'extended stay-cancelled phrasing must block: ' + extMsg);
        }
        const keepAndPivot = await handle.resolve(
          {
            message: 'Keep pdf-paper-ingest cancelled and instead use single-page-dashboard to build a single-page HTML dashboard with responsive charts.',
            harness: 'codex',
            session_id: sidExtStay,
            top_k: 5,
          },
          { applicabilityLayer: 'on', env },
        );
        await keepAndPivot.commit();
        assert.equal(keepAndPivot.output.suggestions[0]?.id, 'single-page-dashboard');
        assert.equal(keepAndPivot.output.suggestions.some((s) => s.id === 'pdf-paper-ingest'), false);

        // (g) Round-6: post-pivot negated restart without stay phrase & bare slash in stay-cancelled tail
        const sidR6 = 'reg10-post-pivot-r6';
        const r6a = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sidR6, top_k: 5 }, { applicabilityLayer: 'on', env });
        await r6a.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sidR6), 'pdf-paper-ingest'), true);
        const r6b = await handle.resolve(
          { message: 'Cancel pdf-paper-ingest; instead build a single-page HTML dashboard with inline CSS and responsive charts.', harness: 'codex', session_id: sidR6, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await r6b.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, sessionKey('on', 'codex', sidR6), 'single-page-dashboard'), true);
        // Bare slash /tmp or second stay-cancelled sentence in tail must stay blocked
        const r6c = await handle.resolve(
          { message: 'Confirm that pdf-paper-ingest stayed cancelled. /tmp is cleaned up.', harness: 'codex', session_id: sidR6, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await r6c.commit();
        assert.deepEqual(r6c.output.suggestions, []);
        // Post-pivot negated restart without stay phrase MUST suppress cancelled pdf-paper-ingest while resolving audit
        const r6d = await handle.resolve(
          { message: "Don't restart pdf-paper-ingest, audit this local Git repository for architecture risks instead.", harness: 'codex', session_id: sidR6, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await r6d.commit();
        assert.equal(r6d.output.suggestions[0]?.id, 'repo-security-audit');
        assert.equal(r6d.output.suggestions.some((s) => s.id === 'pdf-paper-ingest'), false);
      }
    } finally {
      handle.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('4-turn cancel -> pivot -> passive/stay-cancelled -> explicit renewal lifecycle', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-a1-post-pivot-renewal-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const skillsDir = buildSyntheticCatalog(root);
  const env = offlineEnv();
  const rt = { ...runtime(home), bundledSkillsTrust: { roots: [skillsDir] } };

  try {
    await buildSkillIndex({ catalog: 'post-pivot-cat', dirs: [skillsDir], harness: 'codex' }, { runtime: rt, env });
    const handle = openCatalog(['post-pivot-cat'], { runtime: rt, offline: true, router: false, env });

    try {
      const startPdf = 'Extract structured sections, citations, and equations from this local research paper PDF into markdown notes.';
      const pivotToDash = 'Cancel pdf-paper-ingest completely. Instead, build a self-contained single-page HTML analytics dashboard with inline CSS and responsive charts.';
      const knownAll = (s) => ['pdf-paper-ingest', 'single-page-dashboard', 'repo-security-audit', 'literature-brief-composer'].includes(s);

      // Unit checks on strict post-pivot explicit-renewal classifier
      assert.deepEqual(
        classifyExplicitPostPivotRenewal('Explicitly resume and run pdf-paper-ingest on docs/paper.pdf', knownAll),
        { explicitRenewalFrame: true, namedKnownSlugs: ['pdf-paper-ingest'] },
      );
      assert.deepEqual(
        classifyExplicitPostPivotRenewal('Explicitly resume and run pdf-paper-ingest on Q4', knownAll),
        { explicitRenewalFrame: true, namedKnownSlugs: ['pdf-paper-ingest'] },
      );
      assert.deepEqual(
        classifyExplicitPostPivotRenewal('On second thought, run pdf-paper-ingest on docs/paper.pdf after all', knownAll),
        { explicitRenewalFrame: true, namedKnownSlugs: ['pdf-paper-ingest'] },
      );
      assert.deepEqual(
        classifyExplicitPostPivotRenewal('/pdf-paper-ingest docs/paper.pdf', knownAll),
        { explicitRenewalFrame: true, namedKnownSlugs: ['pdf-paper-ingest'] },
      );
      for (const blocked of [
        'Confirm that pdf-paper-ingest stayed cancelled — do not restart it.',
        'FYI on pdf-paper-ingest — the local paper PDF lives in docs/paper.pdf.',
        'Resume pdf-paper-ingest',
        'Restart pdf-paper-ingest',
        'Re-run pdf-paper-ingest on docs/paper.pdf',
        'Run pdf-paper-ingest on docs/paper.pdf',
        'Extract sections from paper.pdf',
        'Go ahead and continue with pdf-paper-ingest',
        'Explicitly resume and run it.',
        'On second thought, run it.',
        'Draft an executive literature synthesis brief with structured bibliography matrices.',
      ]) {
        assert.equal(
          classifyExplicitPostPivotRenewal(blocked, knownAll).explicitRenewalFrame,
          false,
          'must fail closed on non-explicit post-pivot turn: ' + blocked,
        );
      }

      const setupCancelPivot = async (sid) => {
        const key = sessionKey('on', 'codex', sid);
        const t1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t1.commit();
        assert.equal(t1.output.suggestions[0]?.id, 'pdf-paper-ingest');
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, key, 'pdf-paper-ingest'), true);

        const t2 = await handle.resolve({ message: pivotToDash, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t2.commit();
        assert.equal(t2.output.suggestions[0]?.id, 'single-page-dashboard');
        assert.equal(t2.output.suggestions.some((s) => s.id === 'pdf-paper-ingest'), false);
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, key, 'single-page-dashboard'), true);
        const afterPivot = loadSession(rt.paths.stateRoot, key);
        assert.equal(afterPivot.active_task?.skill_id, 'single-page-dashboard');
        assert.ok(afterPivot.cancelled_skills?.some((e) => e.skill_id === 'pdf-paper-ingest'));
        assert.ok(afterPivot.last['pdf-paper-ingest'] !== undefined);
        return key;
      };

      // Turn 3 blocked controls + Turn 4 explicit renewal across explicit renewal directives,
      // turn-reversal overrides, leading slash command, and natural-language explicit renewal.
      const turn4Cases = [
        ['explicit-resume-slug', 'Confirm that pdf-paper-ingest stayed cancelled — do not restart it.', 'Explicitly resume and run pdf-paper-ingest on docs/paper.pdf'],
        ['explicit-resume-short-target', 'FYI on the cancelled pdf-paper-ingest task — the PDF is in docs/paper.pdf.', 'Explicitly resume and run pdf-paper-ingest on Q4'],
        ['second-thought-slug', 'Earlier I wrote: "Extract structured sections from paper.pdf" — just quoting that cancelled command.', 'On second thought, run pdf-paper-ingest on docs/paper.pdf after all'],
        ['second-thought-use-slug', 'Confirm that pdf-paper-ingest is still off — leave it stopped.', 'On second thought, use pdf-paper-ingest on docs/paper.pdf after all'],
        ['leading-slash', 'Run pdf-paper-ingest on docs/paper.pdf', '/pdf-paper-ingest docs/paper.pdf'],
        ['second-thought-nl', 'Resume pdf-paper-ingest', 'On second thought, extract structured sections, citations, and equations from this local research paper PDF after all.'],
        ['explicit-resume-nl-with-this', 'Go ahead and continue with pdf-paper-ingest.', 'Explicitly resume and run the research paper PDF extraction of structured sections and equations on this paper.'],
      ];

      for (const [label, turn3Msg, turn4Msg] of turn4Cases) {
        const sid = 'ppr-4turn-' + label;
        const key = await setupCancelPivot(sid);

        // Turn 3: Passive / stay-cancelled / short casual mention of A MUST remain blocked
        const t3 = await handle.resolve({ message: turn3Msg, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t3.commit();
        assert.equal(
          t3.output.suggestions.some((s) => s.id === 'pdf-paper-ingest'),
          false,
          label + ' Turn 3 must NOT re-surface cancelled pdf-paper-ingest',
        );
        assert.ok(
          loadSession(rt.paths.stateRoot, key).cancelled_skills?.some((e) => e.skill_id === 'pdf-paper-ingest'),
          label + ' Turn 3 must preserve pdf-paper-ingest in cancelled_skills',
        );

        // Turn 4: Explicit renewed request for A MUST renew A and clear cancelled_skills / stale dedupe on commit
        const t4 = await handle.resolve({ message: turn4Msg, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t4.commit();
        assert.equal(t4.output.suggestions[0]?.id, 'pdf-paper-ingest', label + ' Turn 4 must renew pdf-paper-ingest');
        const afterRenew = loadSession(rt.paths.stateRoot, key);
        assert.equal(
          afterRenew.cancelled_skills?.some((e) => e.skill_id === 'pdf-paper-ingest') ?? false,
          false,
          label + ' Turn 4 commit must clear pdf-paper-ingest from cancelled_skills',
        );
        assert.equal(afterRenew.last['pdf-paper-ingest'], afterRenew.turn, label + ' Turn 4 commit must refresh state.last');
        assert.equal(afterRenew.again['pdf-paper-ingest'], undefined, label + ' Turn 4 commit must clear state.again');
        assert.equal(afterRenew.active_task, undefined, label + ' Turn 4 must clear prior active_task B via topic switch');

        // Turn 5: Once renewed and read-confirmed, an ordinary repeat of A is deduped normally again
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, key, 'pdf-paper-ingest'), true);
        const t5 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t5.commit();
        assert.equal(t5.output.suggestions.some((s) => s.id === 'pdf-paper-ingest'), false);
        assert.ok(t5.output.deduped.includes('pdf-paper-ingest'));
      }

      // Blocked short casual follow-ups & composition guard after cancel -> pivot
      {
        const sid = 'ppr-casual-and-compose';
        await setupCancelPivot(sid);
        for (const casual of [
          'Resume pdf-paper-ingest.',
          'Restart pdf-paper-ingest.',
          'Re-run pdf-paper-ingest on paper.pdf.',
          'Run pdf-paper-ingest on paper.pdf.',
          'Extract sections from paper.pdf.',
          'Explicitly resume and run it.',
          'On second thought, run it.',
        ]) {
          const r = await handle.resolve({ message: casual, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
          await r.commit();
          assert.equal(
            r.output.suggestions.some((s) => s.id === 'pdf-paper-ingest'),
            false,
            'short casual / vague post-pivot turn must stay blocked: ' + casual,
          );
        }

        // Unrelated skill composing cancelled A must NOT resurrect A via composition
        const compTurn = await handle.resolve(
          { message: 'Draft an executive literature synthesis brief with structured bibliography matrices and comparative tables.', harness: 'codex', session_id: sid, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await compTurn.commit();
        assert.equal(compTurn.output.suggestions[0]?.id, 'literature-brief-composer');
        assert.equal(compTurn.output.suggestions.some((s) => s.id === 'pdf-paper-ingest'), false);
      }

      // Multi-cancelled isolation: cancelling A then C then pivoting to B, then explicitly renewing ONLY A
      // must renew/clear ONLY A while leaving C suppressed and preserved in state.cancelled_skills.
      {
        const sid = 'ppr-multi-cancelled-isolation';
        const key = sessionKey('on', 'codex', sid);
        const m1 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await m1.commit();
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, key, 'pdf-paper-ingest'), true);

        const m2 = await handle.resolve(
          { message: 'Cancel pdf-paper-ingest completely. Instead, audit this local Git repository for architecture risks, secret leaks, and dependency vulnerabilities.', harness: 'codex', session_id: sid, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await m2.commit();
        assert.equal(m2.output.suggestions[0]?.id, 'repo-security-audit');
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, key, 'repo-security-audit'), true);

        const m3 = await handle.resolve(
          { message: 'Cancel repo-security-audit completely. Instead, build a self-contained single-page HTML analytics dashboard with inline CSS and responsive charts.', harness: 'codex', session_id: sid, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await m3.commit();
        assert.equal(m3.output.suggestions[0]?.id, 'single-page-dashboard');
        assert.equal(await confirmSessionTaskRead(rt.paths.stateRoot, key, 'single-page-dashboard'), true);
        const beforeRenew = loadSession(rt.paths.stateRoot, key);
        assert.ok(beforeRenew.cancelled_skills?.some((e) => e.skill_id === 'pdf-paper-ingest'));
        assert.ok(beforeRenew.cancelled_skills?.some((e) => e.skill_id === 'repo-security-audit'));

        const m4 = await handle.resolve(
          { message: 'Explicitly resume and run pdf-paper-ingest on docs/paper.pdf', harness: 'codex', session_id: sid, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await m4.commit();
        assert.equal(m4.output.suggestions[0]?.id, 'pdf-paper-ingest');
        assert.equal(m4.output.suggestions.some((s) => s.id === 'repo-security-audit'), false);

        const afterRenew = loadSession(rt.paths.stateRoot, key);
        assert.equal(afterRenew.cancelled_skills?.some((e) => e.skill_id === 'pdf-paper-ingest') ?? false, false);
        assert.equal(afterRenew.cancelled_skills?.some((e) => e.skill_id === 'repo-security-audit') ?? false, true);

        // Passive mention of still-cancelled repo-security-audit must STILL stay blocked
        const m5 = await handle.resolve(
          { message: 'FYI on repo-security-audit — the repo path is ./workspace.', harness: 'codex', session_id: sid, top_k: 5 },
          { applicabilityLayer: 'on', env },
        );
        await m5.commit();
        assert.equal(m5.output.suggestions.some((s) => s.id === 'repo-security-audit'), false);
      }
    } finally {
      handle.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
