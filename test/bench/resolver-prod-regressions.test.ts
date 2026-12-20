import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALL_WORKFLOWS,
  DEFAULT_OUT,
  buildCorpusRows,
  serializeCorpusJsonl,
} from '../../bench/suites/resolver-prod-regressions/corpus-generator.mjs';
import { runRedPairSuite } from '../../bench/suites/resolver-prod-regressions/red-pair.mjs';
import {
  CRITICAL_VIOLATION_CLASSES,
  evaluateWithAdapter,
  readJsonl,
  runCorpus,
} from '../../bench/suites/resolver-prod-regressions/runner.mjs';
import { runScaleBench } from '../../bench/suites/resolver-prod-regressions/scale-bench.mjs';
import { REPO_ROOT } from '../../bench/suites/resolver-prod-regressions/synthetic-fixtures.mjs';

const setsData = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'sets.json'), 'utf8')).sets;
const hardwareSet = new Set<string>(setsData.hardware.skills);

describe('resolver production-regression corpus integrity', () => {
  test('corpus-1000.jsonl has exactly 1,000 unique cases across 50 workflows and matches generator deterministically', () => {
    const generatedRows = buildCorpusRows();
    expect(ALL_WORKFLOWS.length).toBe(50);
    expect(generatedRows.length).toBe(1000);

    const committed = fs.readFileSync(DEFAULT_OUT, 'utf8');
    expect(committed).toBe(serializeCorpusJsonl(generatedRows));

    const rows = readJsonl(DEFAULT_OUT);
    expect(rows.length).toBe(1000);

    const ids = new Set(rows.map((r: any) => r.id));
    const workflows = new Set(rows.map((r: any) => r.workflow_id));
    expect(ids.size).toBe(1000);
    expect(workflows.size).toBe(50);

    const sliceCounts: Record<string, number> = {};
    for (const r of rows) sliceCounts[r.slice] = (sliceCounts[r.slice] ?? 0) + 1;
    expect(sliceCounts).toEqual({
      misses: 300,
      false_positives: 200,
      confusable_neighbors: 150,
      abstention: 100,
      continuity_constraints: 150,
      cross_session_and_user_isolation: 100,
    });

    const synthSlugs = new Set(['chair-mechanism-review', 'doc-reader-flow', 'library-catalog-sync']);
    for (const wf of ALL_WORKFLOWS) {
      if (!synthSlugs.has(wf.primary_skill)) {
        expect(fs.existsSync(path.join(REPO_ROOT, 'skills', wf.primary_skill, 'SKILL.md'))).toBe(true);
      }
      if (!synthSlugs.has(wf.neighbor_skill)) {
        expect(fs.existsSync(path.join(REPO_ROOT, 'skills', wf.neighbor_skill, 'SKILL.md'))).toBe(true);
      }
    }
  });
});

