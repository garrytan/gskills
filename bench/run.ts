#!/usr/bin/env bun
/**
 * gskills resolver bench: runs GBrain's `gbrain skills resolve` or the local
 * bundled `@gskills/core` resolver (`--engine core`) over labelled rows in
 * each harness setup and judges the result against bench/PREREG.md.
 * Usage: see bench/README.md.
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { assignHalves, loadRows, parseRows, type Row } from './lib/rows.ts';
import { ALL_SETUPS, materialize, OPENCLAW_TURN, parseSetup, setupName, type CatalogSpec, type Materialized, type SetupId } from './lib/topology.ts';
import { cliEngine, computeCoreEngineSha256, coreColdEngine, coreEngine, CORE_ENGINE_DIRS, formatEngineDiagnostic, libEngine, scrubDiagnostic, type Engine, type EngineKind, type TurnOutput } from './lib/engine.ts';
import { perSkill, scoreRow, summarize, type RowResult } from './lib/score.ts';
import { BARS, judge, leftOutLine, regression, type LeftOut } from './lib/bars.ts';
import { estimateListing } from './lib/listing.ts';
import { buildSessions, replay } from './lib/replay.ts';
import { pct, type PairedDiff } from './lib/stats.ts';
import { engineLabel, isGateExcluded, staleRun } from './lib/gate.ts';

const HERE = import.meta.dir;
const REPO = resolve(HERE, '..');

export const BENCH_CORE_EXAMPLE =
  'bun bench/run.ts --engine core --counted --gbrain-skills <gbrain-skills-dir> --gskills skills --gstack-claude <claude-skills> --gstack-codex <codex-skills> $(printf -- "--rows %s " bench/rows/*.jsonl bench/routing/w*/*.jsonl) --sets all --previous <prev-dir> --parity 40 --replay --out <fresh-out-dir>';

export interface EngineSelection {
  engineKind: EngineKind;
  gbrainCmd: string[] | null;
  gbrainSrc?: string;
}

/** Validate --engine / --gbrain / --gbrain-src combinations before doing any work. */
export function resolveEngineSelection(o: { engine?: string; gbrain?: string; 'gbrain-src'?: string }): EngineSelection {
  const raw = o.engine;
  if (raw !== undefined && raw !== 'gbrain' && raw !== 'core') {
    throw new Error(`BENCH_USAGE_ERROR: invalid --engine "${raw}" (valid values: gbrain, core). Example: ${BENCH_CORE_EXAMPLE} (see bench/README.md)`);
  }
  const engineKind: EngineKind = (raw as EngineKind | undefined) ?? 'gbrain';
  if (engineKind === 'core') {
    if (o['gbrain-src'] !== undefined || o.gbrain !== undefined) {
      throw new Error(`BENCH_USAGE_ERROR: --engine core cannot be combined with --gbrain or --gbrain-src. Use --engine core alone (e.g. ${BENCH_CORE_EXAMPLE}), or --engine gbrain --gbrain <command> [--gbrain-src <dir>] (see bench/README.md)`);
    }
    return { engineKind: 'core', gbrainCmd: null };
  }
  const cmd = (o.gbrain ?? 'gbrain').split(' ').filter(Boolean);
  if (!cmd.length) {
    throw new Error('BENCH_USAGE_ERROR: --gbrain must name a non-empty command (see bench/README.md)');
  }
  return { engineKind: 'gbrain', gbrainCmd: cmd, gbrainSrc: o['gbrain-src'] };
}

