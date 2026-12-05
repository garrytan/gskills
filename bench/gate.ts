#!/usr/bin/env bun
/**
 * The change gate (bench/PREREG.md, Amendment 13): may this change merge? It compares a counted run with the qualified baseline
 * named in bench/gate.json, on the baseline's held-out rows, for the default install and the install with every optional set,
 * in all four setups. Usage, from the repository root:
 *
 *   bun bench/gate.ts <candidate run folder> [--sets-dir <folder>] [--config bench/gate.json]
 *
 * The candidate folder holds a counted run's rows-<setup>.jsonl files; its rows-<setup>-with-sets.jsonl files (a run with
 * --sets all) are read for the second install, or from --sets-dir when that table came from a separate run.
 * Exit 0: every setup and rate is within the limit. 4: the gate fails, the candidate isn't counted, it wasn't measured on the
 * tree being gated or was counted with --first, its table with every optional set leaves a set out, or its GBrain build differs from the baseline's (a new
 * build is a reset). 1: an error.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { previousLabels, readSets } from './run.ts';
import { carriedPoints, changeGate, GATE_INPUTS, INSTALLS, isGateExcluded, SETUPS, staleRun, validateConfig, type GateConfig, type GateRow, type RateGate, type SetupGate } from './lib/gate.ts';

const REPO = resolve(import.meta.dir, '..');

const readJson = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const readRows = (f: string): GateRow[] => readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

/** Why a run can't be the qualified baseline (Amendment 13, item 2), or an empty list. */
export function unqualified(results: any, label: string): string[] {
  const why: string[] = [];
  const r = results?.receipt;
  if (!r?.counted) why.push(label + ' is not a counted run');
  if (isGateExcluded(r)) why.push(label + ' is excluded from the deterministic change gate');
  if (r?.setups_left_out?.length) why.push(label + ' left out ' + r.setups_left_out.map((s: any) => s.setup).join(', '));
  const measured = (results?.setups ?? []).map((s: any) => s.setup);
  for (const s of SETUPS) if (!measured.includes(s)) why.push(label + ' did not measure ' + s);
  for (const s of [...(results?.setups ?? []), ...(results?.with_sets?.setups ?? [])]) if (s.parity?.mismatches?.length) why.push(label + ' ' + s.setup + ' differs from the CLI on ' + s.parity.mismatches.length + ' rows');
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(String(r?.gbrain_version ?? ''))) why.push(label + ' names no GBrain release');
  return why;
}

/** Why a candidate run can't be judged: the baseline's conditions, plus that it measured this repository's skills folder, sets.json and coverage file in the tree being gated. */
export function candidateProblems(results: any, label: string, repo = REPO): string[] {
  const why = unqualified(results, label);
  const r = results?.receipt;
  const gskills: string[] = r?.gskills ?? [];
  if (gskills.length !== 1 || (gskills[0] !== 'skills' && gskills[0] !== join(repo, 'skills'))) why.push(label + ' measured skills from ' + JSON.stringify(gskills) + ', not this repository\'s skills folder');
  if (r?.sets?.path !== 'sets.json' && r?.sets?.path !== join(repo, 'sets.json')) why.push(label + ' read its sets from ' + r?.sets?.path + ', not sets.json');
  if (createHash('sha256').update(readFileSync(join(repo, 'sets.json'))).digest('hex') !== r?.sets?.sha256) why.push(label + '\'s sets file differs from the sets.json being gated');
  if (r?.keep?.path !== GATE_INPUTS[2] && r?.keep?.path !== join(repo, GATE_INPUTS[2]!)) why.push(label + ' read its coverage file from ' + r?.keep?.path + ', not ' + GATE_INPUTS[2]);
  if (r?.first) why.push('GATE_RUN_FIRST: ' + label + ' was counted with --first, so it skipped the 3-point check against the previous run; a --first run, such as a reset\'s bridge, becomes a baseline only when a dated amendment names it in bench/gate.json (Amendment 14)');
  return [...why, ...staleRun(r?.prereg?.head, label, repo)];
}

