#!/usr/bin/env bun
/**
 * Show the newest archived scores against every limit, for a reader and a CI job summary (bench/PREREG.md, Amendment 250). It
 * runs no resolver and costs nothing. A score that misses its limit is printed as MISSED with a warning, never as a pass.
 *
 *   bun bench/report.ts
 *
 * Exit 0: the scores were printed, however low. 1: the report couldn't be made, or the newest run can't be trusted, so its scores
 * are left out.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fmt, gate, gateWarnings, pts, type GateVerdict } from './gate.ts';
import { BARS, regression, type Regression } from './lib/bars.ts';
import { SETUPS } from './lib/gate.ts';
import { summarize, type RowResult } from './lib/score.ts';
import { pct, sameRate, type Interval } from './lib/stats.ts';
import { previousLabels } from './run.ts';

const REPO = resolve(import.meta.dir, '..');
const readJson = (f: string) => JSON.parse(readFileSync(f, 'utf8'));

/** The newest counted run in this history, by the commit each was measured at. Its all-sets table is its own or in <name>-all-sets. */
export function newestRun(repo = REPO): string {
  const results = join(repo, 'bench', 'results');
  const names = new Map<string, string[]>();
  for (const name of readdirSync(results)) {
    if (!existsSync(join(results, name, 'results.json'))) continue;
    if (name.endsWith('-all-sets') && existsSync(join(results, name.slice(0, -'-all-sets'.length), 'results.json'))) continue;
    const run = readJson(join(results, name, 'results.json')), r = run.receipt;
    if (!run.with_sets?.setups && !existsSync(join(results, name + '-all-sets', 'results.json'))) continue;
    if (!r?.counted || !/^[0-9a-f]{40}$/.test(r.prereg?.head ?? '')) continue;
    names.set(r.prereg.head, [...(names.get(r.prereg.head) ?? []), name]);
  }
  const log = spawnSync('git', ['-C', repo, 'log', '--topo-order', '--format=%H'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  for (const sha of log.stdout.split('\n')) if (names.has(sha)) return names.get(sha)!.sort().at(-1)!;
  throw new Error('no counted run in bench/results/ was measured at a commit in this history (a shallow checkout has no history: fetch it in full)');
}

/** The archived run with its receipt's paths rewritten to this checkout: they name the machine it ran on, not what it measured. */
function relocated(dir: string, repo: string, into: string): string {
  for (const f of readdirSync(dir)) if (f !== 'results.json') symlinkSync(join(dir, f), join(into, f));
  const results = readJson(join(dir, 'results.json')), r = results.receipt;
  if (isAbsolute(r.sets.path)) {
    const from = dirname(r.sets.path) + '/';
    const here = (p: string) => (p.startsWith(from) ? join(repo, p.slice(from.length)) : p);
    r.gskills = r.gskills.map(here);
    r.sets.path = here(r.sets.path);
    r.keep.path = here(r.keep.path);
  }
  writeFileSync(join(into, 'results.json'), JSON.stringify(results));
  return into;
}

/** For a reader, not a pass: 'met' only when the number is inside its limit. */
const word = (ok: boolean) => (ok ? 'met' : '**MISSED**');

interface Cell { install: string; setup: string; skill: Interval; none: Interval; check: Regression | null }
export interface RunScores { name: string; previous: string | null; cells: Cell[]; verdict: GateVerdict }

/** The run's rows for one setup, with the alternates each request accepted when it ran: archived rows leave them out. */
function rowsOf(dir: string, setup: string, suffix: string, labels: Map<string, string[]>): RowResult[] {
  const rows = readFileSync(join(dir, `rows-${setup}${suffix}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l) as RowResult);
  for (const r of rows) r.accepted ??= labels.get(r.id);
  return rows;
}

/**
 * Every number the report shows, counted from the rows files here, and each place where results.json says something else. A run's
 * own summary is never repeated: anyone can edit it without touching a row.
 */
function recounted(dir: string, own: any, allDir: string, all: any, results: string, repo: string): { cells: Cell[]; problems: string[] } {
  const cells: Cell[] = [], problems: string[] = [];
  const labels = previousLabels(dir, repo);
  const previous = own.receipt.previous ? join(results, basename(own.receipt.previous)) : null;
  const before = previous && existsSync(join(previous, 'results.json')) ? previousLabels(previous, repo) : null;
  if (!previous && !own.receipt.first) problems.push('it records no previous run and was not counted with --first, so its 3-point check is missing');
  if (previous && !before) problems.push(`its previous run, ${basename(previous)}, isn't in bench/results/, so its 3-point check can't be confirmed`);
  for (const [install, from, table, suffix] of [['default', dir, own.setups, ''], ['all-sets', allDir, all.with_sets.setups, '-with-sets']] as const) {
    for (const setup of SETUPS) {
      const entries = table.filter((x: any) => x.setup === setup), rows = rowsOf(from, setup, suffix, labels);
      const { skill, noSkill: none } = summarize(rows);
      const s = entries[0];
      if (entries.length !== 1 || !sameRate(s.heldout?.skill, skill.k, skill.n) || !sameRate(s.heldout?.noSkill, none.k, none.n)) problems.push(`${install} ${setup}: results.json gives other scores than its rows`);
      const check = install === 'default' && before ? regression(rows, rowsOf(previous!, setup, '', before)) : null;
      if (check && s?.wave_gate?.pass !== check.pass) problems.push(`${install} ${setup}: results.json gives another 3-point result than its rows and ${basename(previous!)}'s`);
      cells.push({ install, setup, skill, none, check });
    }
  }
  return { cells, problems };
}

/** A run's scores and how the gate judges them. */
export function readScores(name = newestRun(), repo = REPO, results = join(repo, 'bench', 'results')): RunScores {
  const dir = join(results, name);
  const tmp = [mkdtempSync(join(tmpdir(), 'bench-report-')), mkdtempSync(join(tmpdir(), 'bench-report-'))] as const;
  try {
    const own = readJson(join(dir, 'results.json'));
    const allDir = own.with_sets?.setups ? undefined : dir + '-all-sets';
    const all = allDir ? readJson(join(allDir, 'results.json')) : own;
    const verdict = gate(relocated(dir, repo, tmp[0]), allDir && relocated(allDir, repo, tmp[1]), join(repo, 'bench', 'gate.json'), repo);
    let counted: ReturnType<typeof recounted>;
    try {
      counted = recounted(dir, own, allDir ?? dir, all, results, repo);
    } catch (e) {
      counted = { cells: [], problems: ['its rows can\'t be recounted: ' + (e instanceof Error ? e.message : e)] };
    }
    const { cells, problems } = counted;
    return { name, previous: own.receipt.previous ? basename(own.receipt.previous) : null, cells, verdict: { ...verdict, blocking: [...verdict.blocking, ...problems] } };
  } finally {
    for (const d of tmp) rmSync(d, { recursive: true, force: true });
  }
}

/** The report as Markdown. A run whose evidence can't be trusted gets its reasons and no numbers, because a number shown here is published. */
export function renderScores({ name, previous, cells, verdict }: RunScores): { markdown: string; warnings: string[]; trusted: boolean } {
  if (verdict.blocking.length) {
    const lines = ['## Skill routing scores: not shown', '', `The newest archived run, \`${name}\`, can't be trusted, so its scores are left out:`, '', ...verdict.blocking.map(b => '- ' + b)];
    return { markdown: lines.join('\n') + '\n', warnings: verdict.blocking, trusted: false };
  }
  const warnings = gateWarnings(verdict.notes, verdict.report);
  const rows: string[] = [];
  for (const { install, setup, skill, none, check } of cells) {
    const g = verdict.report[install]![setup]!;
    const skillOk = skill.p >= BARS.minSkillRate, noneOk = none.hi <= BARS.maxNoSkillUpper;
    if (!skillOk) warnings.push(`${install} ${setup}: right skill shown on ${pct(skill.p, 'down')} of requests, target at least 70%`);
    if (!noneOk) warnings.push(`${install} ${setup}: a skill shown when none was needed on ${pct(none.p, 'up')} of requests (up to ${pct(none.hi, 'up')}), target at most 20%`);
    if (check && !check.pass) warnings.push(`${install} ${setup}: 3-point check against the previous run: ${check.reasons.join('; ')}`);
    rows.push(`| ${install} | ${setup} | ${skill.k} of ${skill.n} (${pct(skill.p, 'down')}) | ${word(skillOk)} | ${none.k} of ${none.n} (${pct(none.p, 'up')}, up to ${pct(none.hi, 'up')}) | ${word(noneOk)} | ${fmt(pts(g.rightSkill.total, true))}, ${fmt(pts(g.shownWhenNone.total, true))} | ${word(g.pass)} | ${check ? word(check.pass) : 'not measured'} |`);
  }
  const markdown = [
    '## Skill routing scores: ' + (warnings.length ? `${warnings.length} warning(s)` : 'all within limits'), '',
    `Newest archived run: \`${name}\`. These scores are reported and don't block (bench/PREREG.md, Amendment 250).${previous ? ` The 3-point check compares it with \`${previous}\`.` : ''}`, '',
    '| Install | Setup | Right skill shown | 70% target | A skill shown when none was needed | 20% target | Points away from the baseline (right skill, none needed) | 1-point limit | 3-point check |',
    '|---|---|---|---|---|---|---|---|---|',
    ...rows, '',
    ...warnings.map(w => '- warning: ' + w),
  ].join('\n') + '\n';
  return { markdown, warnings, trusted: true };
}

if (import.meta.main) {
  try {
    const { markdown, warnings, trusted } = renderScores(readScores());
    console.log(markdown);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
    if (process.env.GITHUB_ACTIONS && warnings.length) console.log(`::warning title=Skill routing scores::${trusted ? `${warnings.length} limits or targets missed, or runs out of date. ` : "The newest run can't be trusted, so no scores are shown. "}${warnings.slice(0, 3).join('; ')}${warnings.length > 3 ? '; more in the job summary' : ''}`);
    process.exit(trusted ? 0 : 1);
  } catch (e) {
    console.error('report: ' + (e instanceof Error ? e.message : e));
    process.exit(1);
  }
}