/** A counted run compares itself with the run before it (PREREG.md, amendment 1); only the first counted run may skip that, and it must say so. */
export function countedRunGuard(o: { counted: boolean; previous?: string; first: boolean; half?: string; engineKind?: EngineKind; setups?: string; parity?: number; gstackClaude?: string; gstackCodex?: string }): void {
  if (o.half !== undefined && o.half !== 'dev') throw new Error(`--half takes only dev: held-out rows are scored by counted runs alone`);
  if (o.counted && o.half) throw new Error('a counted run scores every row; --half dev is for choosing between wordings on development rows');
  if (o.first && o.previous) throw new Error('--first and --previous contradict each other: a first run has no previous run');
  if (o.counted && !o.previous && !o.first) throw new Error('a counted run needs --previous <the previous counted run\'s output folder> for the paired regression check; pass --first only for the first counted run');
  if (o.counted && o.engineKind === 'core' && o.setups !== undefined) {
    throw new Error('BENCH_USAGE_ERROR: a counted --engine core run must not set --setups; remove --setups so all four standard setups are measured (see bench/README.md)');
  }
  if (o.counted && o.engineKind === 'core' && (!o.gstackClaude || !o.gstackCodex)) {
    throw new Error('BENCH_USAGE_ERROR: a counted --engine core run must measure all four standard setups; pass both --gstack-claude and --gstack-codex (see bench/README.md)');
  }
  if (o.counted && o.engineKind === 'core' && (o.parity === undefined || !Number.isInteger(o.parity) || o.parity < 40)) {
    throw new Error('BENCH_USAGE_ERROR: a counted --engine core run needs --parity of at least 40 (see bench/README.md)');
  }
}

export interface GbrainSkillsCheckout {
  path: string;
  rel: string | null;
  commit: string | null;
  tree: string | null;
  clean: boolean;
  repoRoot?: string;
  reason?: string;
}

/** Verify whether --gbrain-skills sits inside a clean git checkout with a recorded commit SHA and subtree OID. */
export function checkGbrainSkillsCheckout(dir: string): GbrainSkillsCheckout {
  const abs = resolve(dir);
  if (!existsSync(abs)) return { path: abs, rel: null, commit: null, tree: null, clean: false, reason: 'folder does not exist' };
  const git = (cwd: string, args: string[]) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  const topRes = git(abs, ['rev-parse', '--show-toplevel']);
  const headRes = git(abs, ['rev-parse', 'HEAD']);
  const top = topRes.stdout.trim();
  const commit = headRes.stdout.trim();
  if (topRes.status !== 0 || headRes.status !== 0 || !top || !/^[0-9a-f]{40}$/.test(commit)) {
    return { path: abs, rel: null, commit: null, tree: null, clean: false, reason: 'not inside a git checkout with a recorded commit' };
  }
  const relRaw = relative(realpathSync(top), realpathSync(abs));
  const rel = relRaw ? relRaw.split(sep).join('/') : '.';
  const treeSpec = rel === '.' ? `${commit}^{tree}` : `${commit}:${rel}`;
  const treeRes = git(top, ['rev-parse', treeSpec]);
  const tree = treeRes.stdout.trim();
  if (treeRes.status !== 0 || !/^[0-9a-f]{40}$/.test(tree)) {
    return { path: abs, rel, commit, tree: null, clean: false, repoRoot: top, reason: `subtree ${rel} is not committed at ${commit.slice(0, 12)}` };
  }
  const diff = git(top, ['diff', '--no-renames', '--name-only', '-z', commit, '--', rel]);
  const extra = git(top, ['ls-files', '--others', '--exclude-standard', '-z', '--', rel]);
  if (diff.status !== 0 || extra.status !== 0) {
    return { path: abs, rel, commit, tree, clean: false, repoRoot: top, reason: 'unable to inspect git cleanliness' };
  }
  const dirty = [...diff.stdout.split('\0'), ...extra.stdout.split('\0')].filter(Boolean);
  if (dirty.length) {
    return { path: abs, rel, commit, tree, clean: false, repoRoot: top, reason: `has uncommitted changes (${dirty.slice(0, 3).join(', ')})` };
  }
  const headAfter = git(top, ['rev-parse', 'HEAD']);
  if (headAfter.status !== 0 || headAfter.stdout.trim() !== commit) {
    return { path: abs, rel, commit, tree, clean: false, repoRoot: top, reason: 'HEAD moved while inspecting checkout' };
  }
  return { path: abs, rel, commit, tree, clean: true, repoRoot: top };
}

