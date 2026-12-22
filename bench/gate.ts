#!/usr/bin/env bun
/**
 * The change gate (bench/PREREG.md, Amendment 13): may this change merge? It compares a counted run with the qualified baseline
 * named in bench/gate.json, on the baseline's held-out rows, for the default install and the install with every optional set,
 * in all four setups. Usage, from the repository root:
 *
 *   bun bench/gate.ts <candidate run folder> [--sets-dir <folder>] [--config bench/gate.json]
 *   bun bench/gate.ts <candidate run folder> --bridge-base <defaultDir> --bridge-all-sets <allSetsDir> [--sets-dir <folder>] [--config bench/gate.json]
 *
 * The candidate folder holds a counted run's rows-<setup>.jsonl files; its rows-<setup>-with-sets.jsonl files (a run with
 * --sets all) are read for the second install, or from --sets-dir when that table came from a separate run.
 * Exit 0: the evidence can be trusted. A score over the limit, or a run older than the tree or the baseline's engine, prints a
 * warning and still exits 0 (Amendment 250). 4: the evidence can't be trusted: the candidate isn't counted, contradicts its own
 * receipt, was counted with --first, or lacks rows, a setup or an optional set. 1: an error.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { previousLabels, readSets } from './run.ts';
import { computeCoreEngineSha256 } from './lib/engine.ts';
import { carriedPoints, changeGate, engineIdentity, engineLabel, GATE_INPUTS, INSTALLS, isGateExcluded, isReportOnly, recordedTree, sameEngine, SETUPS, staleRun, validateConfig, type GateConfig, type GateRow, type RateGate, type SetupGate } from './lib/gate.ts';

const REPO = resolve(import.meta.dir, '..');

const readJson = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const readRows = (f: string): GateRow[] => readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

const CORE_VERSION_RE = /^@gskills\/core@\d+\.\d+\.\d+(?:[-+][^\s]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;

const coreVersionCache = new Map<string, { exact: string | null; pkgVer: string } | null>();

/** Read exact @gskills/core@<pkgVersion>+r<rankerVersion> from the tree being gated (cached per repo + engine sha). */
function expectedCoreEngineVersion(repo: string): { exact: string | null; pkgVer: string } | null {
  const pkgPath = join(repo, 'packages', 'core', 'package.json');
  const bundlePath = join(repo, 'lib', 'core', 'resolver.js');
  if (!existsSync(pkgPath)) return null;
  const pkgVer = String(readJson(pkgPath)?.version ?? '');
  if (!pkgVer) return null;
  let sha = '';
  try { sha = computeCoreEngineSha256(repo) ?? ''; } catch { sha = ''; }
  const cacheKey = `${resolve(repo)}\0${pkgVer}\0${sha}`;
  if (coreVersionCache.has(cacheKey)) return coreVersionCache.get(cacheKey)!;
  let rankerVer: number | null = null;
  if (existsSync(bundlePath)) {
    const probe = spawnSync('node', [
      '--input-type=module',
      '-e',
      `import { errorTurnOutput, ResolverError } from ${JSON.stringify(pathToFileURL(bundlePath).href)}; const o = errorTurnOutput(new ResolverError('p','p',{suggestion:'p'}), { hostVersion: ${JSON.stringify(pkgVer)} }); process.stdout.write(String(o?.ranker?.version ?? ''));`,
    ], { encoding: 'utf8', timeout: 10_000 });
    if (probe.status === 0 && /^\d+$/.test(probe.stdout.trim())) {
      rankerVer = Number(probe.stdout.trim());
    }
  }
  const result = { exact: rankerVer !== null ? `@gskills/core@${pkgVer}+r${rankerVer}` : null, pkgVer };
  coreVersionCache.set(cacheKey, result);
  return result;
}

