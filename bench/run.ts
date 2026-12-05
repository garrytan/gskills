#!/usr/bin/env bun
/**
 * gskills resolver bench: runs GBrain's `gbrain skills resolve` over labelled
 * rows in each harness setup and judges the result against bench/PREREG.md.
 * Usage: see bench/README.md.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { assignHalves, loadRows, parseRows, type Row } from './lib/rows.ts';
import { ALL_SETUPS, materialize, OPENCLAW_TURN, parseSetup, setupName, type CatalogSpec, type Materialized, type SetupId } from './lib/topology.ts';
import { cliEngine, libEngine, type Engine } from './lib/engine.ts';
import { perSkill, scoreRow, summarize, type RowResult } from './lib/score.ts';
import { BARS, judge, leftOutLine, regression, type LeftOut } from './lib/bars.ts';
import { estimateListing } from './lib/listing.ts';
import { buildSessions, replay } from './lib/replay.ts';
import { pct, type PairedDiff } from './lib/stats.ts';
import { isGateExcluded, staleRun } from './lib/gate.ts';

const HERE = import.meta.dir;
const REPO = resolve(HERE, '..');

/** A counted run compares itself with the run before it (PREREG.md, amendment 1); only the first counted run may skip that, and it must say so. */
export function countedRunGuard(o: { counted: boolean; previous?: string; first: boolean; half?: string }): void {
  if (o.half !== undefined && o.half !== 'dev') throw new Error(`--half takes only dev: held-out rows are scored by counted runs alone`);
  if (o.counted && o.half) throw new Error('a counted run scores every row; --half dev is for choosing between wordings on development rows');
  if (o.first && o.previous) throw new Error('--first and --previous contradict each other: a first run has no previous run');
  if (o.counted && !o.previous && !o.first) throw new Error('a counted run needs --previous <the previous counted run\'s output folder> for the paired regression check; pass --first only for the first counted run');
}

/** Setups whose rows file the previous run's folder lacks; a counted run refuses to start without them, since its gate is the paired comparison. */
export function missingPreviousRows(prevDir: string, measured: SetupId[]): string[] {
  return measured.map(setupName).filter(n => !existsSync(join(prevDir, `rows-${n}.jsonl`)));
}

export function previousWasCounted(prevDir: string): boolean {
  try {
    const r = JSON.parse(readFileSync(join(prevDir, 'results.json'), 'utf8'))?.receipt;
    return r?.counted === true && !isGateExcluded(r);
  } catch { return false; }
}

/**
 * 0: every setup passes the release bars and none was left out. 3: the release
 * bars are missed but every wave gate (paired regression check) that ran holds.
 * 4: a wave gate failed or could not run.
 */
export function exitCode(report: Array<Record<string, unknown>>, setupsLeftOut: boolean, notCounted = false): 0 | 3 | 4 {
  if (notCounted) return 4;
  if (report.some(r => (r.wave_gate as { pass: boolean } | null)?.pass === false)) return 4;
  return !setupsLeftOut && report.length > 0 && report.every(r => (r.verdict as { pass: boolean }).pass) ? 0 : 3;
}

/** Setups a run leaves out, and why, so a counted run's output says what it did not measure. */
export function leftOutSetups(measured: SetupId[], spec: Pick<CatalogSpec, 'gstackClaude' | 'gstackCodex'>, chosen: boolean): Array<{ setup: string; reason: string }> {
  const names = measured.map(setupName);
  return ALL_SETUPS.filter(s => !names.includes(setupName(s))).map(s => ({
    setup: setupName(s),
    reason: chosen ? 'not chosen with --setups' : `no gstack folder given (--gstack-${s.harness === 'claude-code' ? 'claude' : 'codex'})`,
  }));
}