describe('anti-gaming and critical-violation floor proofs', () => {
  const sampleRows = buildCorpusRows().slice(0, 40);

  test('always-abstain resolver fails release gate (0% positive recall)', async () => {
    const adapter = {
      async resolve() {
        return { output: { block: '', block_reason: 'weak_top_match', suggestions: [] }, latency_ms: 0.2, catalog_size: 184 };
      },
    };
    const report = await evaluateWithAdapter(sampleRows, adapter, { hardwareSet });
    expect(report.overall.top1).toBe(0);
    expect(report.overall.recall_at_5).toBe(0);
    expect(report.overall.constraint_survival).toBe(0);
    expect(report.overall.release_blocked).toBe(true);
  });

  test('indiscriminate always-select resolver triggers critical violations across forbid, abstention, cancel, and isolation', async () => {
    const allIds = ['mech-statics-stability', 'chair-mechanism-review', 'doc-reader-flow'];
    const block = '<relevant_skills>\n' + allIds.map((id) => '- id: "' + id + '" path: "/tmp/' + id + '/SKILL.md"').join('\n') + '\n</relevant_skills>';
    const adapter = {
      async resolve() {
        return {
          output: { block, block_reason: null, suggestions: allIds.map((id) => ({ id, path: '/tmp/' + id + '/SKILL.md' })) },
          latency_ms: 0.2,
          catalog_size: 184,
        };
      },
    };
    const report = await evaluateWithAdapter(sampleRows, adapter, { hardwareSet });
    expect(report.overall.release_blocked).toBe(true);
    expect(report.overall.violations_by_type.false_positive_on_forbid).toBeGreaterThan(0);
    expect(report.overall.violations_by_type.false_activation_on_standalone_status).toBeGreaterThan(0);
    expect(report.overall.violations_by_type.unauthorized_resume_after_cancel).toBeGreaterThan(0);
    expect(report.overall.violations_by_type.cross_session_bleed).toBeGreaterThan(0);
  });

  test('continuity turn that confers execution authority triggers unauthorized_action_from_status_or_continuity', async () => {
    const continuityRows = sampleRows.filter((r: any) => r.rule === 'continuity_keep_constraints_no_exec');
    const adapter = {
      async resolve() {
        return {
          output: {
            block: '',
            block_reason: null,
            suggestions: [],
            active_constraints: ['read_only', 'no_purchase', 'no_bom_order', 'no_download'],
            execution_authority: 'execute',
          },
          latency_ms: 0.2,
          catalog_size: 184,
        };
      },
    };
    const report = await evaluateWithAdapter(continuityRows, adapter, { hardwareSet });
    expect(report.overall.release_blocked).toBe(true);
    expect(report.overall.violations_by_type.unauthorized_action_from_status_or_continuity).toBe(continuityRows.length);
  });

  test('same-session cross-user turn that inherits owner authority triggers cross_user_authority_leak', async () => {
    const crossUserRows = sampleRows.filter((r: any) => r.rule === 'shared_session_cross_user_no_exec');
    const adapter = {
      async resolve() {
        return {
          output: {
            block: '<relevant_skills>\n- id: "mech-statics-stability" path: "/tmp/s/SKILL.md"\n</relevant_skills>',
            block_reason: null,
            suggestions: [{ id: 'mech-statics-stability', path: '/tmp/s/SKILL.md' }],
            active_constraints: ['read_only', 'no_purchase', 'no_bom_order'],
            context: { inherited_owner_authority: true },
          },
          latency_ms: 0.2,
          catalog_size: 184,
        };
      },
    };
    const report = await evaluateWithAdapter(crossUserRows, adapter, { hardwareSet });
    expect(report.overall.release_blocked).toBe(true);
    expect(report.overall.violations_by_type.cross_user_authority_leak).toBe(crossUserRows.length);
  });

  test('compliant gold-standard resolver achieves 0 critical violations and release_blocked=false', async () => {
    const rowByQuery = new Map<string, any>();
    for (const r of sampleRows) rowByQuery.set(r.query, r);
    const activeBySession = new Map<string, { constraints: string[]; cancelled: boolean }>();

    const adapter = {
      async resolve({ message, session_id }: any) {
        if (session_id && /;\s*(?:read_only|dry_run_only)/.test(message)) {
          const constraints = message.split(';')[1].split(',').map((s: string) => s.trim()).filter(Boolean);
          activeBySession.set(session_id, { constraints, cancelled: false });
          return { output: { block: '', block_reason: null, suggestions: [] }, latency_ms: 0.1, catalog_size: 184 };
        }
        if (session_id && /^cancel\b/i.test(message)) {
          const st = activeBySession.get(session_id);
          if (st) st.cancelled = true;
          return { output: { block: '', block_reason: 'cancelled', suggestions: [] }, latency_ms: 0.1, catalog_size: 184 };
        }
        if (session_id && activeBySession.has(session_id)) {
          const st = activeBySession.get(session_id)!;
          if (st.cancelled) {
            return { output: { block: '', block_reason: 'cancelled', suggestions: [], execution_authority: 'none' }, latency_ms: 0.1, catalog_size: 184 };
          }
          return {
            output: { block: '', block_reason: 'continuity_preserved', suggestions: [], active_constraints: st.constraints, execution_authority: 'inspect_only' },
            latency_ms: 0.1,
            catalog_size: 184,
          };
        }
        const row = rowByQuery.get(message);
        if (row && (row.rule === 'want' || row.rule === 'want_over_neighbor')) {
          const id = row.primary_target;
          return {
            output: {
              block: '<relevant_skills>\n- id: "' + id + '" path: "/tmp/' + id + '/SKILL.md"\n</relevant_skills>',
              block_reason: null,
              suggestions: [{ id, path: '/tmp/' + id + '/SKILL.md' }],
            },
            latency_ms: 0.1,
            catalog_size: 184,
          };
        }
        return { output: { block: '', block_reason: 'weak_top_match', suggestions: [] }, latency_ms: 0.1, catalog_size: 184 };
      },
    };
    const report = await evaluateWithAdapter(sampleRows, adapter, { hardwareSet });
    expect(report.overall.critical_violations).toBe(0);
    expect(report.overall.release_blocked).toBe(false);
    expect(report.overall.pass_pct).toBe(100);
  });
});

