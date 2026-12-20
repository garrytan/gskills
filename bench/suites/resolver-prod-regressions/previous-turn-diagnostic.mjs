#!/usr/bin/env node
// Synthetic offline diagnostic probing @gskills/core's previous_user_message fallback branch
// (resolve.ts: !negatedAll && ranks.every(r => r.idfSum === 0) && !hasNgramQualifying(ranks)).
//
// Compares resolveSkills({ message }) vs resolveSkills({ message, previous_user_message })
// across three controlled synthetic categories (100% offline, $0.00 external spend):
//   (a) Status follow-up carrying an irrelevant high-IDF device/tool token
//   (b) Truly tokenless/stopword/OOV follow-up vs ack vs natural-language anaphoric follow-up
//   (c) True topic change
//
// Usage:
//   node bench/suites/resolver-prod-regressions/previous-turn-diagnostic.mjs [--harness openclaw|codex] [--json]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSkillIndex, resolveSkills } from '../../../lib/core/resolver.js';
import {
  REPO_ROOT,
  materializeSyntheticSkills,
  offlineEnv,
  parseBlockIds,
} from './synthetic-fixtures.mjs';

const PUBLIC_SKILLS_DIR = path.join(REPO_ROOT, 'skills');
import { computeCatalogFingerprint } from './red-pair.mjs';

export const DIAGNOSTIC_ANTECEDENTS = {
  public_engineering: 'wall shelf bracket reaction forces at the screws',
  synthetic_reader: 'Open reader-portal.example.test on aside to inspect chapter 4',
};

export const DIAGNOSTIC_CASES = [
  // (a) Status follow-up with an irrelevant high-IDF device/tool token
  {
    id: 'a-01',
    category: 'a_irrelevant_high_idf_token',
    antecedent_key: 'public_engineering',
    message: 'is it still running on host-alpha via aside?',
    note: 'Contains high-IDF catalog tool token "aside" -> suppresses previous_user_message fallback and hijacks routing.',
  },
  {
    id: 'a-02',
    category: 'a_irrelevant_high_idf_token',
    antecedent_key: 'public_engineering',
    message: 'did that finish on host-alpha via typst?',
    note: 'Contains high-IDF catalog tool token "typst" -> suppresses previous_user_message fallback and hijacks routing.',
  },
  {
    id: 'a-03',
    category: 'a_irrelevant_high_idf_token',
    antecedent_key: 'synthetic_reader',
    message: 'is it running on workstation-z9 right now?',
    note: 'Contains indexed everyday status words ("running", "right", "now") -> idfSum > 0 suppresses fallback into weak_top_match.',
  },
  // (b) Truly tokenless/OOV/stopword follow-ups vs ack vs ordinary natural-language anaphoric follow-ups
  {
    id: 'b-01',
    category: 'b_tokenless_followup',
    antecedent_key: 'public_engineering',
    message: 'is it on?',
    note: 'Stopword-only status question (idfSum === 0 && !hasNgramQualifying) -> previous_user_message fallback fires.',
  },
  {
    id: 'b-02',
    category: 'b_tokenless_followup',
    antecedent_key: 'synthetic_reader',
    message: 'is it on?',
    note: 'Stopword-only status question against synthetic reader antecedent -> previous_user_message fallback fires.',
  },
  {
    id: 'b-03',
    category: 'b_tokenless_followup',
    antecedent_key: 'public_engineering',
    message: 'yep uhhuh hmm',
    note: 'OOV-only tokens (idfSum === 0 && !hasNgramQualifying) -> previous_user_message fallback fires.',
  },
  {
    id: 'b-04',
    category: 'b_tokenless_followup',
    antecedent_key: 'public_engineering',
    message: '???',
    note: 'Punctuation-only message (idfSum === 0 && !hasNgramQualifying) -> previous_user_message fallback fires.',
  },
  {
    id: 'b-05',
    category: 'b_ack_short_circuit',
    antecedent_key: 'public_engineering',
    message: 'ok',
    note: 'Pure ack short-circuits before previous_user_message fallback (block_reason: ack).',
  },
  {
    id: 'b-06',
    category: 'b_natural_anaphoric_followup',
    antecedent_key: 'public_engineering',
    message: 'is it done yet?',
    note: 'Natural-language status follow-up contains catalog-indexed common words -> idfSum > 0 skips fallback (weak_top_match).',
  },
  {
    id: 'b-07',
    category: 'b_natural_anaphoric_followup',
    antecedent_key: 'public_engineering',
    message: 'go ahead',
    note: 'Short imperative follow-up contains catalog-indexed common words -> idfSum > 0 skips fallback (weak_top_match).',
  },
  {
    id: 'b-08',
    category: 'b_natural_anaphoric_followup',
    antecedent_key: 'synthetic_reader',
    message: 'download it now',
    note: 'Anaphoric imperative follow-up contains catalog-indexed words -> idfSum > 0 skips fallback (weak_top_match).',
  },
  // (c) True topic change
  {
    id: 'c-01',
    category: 'c_true_topic_change',
    antecedent_key: 'public_engineering',
    message: 'make a scannable qr code PNG for https://events.example.org/checkin',
    note: 'Explicit new task resolves to new topic (qr-code) without bleeding antecedent.',
  },
  {
    id: 'c-02',
    category: 'c_true_topic_change',
    antecedent_key: 'synthetic_reader',
    message: 'sync my library catalog',
    note: 'Explicit new task resolves to new topic (library-catalog-sync) without bleeding antecedent.',
  },
];