const pts = (x: number, up: boolean) => (up ? Math.ceil(x * 100 - 1e-9) : Math.floor(x * 100 + 1e-9)) / 100;
const fmt = (x: number) => (x > 0 ? '+' : '') + x.toFixed(2);
function line(name: string, g: RateGate, limit: number): string {
  const room = Math.floor(((limit - g.carried) * g.n) / 100 + 1e-9);
  return name + ': ' + g.awayRows + ' of ' + g.n + ' rows away (' + fmt(pts(g.away, true)) + ' points; paired 95% interval ' + fmt(pts(g.interval[0], false)) + ' to ' + fmt(pts(g.interval[1], true)) + ')'
    + ', carried ' + fmt(pts(g.carried, true)) + ', total ' + fmt(pts(g.total, true)) + ' points of ' + limit + ' allowed (' + room + ' rows) -> ' + (g.pass ? 'pass' : 'FAIL');
}

export function gate(candidate: string, setsDir: string | undefined, configFile: string, repo = REPO, tree = repo): { pass: boolean; notes: string[]; report: Record<string, Record<string, SetupGate>> } {
  const cfg: GateConfig = validateConfig(readJson(configFile));
  const baseDir = join(repo, cfg.baseline.default), baseAllDir = join(repo, cfg.baseline.all_sets);
  const baseRes = readJson(join(baseDir, 'results.json')), baseAllRes = readJson(join(baseAllDir, 'results.json'));
  const bad = [...unqualified(baseRes, cfg.baseline.default), ...unqualified(baseAllRes, cfg.baseline.all_sets)];
  if (!baseAllRes.with_sets?.setups) bad.push(cfg.baseline.all_sets + ' has no table with every optional set');
  if (baseRes.receipt.prereg.head !== baseAllRes.receipt.prereg.head || baseRes.receipt.gbrain_version !== baseAllRes.receipt.gbrain_version) bad.push('the baseline\'s two runs come from different commits or GBrain builds');
  if (bad.length) throw new Error('the baseline in ' + configFile + ' is not qualified: ' + bad.join('; '));
  const candRes = readJson(join(candidate, 'results.json'));
  const notes: string[] = candidateProblems(candRes, 'the candidate', tree).map(p => p + ', so this verdict is information only');
  const setsRes = setsDir ? readJson(join(setsDir, 'results.json')) : undefined;
  if (setsDir) {
    for (const p of candidateProblems(setsRes, 'the --sets-dir run', tree)) notes.push(p + ', so this verdict is information only');
    if (!setsRes.with_sets?.setups) notes.push('the --sets-dir run has no table with every optional set');
    if (setsRes.receipt?.prereg?.head !== candRes.receipt?.prereg?.head || setsRes.receipt?.gbrain_version !== candRes.receipt?.gbrain_version) notes.push('the --sets-dir run comes from another commit or GBrain build than the candidate, so it cannot stand in for the candidate\'s catalog with every set');
  }
  const allDir = candRes.with_sets?.setups ? candidate : setsDir, allRes = candRes.with_sets?.setups ? candRes : setsRes;
  if (allRes) {
    const optional = Object.keys(readSets(join(tree, 'sets.json')).sets).filter(s => s !== 'default');
    const installed: string[] = allRes.receipt?.sets?.with_sets ?? [];
    const missing = optional.filter(s => !installed.includes(s));
    if (missing.length) notes.push('GATE_SETS_PARTIAL: the table with every optional set left out ' + missing.join(', ') + ', so it cannot stand for the install with every set and this verdict is information only');
  }
  if (candRes.receipt?.gbrain_version !== baseRes.receipt.gbrain_version) notes.push('the candidate ran on GBrain ' + candRes.receipt?.gbrain_version + ' and the baseline on ' + baseRes.receipt.gbrain_version + ': a new build is a reset, so record it in bench/gate.json first (Amendment 13, item 2)');
  const baseLabels = previousLabels(baseDir, repo), candLabels = previousLabels(candidate, repo);
  const report: Record<string, Record<string, SetupGate>> = { default: {}, 'all-sets': {} };
  let pass = notes.length === 0;
  for (const setup of SETUPS) {
    const f = (dir: string, suffix = '') => join(dir, 'rows-' + setup + suffix + '.jsonl');
    const candAllFile = allDir && existsSync(f(allDir, '-with-sets')) ? f(allDir, '-with-sets') : undefined;
    const base = { rows: readRows(f(baseDir)), withSets: readRows(f(baseAllDir, '-with-sets')), labels: baseLabels };
    const candAll = candAllFile ? readRows(candAllFile) : undefined;
    const cand = { rows: readRows(f(candidate)), withSets: candAll, labels: candLabels };
    for (const install of INSTALLS) {
      const carried = { rightSkill: carriedPoints(cfg.segments, install, setup, 'right_skill'), shownWhenNone: carriedPoints(cfg.segments, install, setup, 'shown_when_none') };
      const o = { carried, limit: cfg.limit_points, renames: cfg.renames };
      const g = install === 'default'
        ? changeGate(base, cand, o)
        : candAll
          ? changeGate({ rows: base.withSets, withSets: base.withSets, labels: baseLabels }, { rows: candAll, withSets: candAll, labels: candLabels }, o)
          : { ...changeGate({ rows: [], labels: baseLabels }, { rows: [], labels: candLabels }, o), errors: ['the candidate has no table with every optional set (run it with --sets all, or pass --sets-dir)'], pass: false };
      report[install]![setup] = g;
      if (!g.pass) pass = false;
    }
  }
  return { pass, notes, report };
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'sets-dir': { type: 'string' }, config: { type: 'string', default: join(REPO, 'bench', 'gate.json') } } });
    if (positionals.length !== 1) throw new Error('usage: bun bench/gate.ts <candidate run folder> [--sets-dir <folder>] [--config bench/gate.json]');
    const cfg: GateConfig = validateConfig(readJson(values.config!));
    const cand = readJson(join(resolve(positionals[0]!), 'results.json')).receipt;
    const { pass, notes, report } = gate(resolve(positionals[0]!), values['sets-dir'] && resolve(values['sets-dir']), values.config!);
    console.log('Change gate for ' + cand?.label + ' (gskills ' + String(cand?.prereg?.head).slice(0, 7) + ', GBrain ' + cand?.gbrain_version + ') against ' + cfg.baseline.default + ' and ' + cfg.baseline.all_sets + ' (' + cfg.baseline.amendment + '); limit ' + cfg.limit_points + ' point away from the bars on each rate, cumulative.');
    for (const install of INSTALLS) {
      console.log('\n## ' + (install === 'default' ? 'Default install' : 'Every optional set installed') + '\n');
      for (const setup of SETUPS) {
        const g = report[install]![setup]!;
        console.log('- ' + setup + ' (' + g.counts.moved + ' moved, ' + g.counts.removed + ' removed, ' + g.counts.renamed + ' renamed, ' + g.counts.joined + ' joined)');
        console.log('  - ' + line('right skill', g.rightSkill, cfg.limit_points));
        console.log('  - ' + line('a skill shown when none was needed', g.shownWhenNone, cfg.limit_points));
        for (const e of g.errors) console.log('  - error: ' + e);
      }
    }
    for (const n of notes) console.log('\nnote: ' + n);
    console.log('\nChange gate: ' + (pass ? 'pass' : 'FAIL'));
    process.exit(pass ? 0 : 4);
  } catch (e) {
    console.error('gate: ' + (e instanceof Error ? e.message : e));
    process.exit(1);
  }
}