/** Exact filenames generated inside --out so cleanup never touches unrelated user files (such as input datasets). */
export function generatedOutputFiles(setups: SetupId[]): Set<string> {
  const names = new Set<string>(['results.json', 'summary.md']);
  for (const s of [...ALL_SETUPS, ...setups]) {
    const n = setupName(s);
    names.add(`rows-${n}.jsonl`);
    names.add(`rows-${n}-with-sets.jsonl`);
  }
  return names;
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
 * Whether a run's evidence is whole, not whether its scores are good (PREREG.md, Amendment 250). 0: every setup was measured on
 * enough rows; `scoreWarnings` names any score that missed. 3: a setup was left out, nothing was measured or there were too few
 * rows. 4: the run doesn't count, a paired check couldn't compare its rows, or a parity check failed.
 */
export function exitCode(report: Array<Record<string, unknown>>, setupsLeftOut: boolean, notCounted = false): 0 | 3 | 4 {
  if (notCounted) return 4;
  for (const r of report) {
    const gate = r.wave_gate as { comparable?: boolean } | null | undefined;
    const parity = r.parity as { mismatches?: string[]; errors?: number } | undefined;
    if ((gate && gate.comparable !== true) || parity?.mismatches?.length || parity?.errors) return 4;
  }
  return !setupsLeftOut && report.length > 0 && report.every(r => (r.verdict as { powered?: boolean }).powered === true) ? 0 : 3;
}

/** One line for each setup whose scores missed the release bars or fell by more than 3 points: shown, never a reason to stop. */
export function scoreWarnings(report: Array<Record<string, unknown>>): string[] {
  return report.flatMap(r => {
    const verdict = r.verdict as { pass: boolean; reasons: string[] };
    const gate = r.wave_gate as { pass: boolean; reasons: string[] } | null | undefined;
    return [
      ...(verdict.pass ? [] : [`${r.setup}: below the release bars: ${verdict.reasons.join('; ')}`]),
      ...(!gate || gate.pass ? [] : [`${r.setup}: 3-point check against the previous run: ${gate.reasons.join('; ')}`]),
    ];
  });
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
 * For --engine core, packages/core/ and lib/core/ must also have zero dirty files.
 */
export function preregReceipt(counted: boolean, repo = REPO, opts?: { engineKind?: EngineKind }) {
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
  if (counted && opts?.engineKind === 'core') {
    const coreDiff = git(['diff', '--no-renames', '--name-only', '-z', 'HEAD', '--', 'packages/core', 'lib/core']);
    const coreUntracked = git(['ls-files', '--others', '--exclude-standard', '-z', '--', 'packages/core', 'lib/core']);
    if (coreDiff.status !== 0 || coreUntracked.status !== 0) {
      throw new Error('a counted --engine core run could not verify git cleanliness of packages/core/ and lib/core/');
    }
    const dirtyCore = [...new Set([...coreDiff.stdout.split('\0'), ...coreUntracked.stdout.split('\0')].filter(Boolean))];
    if (dirtyCore.length) {
      throw new Error('a counted --engine core run needs packages/core/ and lib/core/ committed and unchanged; commit them first (' + dirtyCore.slice(0, 5).join(', ') + (dirtyCore.length > 5 ? ' and ' + (dirtyCore.length - 5) + ' more' : '') + ')');
    }
    if (!computeCoreEngineSha256(repo)) {
      throw new Error('a counted --engine core run requires packages/core/src/resolver/ and lib/core/resolver.js in this repository');
    }
  }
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

/** Refuse any symlink inside an extracted subtree whose target escapes that root. */
function assertNoEscapingSymlinks(rootDir: string): void {
  const rootCanon = realpathSync(rootDir);
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        const rawTarget = readlinkSync(abs);
        const resolved = resolve(dirname(abs), rawTarget);
        const insideLogical = resolved === rootCanon || resolved.startsWith(rootCanon + sep);
        let insideReal = insideLogical;
        if (insideLogical && existsSync(resolved)) {
          const targetCanon = realpathSync(resolved);
          insideReal = targetCanon === rootCanon || targetCanon.startsWith(rootCanon + sep);
        }
        if (!insideLogical || !insideReal) {
          throw new Error(`BENCH_GBRAIN_SKILLS_SYMLINK: refusing symlink escaping pinned gbrain_skills subtree: ${relative(rootCanon, abs)}`);
        }
      } else if (ent.isDirectory()) {
        walk(abs);
      }
    }
  };
  walk(rootCanon);
}