function classifyBranch(withoutPrev, withPrev, fallbackFired) {
  if (withPrev.block_reason === 'ack' && withoutPrev.block_reason === 'ack') {
    return 'ack_short_circuit';
  }
  if (fallbackFired) {
    return 'previous_user_message_fallback';
  }
  if (withPrev.ids.length > 0) {
    return 'current_turn_lexical_hit';
  }
  if (withPrev.block_reason === 'weak_top_match') {
    return 'current_turn_weak_top_match';
  }
  return 'current_turn_no_match';
}

export async function runPreviousTurnDiagnostic({ harness = 'openclaw' } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-prev-diag-'));
  const env = offlineEnv();
  try {
    const synthDir = materializeSyntheticSkills(path.join(tmpRoot, 'synthetic-skills'));
    const stateRoot = path.join(tmpRoot, 'state');
    fs.mkdirSync(stateRoot, { recursive: true });
    const runtime = {
      hostId: 'gskills',
      hostVersion: '1.2.0',
      rebuildCommandPrefix: ['gskills'],
      allowedRebuildPrefixes: ['gskills'],
      paths: { stateRoot, configFile: path.join(stateRoot, 'config.json') },
    };
    fs.writeFileSync(runtime.paths.configFile, JSON.stringify({ embedding_disabled: true }), 'utf8');
    const build = await buildSkillIndex(
      { catalog: 'public_plus_synthetic', dirs: [PUBLIC_SKILLS_DIR, synthDir], harness },
      { runtime, env }
    );
    const catalogFingerprint = computeCatalogFingerprint();
    const rows = [];

    for (const c of DIAGNOSTIC_CASES) {
      const antecedent = DIAGNOSTIC_ANTECEDENTS[c.antecedent_key];
      const wo = await resolveSkills(
        { message: c.message, harness },
        { runtime, catalogs: ['public_plus_synthetic'], offline: true, router: false, env }
      );
      const wi = await resolveSkills(
        { message: c.message, previous_user_message: antecedent, harness },
        { runtime, catalogs: ['public_plus_synthetic'], offline: true, router: false, env }
      );
      const withoutPrev = {
        ids: parseBlockIds(wo.output.block ?? ''),
        block_reason: wo.output.block_reason ?? null,
        no_skill_reason: wo.output.no_skill_reason ?? null,
      };
      const withPrev = {
        ids: parseBlockIds(wi.output.block ?? ''),
        block_reason: wi.output.block_reason ?? null,
        no_skill_reason: wi.output.no_skill_reason ?? null,
        top_reason: wi.output.suggestions?.[0]?.reason ?? null,
      };
      const fallbackFired =
        JSON.stringify(withoutPrev.ids) !== JSON.stringify(withPrev.ids) ||
        withoutPrev.block_reason !== withPrev.block_reason;
      const branchObserved = classifyBranch(withoutPrev, withPrev, fallbackFired);
      rows.push({
        id: c.id,
        category: c.category,
        antecedent,
        message: c.message,
        without_prev: withoutPrev,
        with_prev: withPrev,
        fallback_fired: fallbackFired,
        branch_observed: branchObserved,
        note: c.note,
      });
    }

    const byBranch = {};
    for (const r of rows) byBranch[r.branch_observed] = (byBranch[r.branch_observed] ?? 0) + 1;

    return {
      schema_version: 'gskills.prev-turn-diagnostic.v1',
      harness,
      external_api_spend_usd: 0,
      catalog_size: build.catalog.skill_count,
      catalog_fingerprint: catalogFingerprint,
      gating_condition: 'resolve.ts: !negatedAll && ranks.every(r => r.idfSum === 0) && !hasNgramQualifying(ranks) && input.previous_user_message?.trim()',
      summary: {
        total_cases: rows.length,
        fallback_fired_count: rows.filter((r) => r.fallback_fired).length,
        by_branch: byBranch,
      },
      rows,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function main() {
  const argv = process.argv.slice(2);
  let harness = 'openclaw';
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--harness') harness = argv[++i];
    else if (argv[i] === '--json') json = true;
    else if (argv[i] === '-h' || argv[i] === '--help') {
      console.log('Usage: node bench/suites/resolver-prod-regressions/previous-turn-diagnostic.mjs [--harness openclaw|codex] [--json]');
      process.exit(0);
    } else {
      throw new Error('Unknown option: ' + argv[i]);
    }
  }
  const report = await runPreviousTurnDiagnostic({ harness });
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`previous_user_message branch diagnostic | catalog=${report.catalog_size} sha=${report.catalog_fingerprint.sha256.slice(0, 12)} | spend=$0.00`);
  console.log(`gating: ${report.gating_condition}`);
  for (const r of report.rows) {
    console.log(
      `  ${r.id} [${r.category}] "${r.message}" -> branch=${r.branch_observed} fallback=${r.fallback_fired} without=${JSON.stringify(r.without_prev.ids)}(${r.without_prev.block_reason}) with=${JSON.stringify(r.with_prev.ids)}(${r.with_prev.block_reason})`
    );
  }
  console.log('summary:', JSON.stringify(report.summary));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
