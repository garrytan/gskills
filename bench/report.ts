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
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fmt, gate, gateWarnings, pts, type GateVerdict } from './gate.ts';
import { BARS } from './lib/bars.ts';
import { INSTALLS, SETUPS } from './lib/gate.ts';
import { pct } from './lib/stats.ts';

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

export interface RunScores { name: string; own: any; all: any; verdict: GateVerdict }

/** A run's two tables and how the gate judges them. */
export function readScores(name = newestRun(), repo = REPO): RunScores {
  const dir = join(repo, 'bench', 'results', name);
  const tmp = [mkdtempSync(join(tmpdir(), 'bench-report-')), mkdtempSync(join(tmpdir(), 'bench-report-'))] as const;
  try {
    const own = readJson(join(dir, 'results.json'));
    const allDir = own.with_sets?.setups ? undefined : dir + '-all-sets';
    const all = allDir ? readJson(join(allDir, 'results.json')) : own;
    const verdict = gate(relocated(dir, repo, tmp[0]), allDir && relocated(allDir, repo, tmp[1]), join(repo, 'bench', 'gate.json'), repo);
    return { name, own, all, verdict };
  } finally {
    for (const d of tmp) rmSync(d, { recursive: true, force: true });
  }
}

/** The report as Markdown. A run whose evidence can't be trusted gets its reasons and no numbers, because a number shown here is published. */
export function renderScores({ name, own, all, verdict }: RunScores): { markdown: string; warnings: string[]; trusted: boolean } {
  if (verdict.blocking.length) {
    const lines = ['## Skill routing scores: not shown', '', `The newest archived run, \`${name}\`, can't be trusted, so its scores are left out:`, '', ...verdict.blocking.map(b => '- ' + b)];
    return { markdown: lines.join('\n') + '\n', warnings: verdict.blocking, trusted: false };
  }
  const warnings = gateWarnings(verdict.notes, verdict.report);
  const rows: string[] = [];
  for (const install of INSTALLS) {
    for (const setup of SETUPS) {
      const table = install === 'default' ? own.setups : all.with_sets.setups;
      const s = table.find((x: any) => x.setup === setup), g = verdict.report[install]![setup]!;
      const skill = s.heldout.skill, none = s.heldout.noSkill;
      const skillOk = skill.p >= BARS.minSkillRate, noneOk = none.hi <= BARS.maxNoSkillUpper;
      const wave = s.wave_gate;
      if (!skillOk) warnings.push(`${install} ${setup}: right skill shown on ${pct(skill.p, 'down')} of requests, target at least 70%`);
      if (!noneOk) warnings.push(`${install} ${setup}: a skill shown when none was needed on ${pct(none.p, 'up')} of requests (up to ${pct(none.hi, 'up')}), target at most 20%`);
      if (wave && !wave.pass) warnings.push(`${install} ${setup}: 3-point check against the previous run: ${wave.reasons.join('; ')}`);
      rows.push(`| ${install} | ${setup} | ${skill.k} of ${skill.n} (${pct(skill.p, 'down')}) | ${word(skillOk)} | ${none.k} of ${none.n} (${pct(none.p, 'up')}, up to ${pct(none.hi, 'up')}) | ${word(noneOk)} | ${fmt(pts(g.rightSkill.total, true))}, ${fmt(pts(g.shownWhenNone.total, true))} | ${word(g.pass)} | ${wave ? word(wave.pass) : 'not measured'} |`);
    }
  }
  const markdown = [
    '## Skill routing scores: ' + (warnings.length ? `${warnings.length} warning(s)` : 'all within limits'), '',
    `Newest archived run: \`${name}\`. These scores are reported and don't block (bench/PREREG.md, Amendment 250).`, '',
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