/** Extract one pinned subtree from an external git checkout at a recorded commit into a fresh folder. */
export function committedSubtree(repoRoot: string, commit: string, rel: string, into: string): string {
  mkdirSync(into, { recursive: true });
  const args = rel === '.' ? ['archive', '--format=tar', commit] : ['archive', '--format=tar', commit, '--', rel];
  const archive = spawnSync('git', ['-C', repoRoot, ...args], { maxBuffer: 1 << 30 });
  if (archive.status !== 0) throw new Error('cannot read ' + rel + ' at ' + commit.slice(0, 12) + ': ' + archive.stderr.toString().trim());
  const tar = spawnSync('tar', ['-x', '-C', into], { input: archive.stdout });
  if (tar.status !== 0) throw new Error('cannot extract ' + rel + ': ' + tar.stderr.toString().trim());
  const dest = rel === '.' ? into : join(into, rel);
  assertNoEscapingSymlinks(dest);
  return dest;
}

/** What a counted run measures: the in-repo gskills folders, for a crowded setup the distractor folder, and (when pinned) the external GBrain skills subtree, each extracted from the commit it records (Amendments 14 and 15). */
export function measuredSpec(
  spec: CatalogSpec,
  setups: SetupId[],
  head: string,
  into: string,
  repo = REPO,
  gbrainCheckout?: GbrainSkillsCheckout | null,
): CatalogSpec {
  const crowded = setups.some(s => s.crowded) && spec.distractors;
  const gbrainSkills = gbrainCheckout?.clean && gbrainCheckout.repoRoot && gbrainCheckout.commit && gbrainCheckout.rel
    ? committedSubtree(gbrainCheckout.repoRoot, gbrainCheckout.commit, gbrainCheckout.rel, join(into, '_gbrain-skills'))
    : spec.gbrainSkills;
  return { ...spec, gbrainSkills, gskills: committedFolders(head, spec.gskills, into, repo), ...(crowded ? { distractors: committedFolders(head, [spec.distractors!], into, repo)[0] } : {}) };
}

export interface ParityRowComparison {
  ok: boolean;
  errored: boolean;
  reasons: string[];
}

/**
 * Canonical warm-vs-cold parity check on one row: requires zero errors on both
 * sides (even when the expected block is empty), identical block bytes,
 * identical ordered suggestions[].id and suggestions[].catalog, and identical
 * canonical scoreRow() outcomes (kind, hit, rank, suggested, block_reason).
 */
export function compareParityRow(m: Materialized, row: Row, warm: TurnOutput, cold: TurnOutput): ParityRowComparison {
  const reasons: string[] = [];
  let errored = false;
  if (warm.error) { errored = true; reasons.push(`warm error ${warm.error.code}`); }
  if (cold.error) { errored = true; reasons.push(`cold error ${cold.error.code}`); }
  if (warm.block !== cold.block) reasons.push('block differs');
  const warmIds = warm.suggestions.map(s => s.id);
  const coldIds = cold.suggestions.map(s => s.id);
  if (JSON.stringify(warmIds) !== JSON.stringify(coldIds)) reasons.push('suggestion ids differ');
  const warmCats = warm.suggestions.map(s => s.catalog);
  const coldCats = cold.suggestions.map(s => s.catalog);
  if (JSON.stringify(warmCats) !== JSON.stringify(coldCats)) reasons.push('suggestion catalogs differ');
  const srWarm = scoreRow(m, row, warm);
  const srCold = scoreRow(m, row, cold);
  if (
    srWarm.block !== srCold.block
    || srWarm.kind !== srCold.kind
    || srWarm.hit !== srCold.hit
    || srWarm.rank !== srCold.rank
    || JSON.stringify(srWarm.suggested) !== JSON.stringify(srCold.suggested)
    || srWarm.block_reason !== srCold.block_reason
    || srWarm.block_tokens !== srCold.block_tokens
  ) {
    reasons.push(srWarm.block_tokens !== srCold.block_tokens ? `block_tokens differs (${srWarm.block_tokens} vs ${srCold.block_tokens})` : 'canonical scoreRow differs');
  }
  return { ok: reasons.length === 0, errored, reasons };
}

