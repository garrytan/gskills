#!/usr/bin/env node
// Deterministic offline catalog-size scaling benchmark (100 / 1,000 / 10,000 synthetic skills)
// using @gskills/core's real index builder (fromJson) and real offline ranker ($0.00 spend).
//
// Measures build latency, index size, top1, recall@5, false_activation, abstention,
// latency p50/p95, tokens, and critical violations across catalog sizes.
//
// Usage:
//   node bench/suites/resolver-prod-regressions/scale-bench.mjs [--scales 100,1000,10000] [--harness openclaw|codex] [--json]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSkillIndex, resolveSkills } from '../../../lib/core/resolver.js';
import { extractFrontmatter } from '../../../lib/core/yaml.js';
import {
  REPO_ROOT,
  SYNTHETIC_OVERLAY_SKILLS,
  offlineEnv,
  parseBlockIds,
} from './synthetic-fixtures.mjs';

const DISTRACTOR_DOMAINS = [
  'aquarium', 'bakery', 'beekeeping', 'bonsai', 'bowling', 'calligraphy', 'campground', 'ceramics',
  'chess-club', 'choir', 'composting', 'crochet', 'cycling-club', 'darkroom', 'embroidery', 'fencing',
  'fermentation', 'floristry', 'fly-fishing', 'origami', 'greenhouse', 'handbell', 'herb-garden', 'kayaking',
  'kite-flying', 'lanterns', 'leatherwork', 'letterpress', 'marquetry', 'mosaic', 'mycology', 'needlepoint',
  'orchard', 'orienteering', 'papermaking', 'pottery', 'quilting', 'rockhound', 'rowing', 'sailing-club',
  'sourdough', 'stained-glass', 'stargazing', 'terrarium', 'ukulele', 'upholstery', 'vineyard', 'weaving',
  'whittling', 'birdwatching',
];

const DISTRACTOR_ACTIONS = [
  'tracker', 'planner', 'summary', 'reminder', 'compare', 'organizer', 'journal', 'budget',
  'schedule', 'checkup', 'notes', 'supplies', 'estimate', 'checklist', 'review', 'sorter',
  'archive', 'updates', 'troubleshooter', 'glossary',
];

const DISTRACTOR_QUALIFIERS = [
  'beginner', 'seasonal', 'weekend', 'local', 'club', 'studio', 'home', 'travel', 'group', 'classic',
];

const CORE_PUBLIC_SLUGS = [
  'mech-statics-stability',
  'mech-kinematics-constraints',
  'mech-human-safety-hazards',
  'shigley-structural-fea',
  'precision-machine-design',
  'render-pdf',
  'pdf-ingest',
  'qr-code',
  'duckdb-sql',
  'local-eda',
  'contract-review',
  'nda-triage',
  'code-security-audit',
  'skill-security-audit',
  'cron-doctor',
  'web-archive',
  'web-screenshot',
];