function checkSetupTable(table: unknown, label: string, tableName: string, why: string[]): any[] {
  if (!Array.isArray(table)) {
    why.push(label + ' has invalid ' + tableName + ' setups list');
    return [];
  }
  const counts = new Map<string, number>();
  for (const s of table) {
    const name = typeof s?.setup === 'string' ? s.setup : '';
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  for (const s of SETUPS) {
    const c = counts.get(s) ?? 0;
    if (c === 0) why.push(label + ' did not measure ' + s + (tableName === 'default' ? '' : ' in ' + tableName));
    else if (c > 1) why.push(label + ' measured ' + s + ' multiple times in ' + tableName);
  }
  return table;
}

/** Why a run can't be the qualified baseline (Amendment 13, item 2), or an empty list. */
export function unqualified(results: any, label: string): string[] {
  const why: string[] = [];
  const r = results?.receipt;
  if (!r?.counted) why.push(label + ' is not a counted run');
  if (isGateExcluded(r)) why.push(label + ' is excluded from the deterministic change gate');
  if (r?.setups_left_out?.length) why.push(label + ' left out ' + r.setups_left_out.map((s: any) => s.setup).join(', '));
  const defaultSetups = checkSetupTable(results?.setups, label, 'default', why);
  const withSetsSetups = results?.with_sets !== undefined && results?.with_sets !== null
    ? checkSetupTable(results.with_sets.setups, label, 'with_sets', why)
    : [];
  const allSetups = [...defaultSetups, ...withSetsSetups];
  const eng = engineIdentity(r);

  if (eng.kind === 'core') {
    if (r?.gbrain_version !== null && r?.gbrain_version !== undefined) {
      why.push(label + ' must record gbrain_version: null for engine_kind core');
    }
    if (!eng.version || !CORE_VERSION_RE.test(eng.version)) {
      why.push(label + ' names no valid @gskills/core engine_version');
    }
    if (!eng.sha256 || !SHA256_RE.test(eng.sha256)) {
      why.push(label + ' records no valid engine_sha256');
    }
    if (r?.gbrain_skills?.clean !== true || !COMMIT_RE.test(String(eng.gbrainSkillsCommit ?? '')) || !COMMIT_RE.test(String(eng.gbrainSkillsTree ?? ''))) {
      why.push(label + ' records no clean pinned gbrain_skills commit and subtree');
    }
    const appLayer = r?.settings?.applicability_layer;
    if (appLayer !== undefined && appLayer !== 'on') {
      why.push(label + ' recorded applicability_layer=' + JSON.stringify(appLayer) + ' (counted default-ON runs must use applicability_layer: "on")');
    }
    for (const s of allSetups) {
      if (!s.parity || typeof s.parity.checked !== 'number' || s.parity.checked < 40) {
        why.push(label + ' ' + s.setup + ' checked fewer than 40 parity rows (' + String(s.parity?.checked ?? 0) + ')');
      }
      if (!Array.isArray(s.parity?.mismatches)) {
        why.push(label + ' ' + s.setup + ' is missing parity.mismatches array');
      } else if (s.parity.mismatches.length > 0) {
        why.push(label + ' ' + s.setup + ' differs from the CLI on ' + s.parity.mismatches.length + ' rows');
      }
      if (s.parity?.errors !== 0) {
        why.push(label + ' ' + s.setup + ' did not record parity.errors === 0');
      }
    }
  } else if (eng.kind === 'gbrain') {
    for (const s of allSetups) {
      if (s.parity?.mismatches?.length) {
        why.push(label + ' ' + s.setup + ' differs from the CLI on ' + s.parity.mismatches.length + ' rows');
      }
      if (typeof s.parity?.errors === 'number' && s.parity.errors > 0) {
        why.push(label + ' ' + s.setup + ' had ' + s.parity.errors + ' parity errors');
      }
    }
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(String(r?.gbrain_version ?? ''))) {
      why.push(label + ' names no GBrain release');
    }
    if (r?.engine_version !== undefined && r.engine_version !== 'gbrain@' + r.gbrain_version) {
      why.push(label + ' has inconsistent engine_version and gbrain_version');
    }
  } else {
    why.push(label + ' names unknown engine_kind ' + JSON.stringify(r?.engine_kind));
  }
  return why;
}