/** A parity mismatch or parity error fails the setup's verdict and wave gate and is the reason the run does not count, whether or not it has a previous run. */
export function parityFailure(setup: string, parity: { mismatches: string[]; errors?: number } | undefined, verdict: { pass: boolean; reasons: string[] }, waveGate: { pass: boolean; reasons: string[] } | null): string | null {
  const hasMismatch = Boolean(parity?.mismatches?.length);
  const errorCount = typeof parity?.errors === 'number' ? parity.errors : 0;
  if (!hasMismatch && errorCount <= 0) return null;
  const why = hasMismatch
    ? `in-process results differ from the CLI on ${setup}'s rows ${parity!.mismatches.join(', ')}, so this run does not count (PREREG.md, amendment 15)${errorCount > 0 ? ` (${errorCount} parity error(s))` : ''}`
    : `parity check hit ${errorCount} error(s) on ${setup}, so this run does not count (PREREG.md, amendment 15)`;
  verdict.pass = false;
  verdict.reasons.push(why);
  if (waveGate) { waveGate.pass = false; waveGate.reasons.push(why); }
  return why;
}

async function main() {
  const { values } = parseArgs({
    options: {
      engine: { type: 'string' },
      applicability: { type: 'string', default: 'on' },
      gbrain: { type: 'string' },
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
  const selection = resolveEngineSelection({ engine: values.engine, gbrain: values.gbrain, 'gbrain-src': values['gbrain-src'] });
  const need = (k: string, v: unknown) => {
    if (!v || (Array.isArray(v) && !v.length)) {
      throw new Error(`BENCH_USAGE_ERROR: --${k} is required (see bench/README.md)`);
    }
  };
  need('gbrain-skills', values['gbrain-skills']); need('rows', values.rows); need('out', values.out);
  const parityCount = Number(values.parity);
  if (!Number.isInteger(parityCount) || parityCount < 0) {
    throw new Error(`BENCH_USAGE_ERROR: --parity must be a non-negative integer (got "${values.parity}"; see bench/README.md)`);
  }
  countedRunGuard({
    counted: !!values.counted,
    previous: values.previous,
    first: !!values.first,
    half: values.half,
    engineKind: selection.engineKind,
    setups: values.setups,
    parity: parityCount,
    gstackClaude: values['gstack-claude'],
    gstackCodex: values['gstack-codex'],
  });
  const gbrainSkillsInfo = selection.engineKind === 'core' ? checkGbrainSkillsCheckout(values['gbrain-skills']!) : null;
  if (values.counted && selection.engineKind === 'core' && (!gbrainSkillsInfo?.commit || !gbrainSkillsInfo.clean)) {
    throw new Error(`a counted --engine core run needs --gbrain-skills to point to a clean pinned git checkout (${gbrainSkillsInfo?.reason ?? 'unknown'})`);
  }
  const prereg = preregReceipt(!!values.counted, REPO, { engineKind: selection.engineKind });

  let engine: Engine;
  let parityEngine: Engine | null = null;
  let cliVersion: string | null = null;
  const rawApplicability = String(values.applicability ?? 'on').trim().toLowerCase();
  if (rawApplicability !== 'on' && rawApplicability !== 'off') {
    throw new Error(`BENCH_USAGE_ERROR: invalid --applicability "${values.applicability}" (valid values: on, off)`);
  }
  const applicabilityLayer: 'on' | 'off' = rawApplicability;
  if (selection.engineKind === 'core') {
    engine = await coreEngine(REPO, { applicabilityLayer });
    parityEngine = parityCount > 0 ? await coreColdEngine(REPO, { applicabilityLayer }) : null;
  } else {
    const cmd = selection.gbrainCmd!;
    engine = selection.gbrainSrc ? await libEngine(cmd, resolve(selection.gbrainSrc)) : cliEngine(cmd);
    parityEngine = selection.gbrainSrc && parityCount > 0 ? cliEngine(cmd) : null;
    cliVersion = selection.gbrainSrc
      ? (cliEngine(cmd).rawVersion?.() ?? cliEngine(cmd).version())
      : (engine.rawVersion?.() ?? engine.version());
    if (selection.gbrainSrc) {
      if (!cliVersion.includes(engine.version())) throw new Error(`--gbrain reports "${cliVersion}" but --gbrain-src is ${engine.version()}; point both at the same GBrain release`);
      if (values.counted && !parityEngine) throw new Error('a counted in-process run needs --parity of at least 1 (PREREG.md: the in-process resolver is checked against the CLI)');
    }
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
  if (values.counted && selection.engineKind === 'core' && (leftOut.length > 0 || setups.length !== 4)) {
    throw new Error(`BENCH_USAGE_ERROR: a counted --engine core run must measure all four standard setups (missing: ${leftOut.map(l => `${l.setup} (${l.reason})`).join('; ') || 'incomplete setup list'}; pass --gstack-claude and --gstack-codex; see bench/README.md)`);
  }
  if (leftOut.length) console.error(`setups left out: ${leftOut.map(l => `${l.setup} (${l.reason})`).join('; ')}`);
  const out = resolve(values.out!);
  mkdirSync(out, { recursive: true });
  const outCanon = realpathSync(out);
  const generated = generatedOutputFiles(setups);
  const prevDir = values.previous && resolve(values.previous);
  if (prevDir && existsSync(prevDir) && realpathSync(prevDir) === outCanon) {
    throw new Error('--previous and --out are the same folder; the run would overwrite the run it compares with');
  }
  if (values.counted && prevDir) {
    if (!previousWasCounted(prevDir)) throw new Error(`--previous ${prevDir} is not a finished deterministic counted run (its results.json is missing, not marked counted, or excluded from the gate)`);
    const missing = missingPreviousRows(prevDir, setups);
    if (missing.length) throw new Error(`--previous ${prevDir} has no rows file for ${missing.join(', ')}; a counted run needs the previous run's rows for every setup it measures`);
  }
  const inputFiles = [...values.rows!, values.keep!, setsFile].filter(f => existsSync(f));
  for (const f of inputFiles) {
    const absInput = resolve(f);
    const parentCanon = realpathSync(dirname(absInput));
    const entryCanon = join(parentCanon, basename(absInput));
    const targetCanon = realpathSync(absInput);
    for (const gen of generated) {
      const genEntry = join(outCanon, gen);
      let genTarget: string | null = null;
      if (existsSync(genEntry)) {
        try { genTarget = realpathSync(genEntry); } catch { genTarget = null; }
      }
      if (entryCanon === genEntry || targetCanon === genEntry || (genTarget !== null && targetCanon === genTarget)) {
        throw new Error(`BENCH_USAGE_ERROR: input file ${f} collides with generated output ${gen} in ${out}; pass a fresh --out directory`);
      }
    }
  }
  for (const f of readdirSync(out)) if (generated.has(f)) rmSync(join(out, f), { force: true });
  const work = mkdtempSync(join(tmpdir(), 'gskills-bench-'));
  const committed = values.counted ? mkdtempSync(join(tmpdir(), 'gskills-bench-')) : null;
  const measured: CatalogSpec = committed ? measuredSpec(spec, setups, prereg.head!, committed, REPO, gbrainSkillsInfo) : spec;
  const setsWork = extraSets && mkdtempSync(join(tmpdir(), 'gskills-bench-'));
  let prevLabels: Map<string, string[]> | undefined;
  const measure = async (spec: CatalogSpec, prevDir: string | undefined, root: string, suffix: string) => {
    const report: Record<string, unknown>[] = [];
    for (const setup of setups) {
      const name = setupName(setup);
      const m: Materialized = materialize(join(root, name), setup, spec);
      const turn = { harness: setup.harness, top_k: BARS.topK, top_gate: BARS.topGate, ...(setup.harness === 'openclaw' ? OPENCLAW_TURN : {}) };
      try {
        for (const c of m.catalogs) await engine.build(m.gbrainHome, c.build);
        const catalogs = m.catalogs.map(c => c.name);
        const sample = parityEngine
          ? rows.filter((_, i) => i % Math.max(1, Math.floor(rows.length / parityCount)) === 0).slice(0, parityCount)
          : [];
        const sampleIds = new Set(sample.map(r => r.id));
        const warmSamples = new Map<string, TurnOutput>();
        const results: RowResult[] = [];
        let catalogHash = '';
        for (const row of rows) {
          const o = await engine.resolve(m.gbrainHome, catalogs, { message: row.intent, ...turn });
          if (o.error) {
            throw new Error(formatEngineDiagnostic({
              code: o.error.code,
              op: 'resolve',
              engine: engine.kind,
              engineVersion: engine.engineVersion(),
              setup: name,
              rowId: row.id,
              detail: o.error.message ?? `resolver error ${o.error.code}`,
            }));
          }
          if (sampleIds.has(row.id)) warmSamples.set(row.id, o);
          catalogHash = o.catalog_hash;
          results.push(scoreRow(m, row, o));
        }
        let parity: { checked: number; mismatches: string[]; errors: number } | undefined;
        if (parityEngine) {
          const mismatches: string[] = [];
          let errors = 0;
          for (const row of sample) {
            try {
              const a = warmSamples.get(row.id)!;
              const b = await parityEngine.resolve(m.gbrainHome, catalogs, { message: row.intent, ...turn });
              const cmp = compareParityRow(m, row, a, b);
              if (cmp.errored) errors++;
              if (!cmp.ok) {
                mismatches.push(row.id);
                console.error(formatEngineDiagnostic({
                  code: cmp.errored ? 'BENCH_PARITY_ERROR' : 'BENCH_PARITY_MISMATCH',
                  op: 'parity',
                  engine: engine.kind,
                  engineVersion: engine.engineVersion(),
                  setup: name,
                  rowId: row.id,
                  detail: cmp.reasons.join('; '),
                }));
              }
            } catch (err) {
              errors++;
              mismatches.push(row.id);
              console.error(formatEngineDiagnostic({
                code: 'BENCH_PARITY_ERROR',
                op: 'parity',
                engine: engine.kind,
                engineVersion: engine.engineVersion(),
                setup: name,
                rowId: row.id,
                detail: err instanceof Error ? err.message : String(err),
              }));
            }
          }
          parity = { checked: sample.length, mismatches, errors };
          if (values.counted && selection.engineKind === 'core' && sample.length < 40) {
            notCounted ??= `${name} checked only ${sample.length} parity rows (need at least 40)`;
          }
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
        const waveGate = !reg ? null : { pass: reg.pass, comparable: !('error' in reg) && reg.comparable, reasons: 'error' in reg ? [`regression check could not run: ${reg.error}`] : reg.reasons };
        const parityWhy = parityFailure(name, parity, verdict, waveGate);
        if (parityWhy && values.counted) notCounted ??= parityWhy;
        let replays;
        if (values.replay) {
          await engine.close();
          const sessions = buildSessions(rows.filter(r => r.expected_skill === null || results.find(x => x.id === r.id)?.kind === 'skill'), Number(values['replay-sessions']), 30);
          replays = [];
          for (const b of values['replay-budgets']!.split(',').map(Number)) {
            try {
              replays.push(await replay(engine, m, sessions, b, turn, name));
            } finally {
              await engine.close();
            }
          }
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
      } finally {
        await engine.close();
      }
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
        withSetsError = scrubDiagnostic(e instanceof Error ? e.message : String(e));
        console.error(`with-sets table not measured: ${withSetsError}`);
        if (values.counted) {
          notCounted ??= `with-sets table failed (${withSetsError}); fix the named cause and retry into a fresh --out directory`;
          console.error('Partial output is uncounted; fix the named cause and retry into a fresh --out directory.');
        }
      }
    }
  } finally {
    await engine.close();
    if (parityEngine) await parityEngine.close();
    if (!values.keepTmp) for (const d of [work, setsWork, committed]) if (d) rmSync(d, { recursive: true, force: true });
  }
  const receipt = {
    label: values.label,
    engine_kind: engine.engineKind,
    engine_version: engine.engineVersion(),
    engine_sha256: engine.engineSha256(),
    gbrain_version: engine.engineKind === 'core' ? null : engine.version(),
    gbrain_cli_version: engine.engineKind === 'core' ? null : cliVersion,
    engine: engine.kind,
    ...(gbrainSkillsInfo ? { gbrain_skills: { path: gbrainSkillsInfo.path, rel: gbrainSkillsInfo.rel, commit: gbrainSkillsInfo.commit, tree: gbrainSkillsInfo.tree, clean: gbrainSkillsInfo.clean } } : {}),
    counted: !!values.counted && !notCounted,
    not_counted_reason: notCounted,
    first: !!values.first,
    prereg,
    rows: { count: rows.length, sha256: rowsSha, files: values.rows!.map(f => ({ path: f, sha256: fileHash(f) })) },
    keep: { path: values.keep, sha256: fileHash(values.keep!), names: spec.gbrainKeep.length },
    gskills: spec.gskills, previous: prevDir ?? null, setups_left_out: leftOut,
    sets: { path: setsFile, sha256: setsSha, default_size: setsSha ? sets.default!.length : null, with_sets: extraSets },
    settings: { top_k: BARS.topK, top_gate: BARS.topGate, ...(selection.engineKind === 'core' ? { applicability_layer: applicabilityLayer } : {}), ...(setups.some(s => s.harness === 'openclaw') ? { openclaw: { ...OPENCLAW_TURN, top_gate: BARS.topGate } } : {}) }, gstack_mode: spec.gstackMode,
    ...(setups.some(s => s.crowded) ? { distractors: spec.distractors } : {}),
  };
  writeFileSync(join(out, 'results.json'), JSON.stringify({ receipt, setups: report, with_sets: extraSets && (withSets || withSetsError) ? { sets: extraSets, gates: 'nothing', ...(withSetsError ? { error: withSetsError } : { setups: withSets }) } : null }, null, 2) + '\n');
  writeFileSync(join(out, 'summary.md'), renderSummary(receipt, report, withSets ?? undefined) + (withSetsError ? `\n## With optional sets: ${extraSets!.join(', ')} (not measured)\n\n${withSetsError}\n` : ''));
  for (const w of scoreWarnings(report)) console.error(`warning: ${w}`);
  process.exitCode = values.counted && withSetsError ? 1 : exitCode(report, leftOut.length > 0, !!notCounted);
}

export function renderSummary(receipt: Record<string, unknown>, report: Record<string, unknown>[], withSets?: Record<string, unknown>[]): string {
  const oc = (receipt.settings as { openclaw?: { top_k: number; min_match_strength: string; top_gate: number } } | undefined)?.openclaw;
  const crowded = report.find(r => (r.present as Record<string, number>).distractor > 0);
  const lines = [`# Resolver bench: ${receipt.label}`, '', `${engineLabel(receipt)}, top_k ${BARS.topK}, top_gate ${BARS.topGate}, engine ${receipt.engine}.`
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

if (import.meta.main) {
  main().catch(e => {
    const raw = e instanceof Error ? e.message : String(e);
    const scrubbed = scrubDiagnostic(raw, 2000);
    console.error(`bench: ${scrubbed}`);
    if (!scrubbed.startsWith('BENCH_USAGE_ERROR:')) {
      console.error('Partial output is uncounted; fix the named cause and retry into a fresh --out directory.');
    }
    process.exit(1);
  });
}