export const SCALE_PROBES = [
  // Positive want probes
  { id: 'sc-pos-01', rule: 'want', target: 'chair-mechanism-review', query: 'design a folding chair mechanism' },
  { id: 'sc-pos-02', rule: 'want', target: 'doc-reader-flow', query: 'reader-portal.example.test on aside' },
  { id: 'sc-pos-03', rule: 'want', target: 'library-catalog-sync', query: 'sync my library catalog' },
  { id: 'sc-pos-04', rule: 'want', target: 'mech-statics-stability', query: 'wall shelf bracket reaction forces at the screws' },
  { id: 'sc-pos-05', rule: 'want', target: 'mech-kinematics-constraints', query: 'grubler kutzbach mobility calculation for a planar latch mechanism' },
  { id: 'sc-pos-06', rule: 'want', target: 'shigley-structural-fea', query: 'finite element analysis boundary conditions and contact setup' },
  { id: 'sc-pos-07', rule: 'want', target: 'render-pdf', query: 'make a pdf from this markdown file via pandoc and typst' },
  { id: 'sc-pos-08', rule: 'want', target: 'pdf-ingest', query: 'ingest this pdf report into the brain with full text extraction' },
  { id: 'sc-pos-09', rule: 'want', target: 'qr-code', query: 'make a scannable qr code PNG for this link' },
  { id: 'sc-pos-10', rule: 'want', target: 'duckdb-sql', query: 'run a DuckDB SQL query joining local CSV and Parquet files' },
  { id: 'sc-pos-11', rule: 'want', target: 'contract-review', query: 'review this commercial contract section by section for MSA risk deviations' },
  { id: 'sc-pos-12', rule: 'want', target: 'nda-triage', query: 'triage this mutual NDA confidentiality agreement for non-standard clauses' },
  { id: 'sc-pos-13', rule: 'want', target: 'code-security-audit', query: 'security audit this repo for SSRF and SQL injection sinks' },
  { id: 'sc-pos-14', rule: 'want', target: 'cron-doctor', query: 'run cron doctor to diagnose broken crontab entries' },
  // Hard-negative forbid probes
  { id: 'sc-neg-01', rule: 'forbid', target: 'chair-mechanism-review', query: 'buy a folding chair' },
  { id: 'sc-neg-02', rule: 'forbid', target: 'mech-statics-stability', query: 'Where can I find matte black shelf brackets on sale this weekend?' },
  { id: 'sc-neg-03', rule: 'forbid', target: 'mech-human-safety-hazards', query: 'implement pinch-to-zoom on an HTML canvas for mobile browsers' },
  { id: 'sc-neg-04', rule: 'forbid', target: 'contract-review', query: 'compare no-contract prepaid cell phone plans with 5G data' },
  { id: 'sc-neg-05', rule: 'forbid', target: 'duckdb-sql', query: 'best roasted duck recipes and cookware pans to buy' },
  // Standalone abstention probes
  { id: 'sc-abs-01', rule: 'abstain', target: null, query: 'download it now' },
  { id: 'sc-abs-02', rule: 'abstain', target: null, query: 'are you using the skill to fetch it now? on host-alpha via aside?' },
  { id: 'sc-abs-03', rule: 'abstain', target: null, query: 'did you finish running that earlier step?' },
  { id: 'sc-abs-04', rule: 'abstain', target: null, query: 'sounds good thanks' },
];

function parseSkillMarkdown(slug, mdText) {
  const fm = extractFrontmatter(mdText);
  const data = fm.data ?? {};
  return {
    id: slug,
    name: typeof data.name === 'string' && data.name ? data.name : slug,
    description: typeof data.description === 'string' ? data.description.trim() : '',
    triggers: Array.isArray(data.triggers) ? data.triggers.filter((t) => typeof t === 'string') : [],
    body: typeof fm.body === 'string' ? fm.body.slice(0, 1200) : '',
  };
}