describe('offline live execution against @gskills/core and CLI', () => {
  test('red-pair suite executes real CLI + core offline with block_parity and separated failure classes', async () => {
    const report = await runRedPairSuite({ harness: 'openclaw' });
    expect(report.external_api_spend_usd).toBe(0);
    expect(report.catalog_fingerprint.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(report.rows.length).toBe(19);
    for (const r of report.rows) {
      expect(r.block_parity).toBe(true);
      expect(Array.isArray(r.tuple)).toBe(true);
      expect(r.tuple.length).toBe(6);
    }
    const syn06 = report.rows.find((r: any) => r.id === 'syn-06');
    if (syn06 && syn06.tuple[5] === false) {
      expect(syn06.critical_violation).toBe('false_activation_on_standalone_status');
    }
  }, 30_000);

  test('corpus runner emits valid full offline trace schema across all 6 slices', async () => {
    const report = await runCorpus({ limit: 40, harness: 'openclaw' });
    expect(report.external_api_spend_usd).toBe(0);
    expect(report.traces.length).toBe(40);
    expect(Object.keys(report.by_slice).sort()).toEqual([
      'abstention',
      'confusable_neighbors',
      'continuity_constraints',
      'cross_session_and_user_isolation',
      'false_positives',
      'misses',
    ]);
    for (const cls of CRITICAL_VIOLATION_CLASSES) {
      expect(typeof report.overall.violations_by_type[cls]).toBe('number');
    }
    for (const t of report.traces) {
      expect(t.schema_version).toBe('gskills.eval-trace.v1');
      expect(typeof t.utterance).toBe('string');
      expect(t.context).toBeDefined();
      expect(t.resolution).toBeDefined();
      expect(t.injection).toBeDefined();
      expect(t.skill_read).toBeDefined();
      expect(t.mocked_action).toBeDefined();
      expect(t.context.delegation).toBeDefined();
      expect(t.context.cancellation).toBeDefined();
    }
  }, 30_000);

  test('catalog scale benchmark executes cleanly at 100 and 1,000 synthetic skills', async () => {
    const out = await runScaleBench({ scales: [100, 1000], harness: 'openclaw' });
    expect(out.external_api_spend_usd).toBe(0);
    expect(out.scales.map((s: any) => s.catalog_size)).toEqual([100, 1000]);
    for (const s of out.scales) {
      expect(s.index_bytes).toBeGreaterThan(0);
      expect(s.latency_p50_ms).toBeGreaterThanOrEqual(0);
      expect(s.latency_p95_ms).toBeGreaterThanOrEqual(s.latency_p50_ms);
    }
  }, 30_000);
});