const fileSha256 = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex');

/** The optional sets sets.json names, in file order. */
const optionalSets = (dir: string) => Object.keys(readSets(join(dir, 'sets.json')).sets).filter(s => s !== 'default');

/**
 * Where a receipt contradicts the commit it records: another sets file, coverage file or core engine than that commit holds, or an
 * all-sets table without one of that commit's optional sets. An older run is only reported, so this is what stops a false one,
 * and it reads the recorded commit alone: nothing in the tree being gated can excuse a mismatch.
 */
export function receiptProblems(results: any, label: string, tree = REPO): string[] {
  const r = results?.receipt, dir = recordedTree(r?.prereg?.head, tree);
  if (!dir) return ['GATE_RECEIPT_UNREADABLE: cannot read the commit ' + label + ' records, so its receipt cannot be checked'];
  try {
    const why: string[] = [];
    const differs = (what: string) => why.push('GATE_RECEIPT_MISMATCH: ' + label + ' records ' + what + ' than the commit it was measured at');
    if (fileSha256(join(dir, 'sets.json')) !== r.sets?.sha256) differs('another sets.json');
    if (fileSha256(join(dir, GATE_INPUTS[2]!)) !== r.keep?.sha256) differs('another coverage file');
    const eng = engineIdentity(r);
    if (eng.kind === 'core') {
      if (computeCoreEngineSha256(dir) !== eng.sha256) differs('another core engine');
      const own = expectedCoreEngineVersion(dir);
      if (!own || (own.exact ? eng.version !== own.exact : !eng.version?.startsWith(`@gskills/core@${own.pkgVer}+r`))) differs('another engine version (' + eng.version + ')');
    }
    if (results.with_sets?.setups) {
      const installed: string[] = r.sets?.with_sets ?? [];
      const left = optionalSets(dir).filter(s => !installed.includes(s));
      if (left.length) why.push('GATE_SETS_PARTIAL: the table with every optional set left out ' + left.join(', ') + ', so it cannot stand for the install with every set');
    }
    return why;
  } catch (e) {
    return ['GATE_RECEIPT_UNREADABLE: cannot check ' + label + '\'s receipt against its commit: ' + (e instanceof Error ? e.message : e)];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Why a candidate run can't be judged: the baseline's conditions, plus that it measured this repository's skills folder, sets.json and coverage file in the tree being gated. */
export function candidateProblems(results: any, label: string, repo = REPO, opts?: { allowFirst?: boolean }): string[] {
  const why = unqualified(results, label);
  const r = results?.receipt;
  const gskills: string[] = r?.gskills ?? [];
  if (gskills.length !== 1 || (gskills[0] !== 'skills' && gskills[0] !== join(repo, 'skills'))) why.push(label + ' measured skills from ' + JSON.stringify(gskills) + ', not this repository\'s skills folder');
  if (r?.sets?.path !== 'sets.json' && r?.sets?.path !== join(repo, 'sets.json')) why.push(label + ' read its sets from ' + r?.sets?.path + ', not sets.json');
  if (fileSha256(join(repo, 'sets.json')) !== r?.sets?.sha256) why.push('GATE_SETS_STALE: ' + label + '\'s sets file differs from the sets.json being gated');
  if (r?.keep?.path !== GATE_INPUTS[2] && r?.keep?.path !== join(repo, GATE_INPUTS[2]!)) why.push(label + ' read its coverage file from ' + r?.keep?.path + ', not ' + GATE_INPUTS[2]);
  if (r?.first && !opts?.allowFirst) why.push('GATE_RUN_FIRST: ' + label + ' was counted with --first, so it skipped the 3-point check against the previous run; a --first run, such as a reset\'s bridge, becomes a baseline only when a dated amendment names it in bench/gate.json (Amendment 14)');
  const eng = engineIdentity(r);
  if (eng.kind === 'core' && eng.version) {
    const expected = expectedCoreEngineVersion(repo);
    if (expected?.exact && eng.version !== expected.exact) {
      why.push('GATE_ENGINE_STALE: ' + label + ' ran on ' + eng.version + ', but the tree being gated ships ' + expected.exact);
    } else if (expected && !expected.exact && !eng.version.startsWith(`@gskills/core@${expected.pkgVer}+r`)) {
      why.push('GATE_ENGINE_STALE: ' + label + ' ran on ' + eng.version + ', but packages/core/package.json in the tree being gated is ' + expected.pkgVer);
    }
  }
  const stale = staleRun(r?.prereg?.head, label, repo, eng.kind === 'core' ? { engineKind: 'core', engineSha256: eng.sha256 } : undefined);
  return [...why, ...stale, ...receiptProblems(results, label, repo)];
}

export const pts = (x: number, up: boolean) => (up ? Math.ceil(x * 100 - 1e-9) : Math.floor(x * 100 + 1e-9)) / 100;
export const fmt = (x: number) => (x > 0 ? '+' : '') + x.toFixed(2);
function line(name: string, g: RateGate, limit: number): string {
  const room = Math.floor(((limit - g.carried) * g.n) / 100 + 1e-9);
  return name + ': ' + g.awayRows + ' of ' + g.n + ' rows away (' + fmt(pts(g.away, true)) + ' points; paired 95% interval ' + fmt(pts(g.interval[0], false)) + ' to ' + fmt(pts(g.interval[1], true)) + ')'
    + ', carried ' + fmt(pts(g.carried, true)) + ', total ' + fmt(pts(g.total, true)) + ' points of ' + limit + ' allowed (' + room + ' rows) -> ' + (g.pass ? 'pass' : 'FAIL');
}

/** One line for each rate over the limit and each note, for a verdict that reports without blocking. */
export function gateWarnings(notes: string[], report: Record<string, Record<string, SetupGate>>): string[] {
  const over: string[] = [];
  for (const install of INSTALLS) for (const setup of SETUPS) {
    const g = report[install]![setup]!;
    for (const [name, r] of [['right skill', g.rightSkill], ['a skill shown when none was needed', g.shownWhenNone]] as const) {
      if (!r.pass) over.push(install + ' ' + setup + ', ' + name + ': ' + fmt(pts(r.total, true)) + ' points away from the bars, over the limit');
    }
  }
  return [...over, ...notes];
}

type CarryTable = Record<string, Record<string, { rightSkill: number; shownWhenNone: number }>>;

function computeIntermediateCarry(
  activeDir: string,
  activeAllDir: string,
  baseDir: string,
  baseAllDir: string,
  baseSegments: GateConfig['segments'],
  cfg: GateConfig,
  repo: string,
): CarryTable {
  const activeLabels = previousLabels(activeDir, repo);
  const bridgeLabels = previousLabels(baseDir, repo);
  const out: CarryTable = { default: {}, 'all-sets': {} };
  for (const setup of SETUPS) {
    const f = (dir: string, suffix = '') => join(dir, 'rows-' + setup + suffix + '.jsonl');
    const activeSide = { rows: readRows(f(activeDir)), withSets: readRows(f(activeAllDir, '-with-sets')), labels: activeLabels };
    const bridgeSide = { rows: readRows(f(baseDir)), withSets: readRows(f(baseAllDir, '-with-sets')), labels: bridgeLabels };
    for (const install of INSTALLS) {
      const segCarried = {
        rightSkill: carriedPoints(baseSegments, install, setup, 'right_skill'),
        shownWhenNone: carriedPoints(baseSegments, install, setup, 'shown_when_none'),
      };
      const o = { carried: segCarried, limit: cfg.limit_points, renames: cfg.renames };
      const g = install === 'default'
        ? changeGate(activeSide, bridgeSide, o)
        : changeGate({ rows: activeSide.withSets, withSets: activeSide.withSets, labels: activeLabels }, { rows: bridgeSide.withSets, withSets: bridgeSide.withSets, labels: bridgeLabels }, o);
      if (g.errors.length) throw new Error('cannot compute cumulative carry for bridge baseline ' + baseDir + ' (' + install + ' ' + setup + '): ' + g.errors.join('; '));
      out[install]![setup] = { rightSkill: g.rightSkill.total, shownWhenNone: g.shownWhenNone.total };
    }
  }
  return out;
}

/**
 * Resolve how a bridge baseline is recorded in gate.json and reconstruct its
 * exact cumulative carry without ever falling back silently to another epoch's segments:
 * - active baseline: uses cfg.segments directly
 * - archived_epochs[] entry on same engine as active: computes cumulative active -> bridge carry from ep.segments
 * - archived_epochs[] entry on a closed (different) engine: uses that archived epoch's own ep.segments
 * - missing active baseline or unrecorded cross-engine bridge: flags GATE_BRIDGE_CARRY (information only)
 */
function resolveBridgeCarry(
  cfg: GateConfig,
  baseDir: string,
  baseAllDir: string,
  bridgeRes: any,
  repo: string,
  includeSegments: boolean,
): { recorded: boolean; segments: GateConfig['segments']; carryTable: CarryTable | null; carryNote: string | null } {
  const a = resolve(baseDir), b = resolve(baseAllDir);
  const activeDir = resolve(repo, cfg.baseline.default);
  const activeAllDir = resolve(repo, cfg.baseline.all_sets);

  if (a === activeDir && b === activeAllDir) {
    return { recorded: true, segments: includeSegments ? cfg.segments : [], carryTable: null, carryNote: null };
  }

  const archived = (cfg.archived_epochs ?? []).find(
    e => resolve(repo, e.baseline.default) === a && resolve(repo, e.baseline.all_sets) === b,
  );
  const hasActive = existsSync(join(activeDir, 'results.json')) && existsSync(join(activeAllDir, 'results.json'));

  if (!includeSegments) {
    return { recorded: Boolean(archived), segments: [], carryTable: null, carryNote: null };
  }

  if (archived) {
    if (!hasActive) {
      return {
        recorded: true,
        segments: archived.segments,
        carryTable: null,
        carryNote: 'GATE_BRIDGE_CARRY: active baseline ' + cfg.baseline.default + ' is missing on disk, so cumulative bridge carry for archived epoch ' + archived.epoch + ' could not be verified against the active epoch; this verdict is information only',
      };
    }
    const activeRes = readJson(join(activeDir, 'results.json'));
    if (sameEngine(activeRes.receipt, bridgeRes.receipt)) {
      return {
        recorded: true,
        segments: cfg.segments,
        carryTable: computeIntermediateCarry(activeDir, activeAllDir, baseDir, baseAllDir, cfg.segments, cfg, repo),
        carryNote: null,
      };
    }
    return { recorded: true, segments: archived.segments, carryTable: null, carryNote: null };
  }

  if (hasActive) {
    const activeRes = readJson(join(activeDir, 'results.json'));
    if (sameEngine(activeRes.receipt, bridgeRes.receipt)) {
      return {
        recorded: false,
        segments: cfg.segments,
        carryTable: computeIntermediateCarry(activeDir, activeAllDir, baseDir, baseAllDir, cfg.segments, cfg, repo),
        carryNote: null,
      };
    }
  }
  return {
    recorded: false,
    segments: [],
    carryTable: null,
    carryNote: 'GATE_BRIDGE_CARRY: cumulative carry cannot be reconstructed for unrecorded bridge baseline ' + baseDir + ' against active baseline ' + cfg.baseline.default + '; this verdict is information only',
  };
}

export interface GateVerdict {
  /** Every rate is within the limit, on complete evidence measured on the tree being gated. */
  pass: boolean;
  /** Why the evidence can't be trusted. Only these stop a change; a score over the limit or an older run is reported (PREREG.md, Amendment 250). */
  blocking: string[];
  notes: string[];
  report: Record<string, Record<string, SetupGate>>;
}

function evaluateGate(
  candidate: string,
  setsDir: string | undefined,
  baseDir: string,
  baseAllDir: string,
  baseDefaultLabel: string,
  baseAllLabel: string,
  cfg: GateConfig,
  configFile: string,
  repo: string,
  tree: string,
  opts: { allowBridge: boolean; limit?: number; includeSegments?: boolean },
): GateVerdict & { recordedInConfig: boolean } {
  const baseRes = readJson(join(baseDir, 'results.json')), baseAllRes = readJson(join(baseAllDir, 'results.json'));
  const bad = [...unqualified(baseRes, baseDefaultLabel), ...unqualified(baseAllRes, baseAllLabel)];
  if (!baseAllRes.with_sets?.setups) bad.push(baseAllLabel + ' has no table with every optional set');
  if (baseRes.receipt.prereg.head !== baseAllRes.receipt.prereg.head || !sameEngine(baseRes.receipt, baseAllRes.receipt)) {
    bad.push('the baseline\'s two runs come from different commits or engine builds');
  }
  if (bad.length) throw new Error('the baseline in ' + configFile + ' is not qualified: ' + bad.join('; '));

  const candRes = readJson(join(candidate, 'results.json'));
  const isCrossEngine = !sameEngine(candRes.receipt, baseRes.receipt);
  const allowFirst = opts.allowBridge && isCrossEngine;
  const notes: string[] = candidateProblems(candRes, 'the candidate', tree, { allowFirst }).map(p => p + ', so this verdict is information only');
  if (opts.allowBridge && !isCrossEngine) {
    notes.push('GATE_BRIDGE_SAME_ENGINE: bridge mode requires a cross-engine or new-build transition, but candidate and bridge baseline ran on ' + engineLabel(candRes.receipt) + '; run the regular gate instead, so this verdict is information only');
  }
  const bridgeResolution = opts.allowBridge
    ? resolveBridgeCarry(cfg, baseDir, baseAllDir, baseRes, repo, opts.includeSegments !== false)
    : { recorded: true, segments: opts.includeSegments === false ? [] : cfg.segments, carryTable: null, carryNote: null };
  const recordedInConfig = bridgeResolution.recorded;
  if (opts.allowBridge && !recordedInConfig) {
    notes.push('GATE_BRIDGE_UNRECORDED: bridge baselines ' + baseDefaultLabel + ' and ' + baseAllLabel + ' are not named in ' + configFile + ' (neither baseline nor archived_epochs), so this cross-engine bridge check is information only until a dated amendment records them');
  }
  if (bridgeResolution.carryNote) notes.push(bridgeResolution.carryNote);
  const setsRes = setsDir ? readJson(join(setsDir, 'results.json')) : undefined;
  if (setsDir) {
    for (const p of candidateProblems(setsRes, 'the --sets-dir run', tree, { allowFirst })) notes.push(p + ', so this verdict is information only');
    if (!setsRes.with_sets?.setups) notes.push('the --sets-dir run has no table with every optional set');
    if (setsRes.receipt?.prereg?.head !== candRes.receipt?.prereg?.head || !sameEngine(setsRes.receipt, candRes.receipt)) {
      notes.push('the --sets-dir run comes from another commit or engine build than the candidate, so it cannot stand in for the candidate\'s catalog with every set');
    }
  }
  const allDir = candRes.with_sets?.setups ? candidate : setsDir, allRes = candRes.with_sets?.setups ? candRes : setsRes;
  if (allRes) {
    const installed: string[] = allRes.receipt?.sets?.with_sets ?? [];
    const added = optionalSets(tree).filter(s => !installed.includes(s));
    if (added.length) notes.push('GATE_SETS_STALE: the table with every optional set has no ' + added.join(', ') + '; measure the tree being gated');
  }
  if (!opts.allowBridge && isCrossEngine) {
    const a = engineIdentity(candRes.receipt), b = engineIdentity(baseRes.receipt);
    const newBuildOnly = a.kind === 'core' && b.kind === 'core' && a.gbrainSkillsCommit === b.gbrainSkillsCommit && a.gbrainSkillsTree === b.gbrainSkillsTree;
    if (!newBuildOnly) notes.push('GATE_BASELINE_INPUTS: the candidate and the baseline ran on different kinds of engine or different GBrain skills, so their difference says nothing about this change: a new build is a reset, so record it in bench/gate.json first (Amendment 13, item 2)');
    else notes.push('GATE_BASELINE_STALE: the candidate ran on ' + engineLabel(candRes.receipt) + ' and the baseline on ' + engineLabel(baseRes.receipt) + ': a new build is a reset, so record it in bench/gate.json first (Amendment 13, item 2)');
  }
  const baseLabels = previousLabels(baseDir, repo), candLabels = previousLabels(candidate, repo);
  const report: Record<string, Record<string, SetupGate>> = { default: {}, 'all-sets': {} };
  const limit = opts.limit ?? cfg.limit_points;
  const segments = bridgeResolution.segments;
  const bridgeUsed = bridgeResolution.carryTable;
  let pass = notes.length === 0;
  const blocking = notes.filter(n => !isReportOnly(n)).map(n => n.replace(/, so this verdict is information only$/, ''));
  for (const setup of SETUPS) {
    const f = (dir: string, suffix = '') => join(dir, 'rows-' + setup + suffix + '.jsonl');
    const candAllFile = allDir && existsSync(f(allDir, '-with-sets')) ? f(allDir, '-with-sets') : undefined;
    const base = { rows: readRows(f(baseDir)), withSets: readRows(f(baseAllDir, '-with-sets')), labels: baseLabels };
    const candAll = candAllFile ? readRows(candAllFile) : undefined;
    const cand = { rows: readRows(f(candidate)), withSets: candAll, labels: candLabels };
    for (const install of INSTALLS) {
      const carried = bridgeUsed?.[install]?.[setup] ?? {
        rightSkill: carriedPoints(segments, install, setup, 'right_skill'),
        shownWhenNone: carriedPoints(segments, install, setup, 'shown_when_none'),
      };
      const o = { carried, limit, renames: cfg.renames };
      const g = install === 'default'
        ? changeGate(base, cand, o)
        : candAll
          ? changeGate({ rows: base.withSets, withSets: base.withSets, labels: baseLabels }, { rows: candAll, withSets: candAll, labels: candLabels }, o)
          : { ...changeGate({ rows: [], labels: baseLabels }, { rows: [], labels: candLabels }, o), errors: ['the candidate has no table with every optional set (run it with --sets all, or pass --sets-dir)'], pass: false };
      report[install]![setup] = g;
      if (!g.pass) pass = false;
      blocking.push(...g.errors.map(e => install + ' ' + setup + ': ' + e));
    }
  }
  return { pass, blocking, notes, report, recordedInConfig };
}

export function gate(candidate: string, setsDir: string | undefined, configFile: string, repo = REPO, tree = repo): GateVerdict {
  const cfg: GateConfig = validateConfig(readJson(configFile));
  const baseDir = join(repo, cfg.baseline.default), baseAllDir = join(repo, cfg.baseline.all_sets);
  const { pass, blocking, notes, report } = evaluateGate(candidate, setsDir, baseDir, baseAllDir, cfg.baseline.default, cfg.baseline.all_sets, cfg, configFile, repo, tree, { allowBridge: false });
  return { pass, blocking, notes, report };
}

/**
 * Dedicated cross-engine bridge comparator (e.g. legacy GBrain v2 books-pr2-4
 * vs a --first @gskills/core bridge candidate): checks all 16 cells with accurate
 * cumulative budget from gate.json's active baseline while preserving strict tree
 * staleness, core engine_sha256, 40/40 parity, optional-set completeness, and
 * immutable legacy baseline compatibility. Baselines not recorded in gate.json
 * (baseline or archived_epochs[].baseline) are reported as information only.
 */
export function bridgeGate(
  candidate: string,
  setsDir: string | undefined,
  baseDefaultDir: string,
  baseAllSetsDir: string,
  configFile: string,
  repo = REPO,
  tree = repo,
  opts: { limit?: number; includeSegments?: boolean } = {},
): GateVerdict & { recordedInConfig: boolean } {
  const cfg: GateConfig = validateConfig(readJson(configFile));
  return evaluateGate(candidate, setsDir, baseDefaultDir, baseAllSetsDir, baseDefaultDir, baseAllSetsDir, cfg, configFile, repo, tree, {
    allowBridge: true,
    limit: opts.limit,
    includeSegments: opts.includeSegments,
  });
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        'sets-dir': { type: 'string' },
        config: { type: 'string', default: join(REPO, 'bench', 'gate.json') },
        'bridge-base': { type: 'string' },
        'bridge-all-sets': { type: 'string' },
      },
    });
    if (positionals.length !== 1) throw new Error('usage: bun bench/gate.ts <candidate run folder> [--sets-dir <folder>] [--config bench/gate.json] [--bridge-base <dir> --bridge-all-sets <dir>]');
    const hasBridgeBase = values['bridge-base'] !== undefined;
    const hasBridgeAll = values['bridge-all-sets'] !== undefined;
    if (hasBridgeBase !== hasBridgeAll) throw new Error('--bridge-base and --bridge-all-sets must be passed together');
    const cfg: GateConfig = validateConfig(readJson(values.config!));
    const candDir = resolve(positionals[0]!);
    const cand = readJson(join(candDir, 'results.json')).receipt;
    const setsDir = values['sets-dir'] && resolve(values['sets-dir']);
    const isBridge = hasBridgeBase && hasBridgeAll;
    const result = isBridge
      ? bridgeGate(candDir, setsDir, resolve(values['bridge-base']!), resolve(values['bridge-all-sets']!), values.config!)
      : { ...gate(candDir, setsDir, values.config!), recordedInConfig: true };
    const { pass, blocking, notes, report, recordedInConfig } = result;
    const against = isBridge
      ? values['bridge-base'] + ' and ' + values['bridge-all-sets'] + (recordedInConfig ? ' (recorded cross-engine bridge)' : ' (unrecorded cross-engine bridge, information only)')
      : cfg.baseline.default + ' and ' + cfg.baseline.all_sets + ' (' + cfg.baseline.amendment + ')';
    console.log((isBridge ? 'Bridge gate for ' : 'Change gate for ') + cand?.label + ' (gskills ' + String(cand?.prereg?.head).slice(0, 7) + ', ' + engineLabel(cand) + ') against ' + against + '; limit ' + cfg.limit_points + ' point away from the bars on each rate, cumulative.');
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
    console.log('\n' + (isBridge ? 'Bridge gate: ' : 'Change gate: ') + (pass ? 'pass' : blocking.length ? 'FAIL' : 'REPORTED, does not block (PREREG.md, Amendment 250)'));
    for (const b of blocking) console.log('blocks: ' + b);
    if (!pass && !blocking.length) {
      for (const w of gateWarnings(notes, report)) console.log('warning: ' + w);
    }
    process.exit(blocking.length ? 4 : 0);
  } catch (e) {
    console.error('gate: ' + (e instanceof Error ? e.message : e));
    process.exit(1);
  }
}
