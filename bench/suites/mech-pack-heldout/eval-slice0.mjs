#!/usr/bin/env node
// Reproducible offline @gskills/core v4 evaluator for the mechanical failure-mode
// dev-smoke and frozen blind held-out routing suites ($0 external API spend).
// Usage: node bench/suites/mech-pack-heldout/eval-slice0.mjs [--skills-dir <dir>] [--sets-file <file>] [--harness openclaw|codex] [--json]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSkillIndex, resolveSkills } from '../../../lib/core/resolver.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');

function parseArgs(argv) {
  const o = {
    skillsDir: path.join(REPO, 'skills'),
    setsFile: path.join(REPO, 'sets.json'),
    harness: 'openclaw',
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--skills-dir') o.skillsDir = path.resolve(argv[++i]);
    else if (a === '--sets-file') o.setsFile = path.resolve(argv[++i]);
    else if (a === '--harness') o.harness = argv[++i];
    else if (a === '--json') o.json = true;
    else throw new Error('unknown option: ' + a);
  }
  return o;
}

const readJsonl = (file) =>
  fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));

async function evaluateCatalog(rt, catalog, harness, hwSet, suites) {
  const resolveOne = async (intent) => {
    const { output } = await resolveSkills(
      { message: intent, harness },
      { runtime: rt, catalogs: [catalog], offline: true, router: false },
    );
    const ids = (output.suggestions ?? []).map((s) => s.id);
    return { ids, block_reason: output.block_reason ?? null };
  };

  // 1. HW recall (60 rows)
  let hwAnyHit = 0, hwPrimaryHit = 0, hwTop1Hit = 0, hwAllExpectedHit = 0;
  const byPrimary = {};
  for (const r of suites.hwRecall) {
    const res = await resolveOne(r.intent);
    const anyHit = r.expected_skills.some((s) => res.ids.includes(s));
    const primHit = res.ids.includes(r.primary_skill);
    const top1Hit = r.expected_skills.includes(res.ids[0]);
    const allHit = r.expected_skills.every((s) => res.ids.includes(s));
    if (anyHit) hwAnyHit++;
    if (primHit) hwPrimaryHit++;
    if (top1Hit) hwTop1Hit++;
    if (allHit) hwAllExpectedHit++;
    const key = r.category === 'multi_skill' ? 'multi_skill' : r.primary_skill;
    byPrimary[key] ??= { n: 0, anyHit: 0, primHit: 0, top1Hit: 0 };
    byPrimary[key].n++;
    if (anyHit) byPrimary[key].anyHit++;
    if (primHit) byPrimary[key].primHit++;
    if (top1Hit) byPrimary[key].top1Hit++;
  }

  // 2. Hard-neg & mixed-intent (60 rows: 45 hard_negative + 15 mixed_intent_positive)
  let hnTotal = 0, hnHwFp = 0, hnAnyFp = 0;
  const hnSub = {};
  let mixTotal = 0, mixAnyHit = 0, mixTop1Hit = 0;
  for (const r of suites.hardNegMixed) {
    const res = await resolveOne(r.intent);
    const hwHits = res.ids.filter((id) => hwSet.has(id));
    if (r.category === 'hard_negative') {
      hnTotal++;
      if (hwHits.length > 0) hnHwFp++;
      if (res.ids.length > 0) hnAnyFp++;
      hnSub[r.subcategory] ??= { n: 0, hwFp: 0, anyFp: 0 };
      hnSub[r.subcategory].n++;
      if (hwHits.length > 0) hnSub[r.subcategory].hwFp++;
      if (res.ids.length > 0) hnSub[r.subcategory].anyFp++;
    } else {
      mixTotal++;
      if (r.expected_skills.some((s) => res.ids.includes(s))) mixAnyHit++;
      if (r.expected_skills.includes(res.ids[0])) mixTop1Hit++;
    }
  }

  // 3. Default-set & non-HW (40 rows: 25 default_positive + 15 default_hard_negative)
  let defPosTotal = 0, defPosHit = 0, defPosHwContam = 0;
  let defNegTotal = 0, defNegAnyFp = 0, defNegHwFp = 0;
  for (const r of suites.defaultNonHw) {
    const res = await resolveOne(r.intent);
    const hwHits = res.ids.filter((id) => hwSet.has(id));
    if (r.category === 'default_positive') {
      defPosTotal++;
      if (r.expected_skills.some((s) => res.ids.includes(s))) defPosHit++;
      if (hwHits.length > 0) defPosHwContam++;
    } else {
      defNegTotal++;
      if (res.ids.length > 0) defNegAnyFp++;
      if (hwHits.length > 0) defNegHwFp++;
    }
  }

  // 4. Dev/smoke (9 rows)
  let smokePosTotal = 0, smokePosHit = 0, smokeNegTotal = 0, smokeNegHwFp = 0;
  const smokeDetails = [];
  for (const r of suites.devSmoke) {
    const res = await resolveOne(r.intent);
    const hwHits = res.ids.filter((id) => hwSet.has(id));
    if (r.forbidden_hw_skills) {
      smokeNegTotal++;
      if (hwHits.length > 0) smokeNegHwFp++;
    } else {
      smokePosTotal++;
      if (r.expected_skills.some((s) => res.ids.includes(s))) smokePosHit++;
    }
    smokeDetails.push({ id: r.id, category: r.category, ids: res.ids, block_reason: res.block_reason });
  }

  const pct = (k, n) => (n ? Number(((k * 100) / n).toFixed(1)) : 0);
  return {
    hw_recall: {
      n: suites.hwRecall.length,
      any_expected_hit: hwAnyHit,
      any_expected_pct: pct(hwAnyHit, suites.hwRecall.length),
      primary_hit: hwPrimaryHit,
      primary_pct: pct(hwPrimaryHit, suites.hwRecall.length),
      top1_hit: hwTop1Hit,
      top1_pct: pct(hwTop1Hit, suites.hwRecall.length),
      all_expected_hit: hwAllExpectedHit,
      by_group: byPrimary,
    },
    hard_negatives: {
      n: hnTotal,
      hw_fp: hnHwFp,
      hw_fp_pct: pct(hnHwFp, hnTotal),
      any_skill_fp: hnAnyFp,
      any_skill_fp_pct: pct(hnAnyFp, hnTotal),
      by_subcategory: hnSub,
    },
    mixed_intent_positives: {
      n: mixTotal,
      any_expected_hit: mixAnyHit,
      any_expected_pct: pct(mixAnyHit, mixTotal),
      top1_hit: mixTop1Hit,
      top1_pct: pct(mixTop1Hit, mixTotal),
    },
    default_non_hw: {
      default_pos_n: defPosTotal,
      default_pos_hit: defPosHit,
      default_pos_pct: pct(defPosHit, defPosTotal),
      default_pos_hw_contam: defPosHwContam,
      default_neg_n: defNegTotal,
      default_neg_any_fp: defNegAnyFp,
      default_neg_any_fp_pct: pct(defNegAnyFp, defNegTotal),
      default_neg_hw_fp: defNegHwFp,
    },
    dev_smoke: {
      pos_hit: smokePosHit,
      pos_n: smokePosTotal,
      neg_hw_fp: smokeNegHwFp,
      neg_n: smokeNegTotal,
      rows: smokeDetails,
    },
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sets = JSON.parse(fs.readFileSync(opts.setsFile, 'utf8')).sets;
  const hwSet = new Set(sets.hardware.skills);
  const suites = {
    hwRecall: readJsonl(path.join(HERE, 'hw-recall.jsonl')),
    hardNegMixed: readJsonl(path.join(HERE, 'hard-neg-mixed.jsonl')),
    defaultNonHw: readJsonl(path.join(HERE, 'default-non-hw.jsonl')),
    devSmoke: readJsonl(path.join(HERE, 'dev-smoke.jsonl')),
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-slice0-eval-'));
  try {
    const rt = {
      hostId: 'gskills',
      hostVersion: '1.2.0',
      rebuildCommandPrefix: ['gskills'],
      allowedRebuildPrefixes: ['gskills'],
      paths: { stateRoot: tmp, configFile: path.join(tmp, 'config.json') },
    };

    const defDir = path.join(tmp, 'default');
    const defHwDir = path.join(tmp, 'default-hw');
    fs.mkdirSync(defDir, { recursive: true });
    fs.mkdirSync(defHwDir, { recursive: true });
    for (const s of sets.default.skills) {
      const src = path.join(opts.skillsDir, s);
      if (fs.existsSync(src)) {
        fs.cpSync(src, path.join(defDir, s), { recursive: true });
        fs.cpSync(src, path.join(defHwDir, s), { recursive: true });
      }
    }
    for (const s of sets.hardware.skills) {
      const src = path.join(opts.skillsDir, s);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(defHwDir, s), { recursive: true });
    }

    await buildSkillIndex({ catalog: 'default', harness: opts.harness, dirs: [defDir] }, { runtime: rt });
    await buildSkillIndex({ catalog: 'default-hw', harness: opts.harness, dirs: [defHwDir] }, { runtime: rt });
    await buildSkillIndex({ catalog: 'all-sets', harness: opts.harness, dirs: [opts.skillsDir] }, { runtime: rt });

    const out = {
      harness: opts.harness,
      skills_dir: opts.skillsDir,
      hardware_skills_count: sets.hardware.skills.length,
      default: await evaluateCatalog(rt, 'default', opts.harness, hwSet, suites),
      default_plus_hw: await evaluateCatalog(rt, 'default-hw', opts.harness, hwSet, suites),
      all_sets: await evaluateCatalog(rt, 'all-sets', opts.harness, hwSet, suites),
    };

    if (opts.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      for (const [label, m] of [['default', out.default], ['default+hw', out.default_plus_hw], ['all-sets', out.all_sets]]) {
        console.log('=== ' + label + ' (' + opts.harness + ') ===');
        console.log('  HW recall (60 blind):  any=' + m.hw_recall.any_expected_hit + '/60 (' + m.hw_recall.any_expected_pct + '%)  primary=' + m.hw_recall.primary_hit + '/60 (' + m.hw_recall.primary_pct + '%)  top1=' + m.hw_recall.top1_hit + '/60 (' + m.hw_recall.top1_pct + '%)');
        console.log('  Hard negs (45 blind):  hw_fp=' + m.hard_negatives.hw_fp + '/45 (' + m.hard_negatives.hw_fp_pct + '%)  any_fp=' + m.hard_negatives.any_skill_fp + '/45 (' + m.hard_negatives.any_skill_fp_pct + '%)');
        console.log('  Mixed pos (15 blind):  any=' + m.mixed_intent_positives.any_expected_hit + '/15 (' + m.mixed_intent_positives.any_expected_pct + '%)  top1=' + m.mixed_intent_positives.top1_hit + '/15 (' + m.mixed_intent_positives.top1_pct + '%)');
        console.log('  Default+nonHW (40):    def_pos=' + m.default_non_hw.default_pos_hit + '/25 (' + m.default_non_hw.default_pos_pct + '%, hw_contam=' + m.default_non_hw.default_pos_hw_contam + ')  def_neg_fp=' + m.default_non_hw.default_neg_any_fp + '/15 (' + m.default_non_hw.default_neg_any_fp_pct + '%, hw_fp=' + m.default_non_hw.default_neg_hw_fp + ')');
        console.log('  Dev/smoke (9):         pos=' + m.dev_smoke.pos_hit + '/' + m.dev_smoke.pos_n + '  neg_hw_fp=' + m.dev_smoke.neg_hw_fp + '/' + m.dev_smoke.neg_n);
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
