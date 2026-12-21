import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSkillIndex,
  confirmSessionTaskRead,
  extractCancelAndPivotClause,
  isExplicitRenewedRequestAfterCancel,
  openCatalog,
} from '../dist/resolver/index.js';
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
  ];
  for (const d of defs) {
    const dir = path.join(skillsDir, d.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${d.id}\ndescription: ${d.desc}\ntriggers:\n${d.triggers.map((t) => `  - ${t}`).join('\n')}\n---\n# ${d.name}\n\n${d.desc}\n`,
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
        confirmSessionTaskRead({ sessionId: sid, harness: 'codex', skillId: 'pdf-paper-ingest' }, { runtime: rt });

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
        confirmSessionTaskRead({ sessionId: sid, harness: 'codex', skillId: 'pdf-paper-ingest' }, { runtime: rt });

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
        confirmSessionTaskRead({ sessionId: sid, harness: 'codex', skillId: 'pdf-paper-ingest' }, { runtime: rt });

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
        confirmSessionTaskRead({ sessionId: sid, harness: 'codex', skillId: 'pdf-paper-ingest' }, { runtime: rt });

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
        confirmSessionTaskRead({ sessionId: sid, harness: 'codex', skillId: 'pdf-paper-ingest' }, { runtime: rt });

        const t2 = await handle.resolve({ message: startPdf, harness: 'codex', session_id: sid, top_k: 5 }, { applicabilityLayer: 'on', env });
        await t2.commit();
        assert.equal(t2.output.suggestions.some((s) => s.id === 'pdf-paper-ingest'), false);
        assert.ok(t2.output.deduped.includes('pdf-paper-ingest'));
      }
    } finally {
      handle.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