/** Row files that are not committed, unchanged, in this repository. A run that reads one can't be rerun by anyone else, so it doesn't count (PREREG.md, amendment 4). */
export function rowsOutsideRepo(files: string[], repo = REPO): string[] {
  const git = (args: string[]) => spawnSync('git', ['--literal-pathspecs', '-C', repo, ...args]).status === 0;
  return files.filter(f => {
    const rel = relative(realpathSync(repo), realpathSync(f));
    return rel.startsWith('..') || isAbsolute(rel) || !git(['ls-files', '--error-unmatch', '--', rel]) || !git(['diff', '--quiet', 'HEAD', '--', rel]);
  });
}

export function fileHash(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** sets.json as set name to skill folders, with the sha256 of the bytes read. With no sets file, every skill is in the default set. */
export function readSets(file: string): { sets: Record<string, string[]>; sha256: string | null } {
  if (!existsSync(file)) return { sets: { default: [] }, sha256: null };
  const bytes = readFileSync(file);
  const sets = (JSON.parse(bytes.toString('utf8')) as { sets?: Record<string, { skills: string[] }> }).sets;
  if (!sets?.default) throw new Error(`${file} has no default set`);
  return { sets: Object.fromEntries(Object.entries(sets).map(([k, v]) => [k, v.skills])), sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** The optional sets `--sets` names, or every one for `all`; an unknown name is an error that lists the known sets. */
export function chooseSets(sets: Record<string, string[]>, arg: string): string[] {
  const optional = Object.keys(sets).filter(k => k !== 'default');
  if (arg === 'all') return optional;
  const names = arg.split(',').map(s => s.trim()).filter(s => s && s !== 'default');
  const unknown = names.filter(n => !optional.includes(n));
  if (unknown.length) throw new Error(`unknown set ${unknown.join(', ')}; known sets: ${Object.keys(sets).join(', ')}`);
  if (!names.length) throw new Error('--sets needs set names or all');
  return names;
}

/** Skill folders a catalog of the default set plus `included` leaves out: those in every other optional set. A skill in no set counts as default. */
export function excludedSkills(sets: Record<string, string[]>, included: string[]): string[] {
  return Object.entries(sets).filter(([k]) => k !== 'default' && !included.includes(k)).flatMap(([, v]) => v).sort();
}

export function readKeep(file: string): string[] {
  const map = JSON.parse(readFileSync(file, 'utf8')) as { skills: Record<string, { disposition: string }> };
  return Object.entries(map.skills).filter(([, v]) => v.disposition === 'keep').map(([k]) => k).sort();
}

/**
 * The labels the previous run scored against: its recorded row files, each checked against its recorded sha256, read from
 * this tree when the file here still matches and otherwise from the commit the run recorded. Rows written before 2026-11-23 don't carry their accepted alternates, so the pairing reads them here.
 */
export function previousLabels(prevDir: string, repo = REPO): Map<string, string[]> {
  if (!existsSync(join(prevDir, 'results.json'))) throw new Error(`${prevDir} has no results.json, so its labels cannot be compared`);
  const receipt = JSON.parse(readFileSync(join(prevDir, 'results.json'), 'utf8')).receipt;
  const head = receipt?.prereg?.head as string | undefined;
  const files = receipt?.rows?.files as Array<{ path: string; sha256: string }> | undefined;
  if (!head || !files?.length) throw new Error(`${prevDir} records no commit or row files, so its labels cannot be compared`);
  const labels = new Map<string, string[]>();
  for (const f of files) {
    const path = isAbsolute(f.path) ? relative(repo, f.path) : f.path;
    let inTree: Buffer | null = null;
    if (!path.startsWith('..') && !isAbsolute(path)) {
      try {
        const full = realpathSync(join(repo, path));
        if (full.startsWith(realpathSync(repo) + sep) && lstatSync(join(repo, path)).isFile()) inTree = readFileSync(full);
      } catch {
        inTree = null;
      }
    }
    let text = inTree && createHash('sha256').update(inTree).digest('hex') === f.sha256 ? inTree : null;
    if (!text) {
      if (spawnSync('git', ['-C', repo, 'cat-file', '-e', `${head}^{commit}`]).status !== 0) throw new Error(`${f.path} in this tree does not match the previous run's recorded sha256, and the previous run's commit ${head.slice(0, 12)} is not in this clone (fetch it; a branch commit that was squash-merged may be gone), so its labels cannot be compared`);
      const shown = spawnSync('git', ['-C', repo, 'show', `${head}:${path}`], { maxBuffer: 1 << 28 });
      if (shown.status !== 0) throw new Error(`cannot read ${f.path} at ${head.slice(0, 12)}, the previous run's commit`);
      if (createHash('sha256').update(shown.stdout).digest('hex') !== f.sha256) throw new Error(`${f.path} at ${head.slice(0, 12)} does not match the previous run's recorded sha256`);
      text = shown.stdout;
    }
    for (const r of parseRows(text.toString('utf8'), f.path)) labels.set(r.id, r.expected_skill === null ? [] : [r.expected_skill, ...(r.ambiguous_with ?? [])]);
  }
  return labels;
}

/**
 * What a counted run was judged by: PREREG.md's hash and commit, and whether the
 * bench (bars, scoring, project skills, rows) matched the commit. A counted run
 * refuses to start unless bench/ is committed and unchanged, and unless skills/,
 * sets.json and the coverage file match the commit it records (Amendment 14).
 */
export function preregReceipt(counted: boolean, repo = REPO) {
  const text = readFileSync(join(repo, 'bench', 'PREREG.md'));
  const sha256 = createHash('sha256').update(text).digest('hex');
  const git = (args: string[]) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  const tracked = git(['ls-files', '--error-unmatch', 'bench/PREREG.md']).status === 0;
  const untracked = git(['ls-files', '--others', '--exclude-standard', '--', 'bench']).stdout.trim();
  const clean = tracked && !untracked && git(['diff', '--quiet', 'HEAD', '--', 'bench']).status === 0;
  const head = git(['rev-parse', 'HEAD']).stdout.trim() || null;
  const commit = tracked ? git(['log', '-1', '--format=%H', '--', 'bench/PREREG.md']).stdout.trim() : null;
  if (counted && !clean) throw new Error('a counted run needs bench/ (PREREG.md, the bars, the rows) committed and unchanged; commit it first');
  const stale = counted ? staleRun(head, 'this run', repo) : [];
  if (stale.length) throw new Error('a counted run needs skills/, sets.json and coverage/gbrain-skills.json committed and unchanged; commit them first (' + stale.join('; ') + ')');
  return { sha256, committed_in: commit, head, bench_clean: clean };
}

/** A counted run's gskills folders inside this repository, extracted from the commit it records into a fresh folder, so an edit made while it runs can't reach what it measures (Amendment 14). Folders outside the repository are returned as they are. */
export function committedFolders(head: string, dirs: string[], into: string, repo = REPO): string[] {
  return dirs.map(d => {
    const rel = relative(repo, d);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return d;
    const archive = spawnSync('git', ['-C', repo, 'archive', '--format=tar', head, '--', rel], { maxBuffer: 1 << 30 });
    if (archive.status !== 0) throw new Error('cannot read ' + rel + ' at ' + head.slice(0, 12) + ': ' + archive.stderr.toString().trim());
    const tar = spawnSync('tar', ['-x', '-C', into], { input: archive.stdout });
    if (tar.status !== 0) throw new Error('cannot extract ' + rel + ': ' + tar.stderr.toString().trim());
    return join(into, rel);
  });
}

/** What a counted run measures: the in-repo gskills folders and, for a crowded setup, the distractor folder, each extracted from the commit it records (Amendments 14 and 15). */
export function measuredSpec(spec: CatalogSpec, setups: SetupId[], head: string, into: string, repo = REPO): CatalogSpec {
  const crowded = setups.some(s => s.crowded) && spec.distractors;
  return { ...spec, gskills: committedFolders(head, spec.gskills, into, repo), ...(crowded ? { distractors: committedFolders(head, [spec.distractors!], into, repo)[0] } : {}) };
}

/** A parity mismatch fails the setup's verdict and wave gate and is the reason the run does not count, whether or not it has a previous run. */
export function parityFailure(setup: string, parity: { mismatches: string[] } | undefined, verdict: { pass: boolean; reasons: string[] }, waveGate: { pass: boolean; reasons: string[] } | null): string | null {
  if (!parity?.mismatches.length) return null;
  const why = `in-process results differ from the CLI on ${setup}'s rows ${parity.mismatches.join(', ')}, so this run does not count (PREREG.md, amendment 15)`;
  verdict.pass = false;
  verdict.reasons.push(why);
  if (waveGate) { waveGate.pass = false; waveGate.reasons.push(why); }
  return why;
}

async function main() {
  const { values } = parseArgs({
    options: {
      gbrain: { type: 'string', default: 'gbrain' },
      'gbrain-src': { type: 'string' },
      'gbrain-skills': { type: 'string' },
      keep: { type: 'string', default: join(REPO, 'coverage', 'gbrain-skills.json') },
      gskills: { type: 'string', multiple: true, default: [] },
      'gstack-claude': { type: 'string' },
      'gstack-codex': { type: 'string' },
      'gstack-mode': { type: 'string', default: 'installed' },
      'sets-file': { type: 'string', default: join(REPO, 'sets.json') },
      sets: { type: 'string' },
      project: { type: 'string', default: join(HERE, 'project-skills') },
      distractors: { type: 'string', default: join(HERE, 'distractors', 'skills') },
      plugin: { type: 'string', default: 'gsk' },
      rows: { type: 'string', multiple: true, default: [] },
      setups: { type: 'string' },
      out: { type: 'string' },
      label: { type: 'string', default: 'run' },
      previous: { type: 'string' },
      replay: { type: 'boolean', default: false },
      'replay-budgets': { type: 'string', default: '2000,4000,8000' },
      'replay-sessions': { type: 'string', default: '20' },
      parity: { type: 'string', default: '0' },
      counted: { type: 'boolean', default: false },
      half: { type: 'string' },
      first: { type: 'boolean', default: false },
      keepTmp: { type: 'boolean', default: false },
    },
  });
  const need = (k: string, v: unknown) => { if (!v || (Array.isArray(v) && !v.length)) throw new Error(`--${k} is required`); };
  need('gbrain-skills', values['gbrain-skills']); need('rows', values.rows); need('out', values.out);
  countedRunGuard({ counted: !!values.counted, previous: values.previous, first: !!values.first, half: values.half });
  const prereg = preregReceipt(!!values.counted);
  const cmd = values.gbrain!.split(' ').filter(Boolean);
  const engine: Engine = values['gbrain-src'] ? await libEngine(cmd, resolve(values['gbrain-src'])) : cliEngine(cmd);
  const parityEngine = values['gbrain-src'] && Number(values.parity) > 0 ? cliEngine(cmd) : null;
  const cliVersion = values['gbrain-src'] ? cliEngine(cmd).version() : engine.version();
  if (values['gbrain-src']) {
    if (!cliVersion.includes(engine.version())) throw new Error(`--gbrain reports "${cliVersion}" but --gbrain-src is ${engine.version()}; point both at the same GBrain release`);
    if (values.counted && !parityEngine) throw new Error('a counted in-process run needs --parity of at least 1 (PREREG.md: the in-process resolver is checked against the CLI)');
  }
  const rows: Row[] = assignHalves(loadRows(values.rows!)).filter(r => !values.half || r.half === values.half);
  const outsideRows = rowsOutsideRepo(values.rows!);
  const rowsSha = createHash('sha256').update(rows.map(r => JSON.stringify(r)).join('\n')).digest('hex');
  const setsFile = resolve(values['sets-file']!);
  const { sets, sha256: setsSha } = readSets(setsFile);
  const extraSets = values.sets === undefined ? null : chooseSets(sets, values.sets);
  const spec: CatalogSpec = {
    gbrainSkills: resolve(values['gbrain-skills']!),
    gbrainKeep: readKeep(values.keep!),
    gskills: values.gskills!.map(d => resolve(d)),
    gskillsExclude: excludedSkills(sets, []),
    gstackClaude: values['gstack-claude'] && resolve(values['gstack-claude']),
    gstackCodex: values['gstack-codex'] && resolve(values['gstack-codex']),
    gstackMode: values['gstack-mode'] === 'copied' ? 'copied' : 'installed',
    project: values.project,
    gskillsPlugin: values.plugin!,
    distractors: resolve(values.distractors!),
  };
  const setups = values.setups ? values.setups.split(',').map(parseSetup) : ALL_SETUPS.filter(s => !s.gstack || (s.harness === 'claude-code' ? spec.gstackClaude : spec.gstackCodex));
  const outsideDistractors = setups.some(s => s.crowded) && existsSync(spec.distractors!) && rowsOutsideRepo([spec.distractors!]).length > 0;
  let notCounted = !values.counted ? null
    : outsideRows.length ? `it reads row files not committed in this repository (${outsideRows.join(', ')}), so nobody else can rerun it (PREREG.md, amendment 4)`
    : outsideDistractors ? `it reads distractor skills not committed unchanged in this repository (${spec.distractors}), so nobody else can rerun it (PREREG.md, amendment 15)`
    : null;
  if (notCounted) console.error(`not counted: ${notCounted}`);
  const leftOut = leftOutSetups(setups, spec, !!values.setups);
  if (leftOut.length) console.error(`setups left out: ${leftOut.map(l => `${l.setup} (${l.reason})`).join('; ')}`);
  const out = resolve(values.out!);
  mkdirSync(out, { recursive: true });
  const prevDir = values.previous && resolve(values.previous);
  if (values.counted && prevDir) {
    if (prevDir === out) throw new Error('--previous and --out are the same folder; the run would overwrite the run it compares with');
    if (!previousWasCounted(prevDir)) throw new Error(`--previous ${prevDir} is not a finished deterministic counted run (its results.json is missing, not marked counted, or excluded from the gate)`);
    const missing = missingPreviousRows(prevDir, setups);
    if (missing.length) throw new Error(`--previous ${prevDir} has no rows file for ${missing.join(', ')}; a counted run needs the previous run's rows for every setup it measures`);
  }
  for (const f of readdirSync(out)) if (f === 'results.json' || f === 'summary.md' || /^rows-.*-with-sets\.jsonl$/.test(f)) rmSync(join(out, f), { force: true });
  const work = mkdtempSync(join(tmpdir(), 'gskills-bench-'));
  const committed = values.counted ? mkdtempSync(join(tmpdir(), 'gskills-bench-')) : null;
  const measured: CatalogSpec = committed ? measuredSpec(spec, setups, prereg.head!, committed) : spec;
  const setsWork = extraSets && mkdtempSync(join(tmpdir(), 'gskills-bench-'));
  let prevLabels: Map<string, string[]> | undefined;
  const measure = async (spec: CatalogSpec, prevDir: string | undefined, root: string, suffix: string) => {
    const report: Record<string, unknown>[] = [];
    for (const setup of setups) {
      const name = setupName(setup);
      const m: Materialized = materialize(join(root, name), setup, spec);
      const turn = { harness: setup.harness, top_k: BARS.topK, top_gate: BARS.topGate, ...(setup.harness === 'openclaw' ? OPENCLAW_TURN : {}) };
      for (const c of m.catalogs) engine.build(m.gbrainHome, c.build);
      const catalogs = m.catalogs.map(c => c.name);
      const results: RowResult[] = [];
      let catalogHash = '';
      for (const row of rows) {
        const o = await engine.resolve(m.gbrainHome, catalogs, { message: row.intent, ...turn });
        if (o.error) throw new Error(`${name} row ${row.id}: resolver error ${o.error.code}`);
        catalogHash = o.catalog_hash;
        results.push(scoreRow(m, row, o));
      }
      let parity: { checked: number; mismatches: string[] } | undefined;
      if (parityEngine) {
        const sample = rows.filter((_, i) => i % Math.max(1, Math.floor(rows.length / Number(values.parity))) === 0).slice(0, Number(values.parity));
        const mismatches: string[] = [];
        for (const row of sample) {
          const a = await engine.resolve(m.gbrainHome, catalogs, { message: row.intent, ...turn });
          const b = await parityEngine.resolve(m.gbrainHome, catalogs, { message: row.intent, ...turn });
          if (a.block !== b.block || JSON.stringify(a.suggestions.map(s => s.id)) !== JSON.stringify(b.suggestions.map(s => s.id))) mismatches.push(row.id);
        }
        parity = { checked: sample.length, mismatches };
      }
      const held = results.filter(r => r.half === 'heldout' && r.kind !== 'absent');
      const taskShare = held.length ? held.filter(r => r.source === 'task-list').length / held.length : 0;
      const heldout = summarize(results, 'heldout');
      const verdict = judge(heldout, taskShare);
      const skills = perSkill(results, m.present.gskills);
      let reg: ReturnType<typeof regression> | { pass: false; error: string } | undefined;
      if (prevDir) {
        try {
          const prev = readFileSync(join(prevDir, `rows-${name}.jsonl`), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as RowResult);
          if (prev.some(p => !p.accepted)) {
            prevLabels ??= previousLabels(prevDir);
            for (const p of prev) if (!p.accepted) p.accepted = prevLabels.get(p.id);
          }
          reg = regression(results, prev);
        } catch (e) { reg = { pass: false, error: String(e) }; }
      }
      const waveGate = !reg ? null : { pass: reg.pass, reasons: 'error' in reg ? [`regression check could not run: ${reg.error}`] : reg.reasons };
      const parityWhy = parityFailure(name, parity, verdict, waveGate);
      if (parityWhy && values.counted) notCounted ??= parityWhy;
      let replays;
      if (values.replay) {
        const sessions = buildSessions(rows.filter(r => r.expected_skill === null || results.find(x => x.id === r.id)?.kind === 'skill'), Number(values['replay-sessions']), 30);
        replays = [];
        for (const b of values['replay-budgets']!.split(',').map(Number)) replays.push(await replay(engine, m, sessions, b, turn, name));
      }
      writeFileSync(join(out, `rows-${name}${suffix}.jsonl`), results.map(r => JSON.stringify(r)).join('\n') + '\n');
      report.push({
        setup: name, catalogs, catalog_hash: catalogHash,
        present: Object.fromEntries(Object.entries(m.present).map(([k, v]) => [k, v.length])),
        duplicates: m.duplicates,
        heldout, dev: summarize(results, 'dev'), task_list_share: taskShare, verdict, wave_gate: waveGate,
        per_skill: { measured: skills.length, failing: skills.filter(s => !s.pass), all: skills },
        regression: reg, replay: replays, parity,
        native_listing: setup.harness === 'claude-code' ? estimateListing(m.nativeListing) : null,
      });
      console.error(`${name}${suffix}: right skill ${heldout.skill.k}/${heldout.skill.n}, no-skill blocks ${heldout.noSkill.k}/${heldout.noSkill.n} -> release bars ${verdict.pass ? 'PASS' : 'FAIL'}${waveGate ? `, wave gate ${waveGate.pass ? 'PASS' : 'FAIL'}` : ''}${reg && !('error' in reg) ? ` (${leftOutLine(reg.left_out)})` : ''}`);
    }
    return report;
  };
  let report: Record<string, unknown>[] = [];
  let withSets: Record<string, unknown>[] | null = null;
  let withSetsError: string | null = null;
  try {
    report = await measure(measured, prevDir, work, '');
    if (extraSets && setsWork) {
      try {
        withSets = await measure({ ...measured, gskillsExclude: excludedSkills(sets, extraSets) }, undefined, setsWork, '-with-sets');
      } catch (e) {
        withSetsError = e instanceof Error ? e.message : String(e);
        console.error(`with-sets table not measured: ${withSetsError}`);
      }
    }
  } finally {
    if (!values.keepTmp) for (const d of [work, setsWork, committed]) if (d) rmSync(d, { recursive: true, force: true });
  }
  const receipt = {
    label: values.label, gbrain_version: engine.version(), gbrain_cli_version: cliVersion, engine: engine.kind, counted: !!values.counted && !notCounted, not_counted_reason: notCounted, first: !!values.first, prereg,
    rows: { count: rows.length, sha256: rowsSha, files: values.rows!.map(f => ({ path: f, sha256: fileHash(f) })) },
    keep: { path: values.keep, sha256: fileHash(values.keep!), names: spec.gbrainKeep.length },
    gskills: spec.gskills, previous: prevDir ?? null, setups_left_out: leftOut,
    sets: { path: setsFile, sha256: setsSha, default_size: setsSha ? sets.default!.length : null, with_sets: extraSets },
    settings: { top_k: BARS.topK, top_gate: BARS.topGate, ...(setups.some(s => s.harness === 'openclaw') ? { openclaw: { ...OPENCLAW_TURN, top_gate: BARS.topGate } } : {}) }, gstack_mode: spec.gstackMode,
    ...(setups.some(s => s.crowded) ? { distractors: spec.distractors } : {}),
  };
  writeFileSync(join(out, 'results.json'), JSON.stringify({ receipt, setups: report, with_sets: extraSets && (withSets || withSetsError) ? { sets: extraSets, gates: 'nothing', ...(withSetsError ? { error: withSetsError } : { setups: withSets }) } : null }, null, 2) + '\n');
  writeFileSync(join(out, 'summary.md'), renderSummary(receipt, report, withSets ?? undefined) + (withSetsError ? `\n## With optional sets: ${extraSets!.join(', ')} (not measured)\n\n${withSetsError}\n` : ''));
  process.exitCode = exitCode(report, leftOut.length > 0, !!notCounted);
}

export function renderSummary(receipt: Record<string, unknown>, report: Record<string, unknown>[], withSets?: Record<string, unknown>[]): string {
  const oc = (receipt.settings as { openclaw?: { top_k: number; min_match_strength: string; top_gate: number } } | undefined)?.openclaw;
  const crowded = report.find(r => (r.present as Record<string, number>).distractor > 0);
  const lines = [`# Resolver bench: ${receipt.label}`, '', `GBrain ${receipt.gbrain_version}, top_k ${BARS.topK}, top_gate ${BARS.topGate}, engine ${receipt.engine}.`
    + (oc ? ` The openclaw setups send top_k ${oc.top_k} and min_match_strength ${oc.min_match_strength}, with top_gate ${oc.top_gate}.` : '')
    + (crowded ? ` ${crowded.setup} also has ${(crowded.present as Record<string, number>).distractor} distractor skills in its catalog.` : ''), '',
    '| Setup | Skills present (GBrain, gskills) | Rows left out (skill absent) | Right skill in block (held-out) | 95% CI | Block on no-skill rows | 95% CI | Paired change vs previous run (wave gate) | Release bars |', '|---|---|---|---|---|---|---|---|---|'];
  const pts = (x: number, dir: 'down' | 'up') => pct(x, dir).replace('%', ' pts');
  const tableRow = (r: Record<string, unknown>, paired: string | null) => {
    const h = r.heldout as ReturnType<typeof summarize>;
    const v = r.verdict as { pass: boolean; reasons: string[] };
    const pr = r.present as Record<string, number>;
    return `| ${r.setup} | ${pr.gbrain}, ${pr.gskills} | ${h.absent} | ${h.skill.k}/${h.skill.n} (${pct(h.skill.p, 'down')}) | ${pct(h.skill.lo, 'down')} to ${pct(h.skill.hi, 'up')} | ${h.noSkill.k}/${h.noSkill.n} (${pct(h.noSkill.p, 'up')}) | ${pct(h.noSkill.lo, 'down')} to ${pct(h.noSkill.hi, 'up')} |${paired === null ? '' : ` ${paired} |`} ${v.pass ? 'pass' : 'fail: ' + v.reasons.join('; ')} |`;
  };
  for (const r of report) {
    const g = r.regression as { skill?: PairedDiff; noSkill?: PairedDiff; pass: boolean; error?: string; left_out?: LeftOut } | undefined;
    const paired = !g ? 'no previous run' : g.error ? `could not run: ${g.error}` : `right skill ${pts(g.skill!.diff, 'down')} (${pts(g.skill!.lo, 'down')} to ${pts(g.skill!.hi, 'up')}, n=${g.skill!.n}); no-skill blocks ${pts(g.noSkill!.diff, 'up')} (${pts(g.noSkill!.lo, 'down')} to ${pts(g.noSkill!.hi, 'up')}, n=${g.noSkill!.n}); ${g.pass ? 'within 3 points' : 'worse by more than 3 points'}; ${g.left_out ? leftOutLine(g.left_out) : 'label changes not checked'}`;
    lines.push(tableRow(r, paired));
  }
  const sets = receipt.sets as { path: string; sha256: string | null; default_size: number | null; with_sets: string[] | null } | undefined;
  if (withSets) {
    lines.push('', `## With optional sets: ${sets?.with_sets?.join(', ') || 'none'} (the all-sets table)`, '',
      'The default set plus these sets. Its release-bar verdict is the launch gate\'s all-sets verdict and its rows are the change gate\'s all-sets rows (Amendment 14); it has no paired regression check of its own and does not change the exit code.', '',
      '| Setup | Skills present (GBrain, gskills) | Rows left out (skill absent) | Right skill in block (held-out) | 95% CI | Block on no-skill rows | 95% CI | Release bars (launch gate, all sets) |', '|---|---|---|---|---|---|---|---|');
    for (const r of withSets) lines.push(tableRow(r, null));
  }
  const rows = receipt.rows as { files: Array<{ path: string; sha256: string }> };
  const keep = receipt.keep as { path: string; sha256: string; names: number };
  const left = (receipt.setups_left_out as Array<{ setup: string; reason: string }> | undefined) ?? [];
  lines.push('', `Counted: ${receipt.counted ? 'yes' : 'no'}${receipt.not_counted_reason ? `, because ${receipt.not_counted_reason}` : ''}${receipt.first ? ' (first counted run, no previous run)' : ''}. Previous run: ${receipt.previous ?? 'none'}.`);
  lines.push(`Setups left out: ${left.length ? left.map(l => `${l.setup} (${l.reason})`).join('; ') : 'none'}.`);
  for (const f of rows.files) lines.push(`Rows: ${f.path} (sha256 ${f.sha256.slice(0, 12)})`);
  lines.push(`Kept GBrain skills: ${keep.path} (sha256 ${keep.sha256.slice(0, 12)}, ${keep.names} names)`);
  if (sets) lines.push(sets.sha256 ? `Sets: ${sets.path} (sha256 ${sets.sha256.slice(0, 12)}, default set ${sets.default_size} skills); the gated table is the default set` : `Sets: no sets file at ${sets.path}, so every skill is in the default set`);
  return lines.join('\n') + '\n';
}

if (import.meta.main) main().catch(e => { console.error(`bench: ${e instanceof Error ? e.message : e}`); process.exit(1); });