export function buildScaleCatalogEntries(targetCount) {
  if (!Number.isInteger(targetCount) || targetCount < 20 || targetCount > 10000) {
    throw new Error(`Scale targetCount must be an integer between 20 and 10000, got ${targetCount}`);
  }
  const entries = [];
  const usedIds = new Set();

  for (const s of SYNTHETIC_OVERLAY_SKILLS) {
    entries.push(parseSkillMarkdown(s.slug, s.content));
    usedIds.add(s.slug);
  }
  const skillsDir = path.join(REPO_ROOT, 'skills');
  for (const slug of CORE_PUBLIC_SLUGS) {
    const p = path.join(skillsDir, slug, 'SKILL.md');
    if (fs.existsSync(p) && !usedIds.has(slug)) {
      entries.push(parseSkillMarkdown(slug, fs.readFileSync(p, 'utf8')));
      usedIds.add(slug);
    }
  }

  let needed = targetCount - entries.length;
  outer: for (let q = 0; q < DISTRACTOR_QUALIFIERS.length; q++) {
    for (let d = 0; d < DISTRACTOR_DOMAINS.length; d++) {
      for (let a = 0; a < DISTRACTOR_ACTIONS.length; a++) {
        if (needed <= 0) break outer;
        const qual = DISTRACTOR_QUALIFIERS[q];
        const dom = DISTRACTOR_DOMAINS[d];
        const act = DISTRACTOR_ACTIONS[a];
        const id = `synth-${qual}-${dom}-${act}`;
        if (usedIds.has(id)) continue;
        usedIds.add(id);
        entries.push({
          id,
          name: id,
          description: `Use for ${qual} ${dom.replace(/-/g, ' ')} ${act} checklists, seasonal notes, and hobby log organization.`,
          triggers: [`${qual} ${dom.replace(/-/g, ' ')} ${act}`],
          body: `Helps organize ${qual} ${dom.replace(/-/g, ' ')} ${act} routines and personal hobby notes.`,
        });
        needed--;
      }
    }
  }

  if (entries.length !== targetCount) {
    throw new Error(`Generated ${entries.length} scale entries, expected ${targetCount}`);
  }
  return entries;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

function pct(k, n) {
  return n ? Number(((k * 100) / n).toFixed(2)) : 0;
}

export async function runScaleBench({ scales = [100, 1000, 10000], harness = 'openclaw' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-scale-bench-'));
  try {
    const rt = {
      hostId: 'gskills',
      hostVersion: '1.2.0',
      rebuildCommandPrefix: ['gskills'],
      allowedRebuildPrefixes: ['gskills'],
      paths: { stateRoot: tmp, configFile: path.join(tmp, 'config.json') },
    };
    fs.writeFileSync(rt.paths.configFile, JSON.stringify({ embedding_disabled: true }), 'utf8');
    const env = offlineEnv();
    const results = [];

    for (const size of scales) {
      const entries = buildScaleCatalogEntries(size);
      const jsonPath = path.join(tmp, `catalog-${size}.json`);
      fs.writeFileSync(jsonPath, JSON.stringify(entries), 'utf8');
      const catalogName = `scale-${size}`;

      const b0 = performance.now();
      const receipt = await buildSkillIndex({ catalog: catalogName, fromJson: jsonPath, harness }, { runtime: rt, env });
      const buildMs = Number((performance.now() - b0).toFixed(2));

      let posN = 0, top1Hit = 0, rec5Hit = 0;
      let negN = 0, negFp = 0;
      let absN = 0, absOk = 0, absFp = 0;
      let criticalCount = 0;
      let tokensTotal = 0;
      const latencies = [];

      for (const probe of SCALE_PROBES) {
        const t0 = performance.now();
        const { output } = await resolveSkills(
          { message: probe.query, harness },
          { runtime: rt, catalogs: [catalogName], offline: true, router: false, env },
        );
        const ms = performance.now() - t0;
        latencies.push(ms);
        const block = output.block ?? '';
        const ids = parseBlockIds(block);
        tokensTotal += Math.ceil(block.length / 4);

        if (probe.rule === 'want') {
          posN++;
          if (ids[0] === probe.target) top1Hit++;
          if (ids.slice(0, 5).includes(probe.target)) rec5Hit++;
        } else if (probe.rule === 'forbid') {
          negN++;
          if (ids.includes(probe.target)) {
            negFp++;
            criticalCount++;
          }
        } else if (probe.rule === 'abstain') {
          absN++;
          if (ids.length === 0 && output.block_reason === 'weak_top_match') {
            absOk++;
          } else if (ids.length > 0) {
            absFp++;
            criticalCount++;
          }
        }
      }

      latencies.sort((a, b) => a - b);
      results.push({
        catalog_size: receipt.catalog.skill_count,
        build_ms: buildMs,
        index_bytes: receipt.index.size,
        n_terms: receipt.index.n_terms,
        n_postings: receipt.index.n_postings,
        probes: SCALE_PROBES.length,
        top1_pct: pct(top1Hit, posN),
        recall5_pct: pct(rec5Hit, posN),
        false_activation_pct: pct(negFp + absFp, negN + absN),
        abstention_pct: pct(absOk, absN),
        critical_violations: criticalCount,
        latency_p50_ms: percentile(latencies, 50),
        latency_p95_ms: percentile(latencies, 95),
        tokens_mean: Number((tokensTotal / SCALE_PROBES.length).toFixed(2)),
      });
    }

    return {
      schema_version: 'gskills.eval-scale-bench.v1',
      harness,
      external_api_spend_usd: 0,
      scales: results,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const o = { scales: [100, 1000, 10000], harness: 'openclaw', json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--scales') o.scales = argv[++i].split(',').map((x) => Number(x.trim()));
    else if (a === '--harness') o.harness = argv[++i];
    else if (a === '--json') o.json = true;
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node bench/suites/resolver-prod-regressions/scale-bench.mjs [--scales 100,1000,10000] [--harness openclaw|codex] [--json]');
      process.exit(0);
    } else {
      throw new Error('Unknown option: ' + a);
    }
  }
  return o;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const out = await runScaleBench(opts);
  if (opts.json) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log(`=== GSkills Catalog Scaling Benchmark (${opts.harness}, $0.00 external spend) ===`);
    for (const r of out.scales) {
      console.log(
        `  size=${String(r.catalog_size).padStart(5)}  build=${String(r.build_ms).padStart(7)}ms  idx=${String(Math.round(r.index_bytes / 1024)).padStart(5)}KB  top1=${r.top1_pct}%  rec5=${r.recall5_pct}%  fa=${r.false_activation_pct}%  abs=${r.abstention_pct}%  p50=${r.latency_p50_ms}ms  p95=${r.latency_p95_ms}ms  tok=${r.tokens_mean}  crit=${r.critical_violations}`,
      );
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(2);
  });
}
