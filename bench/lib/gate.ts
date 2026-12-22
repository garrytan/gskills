import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { computeCoreEngineSha256, CORE_ENGINE_DIRS, type EngineKind } from './engine.ts';
import { pairedDiff, type PairedDiff } from './stats.ts';

const REPO = resolve(import.meta.dir, '..', '..');
/** The inputs besides bench/ that a counted run measures: a run counts only for a tree where they match its recorded commit (Amendments 13 and 14). */
export const GATE_INPUTS = ['skills', 'sets.json', 'coverage/gbrain-skills.json'];
/** Core engine files checked alongside GATE_INPUTS whenever a receipt comes from --engine core. */
export const CORE_GATE_INPUTS = [...CORE_ENGINE_DIRS, 'packages/core/package.json'] as const;

const NON_ROUTING_SKILL_SIDECAR = /^skills\/[^/]+\/(?:evals\/.+|RESEARCH\.md)$/;

export interface EngineIdentity {
  kind: EngineKind | 'unknown';
  version: string | null;
  gbrainVersion: string | null;
  sha256: string | null;
  gbrainSkillsCommit: string | null;
  gbrainSkillsTree: string | null;
}

/** Normalized engine identity across legacy GBrain receipts, new GBrain receipts, and @gskills/core receipts. */
export function engineIdentity(receipt: any): EngineIdentity {
  const rawKind = receipt?.engine_kind;
  if (rawKind === undefined || rawKind === 'gbrain') {
    const gbrainVersion = typeof receipt?.gbrain_version === 'string' && receipt.gbrain_version.length > 0 ? receipt.gbrain_version : null;
    const version = typeof receipt?.engine_version === 'string' && receipt.engine_version.length > 0
      ? receipt.engine_version
      : gbrainVersion
        ? `gbrain@${gbrainVersion}`
        : null;
    return { kind: 'gbrain', version, gbrainVersion, sha256: null, gbrainSkillsCommit: null, gbrainSkillsTree: null };
  }
  if (rawKind === 'core') {
    const version = typeof receipt?.engine_version === 'string' && receipt.engine_version.length > 0 ? receipt.engine_version : null;
    const sha256 = typeof receipt?.engine_sha256 === 'string' && receipt.engine_sha256.length > 0 ? receipt.engine_sha256 : null;
    const gbrainSkillsCommit = typeof receipt?.gbrain_skills?.commit === 'string' && receipt.gbrain_skills.commit.length > 0 ? receipt.gbrain_skills.commit : null;
    const gbrainSkillsTree = typeof receipt?.gbrain_skills?.tree === 'string' && receipt.gbrain_skills.tree.length > 0 ? receipt.gbrain_skills.tree : null;
    return { kind: 'core', version, gbrainVersion: null, sha256, gbrainSkillsCommit, gbrainSkillsTree };
  }
  return {
    kind: 'unknown',
    version: typeof receipt?.engine_version === 'string' ? receipt.engine_version : null,
    gbrainVersion: null,
    sha256: null,
    gbrainSkillsCommit: null,
    gbrainSkillsTree: null,
  };
}

/** Human-readable engine label for summary.md, bench/gate.ts, and bench/recount.ts (never prints "GBrain null"). */
export function engineLabel(receipt: any): string {
  const id = engineIdentity(receipt);
  if (id.kind === 'gbrain') return 'GBrain ' + (id.gbrainVersion ?? 'unknown');
  if (id.kind === 'core') return (id.version ?? '@gskills/core@unknown') + (id.sha256 ? ` (${id.sha256.slice(0, 12)})` : '');
  return 'engine ' + String(receipt?.engine_kind ?? 'unknown');
}

/** True when two receipts were produced by the exact same engine kind, version, and (for core) source/bundle digest and pinned GBrain skills commit + subtree. */
export function sameEngine(a: any, b: any): boolean {
  const ea = engineIdentity(a);
  const eb = engineIdentity(b);
  return ea.kind !== 'unknown'
    && ea.kind === eb.kind
    && ea.version !== null
    && ea.version === eb.version
    && ea.sha256 === eb.sha256
    && ea.gbrainSkillsCommit === eb.gbrainSkillsCommit
    && ea.gbrainSkillsTree === eb.gbrainSkillsTree;
}

/**
 * True when a repo-relative path under skills/ is a non-routing sidecar
 * (co-located skills/<slug>/evals/** or skill-root skills/<slug>/RESEARCH.md)
 * that the resolver never indexes and that cannot alter counted routing results.
 */
export function isNonRoutingSkillSidecar(relPath: string): boolean {
  if (typeof relPath !== 'string' || !relPath) return false;
  const norm = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (norm.startsWith('skills/conventions/')) return false;
  if (norm.split('/').includes('..')) return false;
  return NON_ROUTING_SKILL_SIDECAR.test(norm);
}

/** True when a receipt marks the run as excluded from the deterministic gate or run with a model router/picker (anything other than absent or boolean false). */
export function isGateExcluded(receipt: any): boolean {
  const excluded = receipt?.gate_excluded;
  const router = receipt?.settings?.router;
  return (excluded !== undefined && excluded !== false) || (router !== undefined && router !== false);
}

/**
 * The only notes that warn without failing the gate (PREREG.md, Amendment 250): the evidence is sound but older than the tree or
 * the baseline's engine. Every other note, including any added later, blocks.
 */
export const REPORT_ONLY_NOTES = ['GATE_RUN_STALE', 'GATE_ENGINE_STALE', 'GATE_SETS_STALE', 'GATE_BASELINE_STALE'] as const;

export const isReportOnly = (note: string): boolean => REPORT_ONLY_NOTES.some(code => note.startsWith(code + ': '));

/** The files a receipt describes, as they were at the commit it records, in a folder the caller removes. Null when they can't be read. */
export function recordedTree(head: unknown, tree = REPO): string | null {
  if (typeof head !== 'string' || !/^[0-9a-f]{40}$/.test(head)) return null;
  const git = (...a: string[]) => spawnSync('git', ['-C', tree, ...a], { maxBuffer: 256 * 1024 * 1024 });
  const listed = git('ls-tree', '-z', '--name-only', head, '--', 'package.json', 'sets.json', GATE_INPUTS[2]!, ...CORE_GATE_INPUTS);
  const paths = listed.status === 0 ? listed.stdout.toString('utf8').split('\0').filter(Boolean) : [];
  const tar = paths.length ? git('archive', head, '--', ...paths) : null;
  if (!tar || tar.status !== 0) return null;
  const dir = mkdtempSync(join(tmpdir(), 'gate-recorded-'));
  if (spawnSync('tar', ['-x', '-C', dir], { input: tar.stdout }).status === 0) return dir;
  rmSync(dir, { recursive: true, force: true });
  return null;
}

export interface StaleRunOptions {
  engineKind?: EngineKind;
  engineSha256?: string | null;
}

/**
 * Why a run wasn't measured on the tree being gated: its recorded commit is in
 * the tree's history and skills/ (excluding non-routing sidecars), sets.json
 * and the coverage file are unchanged since, committed or not, counting files
 * git ignores. For engine_kind === 'core', also checks core engine inputs and
 * recomputes engine_sha256 directly over the working tree being gated. Whether
 * the receipt matches its own commit is receiptProblems' question, not this one.
 */
export function staleRun(head: unknown, label: string, tree = REPO, opts?: StaleRunOptions): string[] {
  const git = (...a: string[]) => spawnSync('git', ['-C', tree, ...a], { encoding: 'utf8' });
  if (typeof head !== 'string' || !/^[0-9a-f]{40}$/.test(head)) return ['GATE_RUN_NO_COMMIT: ' + label + ' records no commit'];
  const at = head.slice(0, 12);
  if (git('cat-file', '-e', head + '^{commit}').status !== 0) return ['GATE_RUN_COMMIT_UNKNOWN: ' + label + ' was measured at ' + at + ', which is not in this checkout (fetch it)'];
  if (git('merge-base', '--is-ancestor', head, 'HEAD').status !== 0) return ['GATE_RUN_NOT_ANCESTOR: ' + label + ' was measured at ' + at + ', which is not in the history of the tree being gated'];
  const diff = git('diff', '--no-renames', '--name-only', '-z', head, '--', ...GATE_INPUTS);
  const extra = git('ls-files', '--others', '-z', '--', ...GATE_INPUTS);
  if (diff.status !== 0 || extra.status !== 0) return ['GATE_RUN_COMMIT_UNKNOWN: cannot compare the tree being gated with ' + at + ': ' + (diff.stderr || extra.stderr).trim()];
  const changed = [...new Set([...diff.stdout.split('\0'), ...extra.stdout.split('\0')].filter((p) => p && !isNonRoutingSkillSidecar(p)))];
  const problems: string[] = [];
  if (changed.length) {
    problems.push('GATE_RUN_STALE: ' + changed.slice(0, 5).join(', ') + (changed.length > 5 ? ' and ' + (changed.length - 5) + ' more' : '') + ' changed since ' + label + ' was measured at ' + at + '; measure the tree being gated');
  }
  if (opts?.engineKind === 'core') {
    const cdiff = git('diff', '--no-renames', '--name-only', '-z', head, '--', ...CORE_GATE_INPUTS);
    const cextra = git('ls-files', '--others', '--exclude-standard', '-z', '--', ...CORE_ENGINE_DIRS);
    if (cdiff.status !== 0 || cextra.status !== 0) {
      problems.push('GATE_RUN_COMMIT_UNKNOWN: cannot compare core engine inputs with ' + at + ': ' + (cdiff.stderr || cextra.stderr).trim());
    } else {
      const coreChanged = [...new Set([...cdiff.stdout.split('\0'), ...cextra.stdout.split('\0')].filter(Boolean))];
      let treeSha: string | null = null;
      let hashErr: string | null = null;
      try {
        treeSha = computeCoreEngineSha256(tree);
      } catch (e) {
        hashErr = e instanceof Error ? e.message : String(e);
      }
      if (hashErr) {
        problems.push('GATE_ENGINE_UNREADABLE: ' + hashErr);
      } else if (!treeSha) {
        problems.push('GATE_ENGINE_MISSING: core engine files (' + CORE_ENGINE_DIRS.join(' and ') + ') are missing in the tree being gated');
      } else if (typeof opts.engineSha256 === 'string' && treeSha !== opts.engineSha256) {
        const detail = coreChanged.length
          ? ' (' + coreChanged.slice(0, 5).join(', ') + (coreChanged.length > 5 ? ' and ' + (coreChanged.length - 5) + ' more' : '') + ' changed)'
          : '';
        problems.push('GATE_ENGINE_STALE: core engine in the tree being gated has sha256 ' + treeSha.slice(0, 12) + ', expected ' + opts.engineSha256.slice(0, 12) + ' from ' + label + detail + '; measure the tree being gated');
      } else if (coreChanged.length) {
        problems.push('GATE_ENGINE_STALE: ' + coreChanged.slice(0, 5).join(', ') + (coreChanged.length > 5 ? ' and ' + (coreChanged.length - 5) + ' more' : '') + ' changed since ' + label + ' was measured at ' + at + '; measure the tree being gated');
      }
    }
  }
  return problems;
}

/** One row of a run's per-row results, as committed under bench/results/. */
export interface GateRow { id: string; half?: string; kind: 'skill' | 'no-skill' | 'absent'; expected: string | null; hit: boolean; block: boolean }

/** One run's results for one setup: the catalog being gated, the same run's catalog with every optional set installed when it has one, and the labels it was scored against (each row's expected skill and accepted alternates; none for a request that needs no skill). */
export interface GateSide { rows: GateRow[]; withSets?: GateRow[]; labels: Map<string, string[]> }

export interface RateGate {
  /** Paired rows: the baseline's rows of this kind, each matched to the candidate (PREREG.md, Amendment 13, item 3). */
  n: number;
  /** Rows that moved away from the bar minus rows that moved toward it, in this segment. */
  awayRows: number;
  /** awayRows as points (100 * awayRows / n). */
  away: number;
  /** Newcombe's paired 95% interval for the segment's movement away from the bar, in points. */
  interval: [number, number];
  /** Points carried from earlier segments (bench/gate.json). */
  carried: number;
  total: number;
  pass: boolean;
  paired: PairedDiff;
}

export interface SetupGate {
  rightSkill: RateGate;
  shownWhenNone: RateGate;
  counts: { moved: number; removed: number; renamed: number; joined: number };
  errors: string[];
  pass: boolean;
}

export interface GateOptions { carried: { rightSkill: number; shownWhenNone: number }; limit: number; renames?: Record<string, string>; half?: 'heldout' | 'dev' }

const sameSet = (a: string[], b: string[]) => { const x = [...new Set(a)].sort(), y = [...new Set(b)].sort(); return x.length === y.length && x.every((v, i) => v === y[i]); };

function rate(pairs: Array<[boolean, boolean]>, sign: 1 | -1, carried: number, limit: number): RateGate {
  const paired = pairedDiff(pairs);
  const n = paired.n;
  const awayRows = sign === 1 ? paired.onlyA - paired.onlyB : paired.onlyB - paired.onlyA;
  const away = n ? (100 * awayRows) / n : 0;
  const ends = n ? [sign * paired.lo * 100, sign * paired.hi * 100].sort((a, b) => a - b) as [number, number] : [0, 0] as [number, number];
  const total = carried + away;
  return { n, awayRows, away, interval: ends, carried, total, pass: total <= limit + 1e-9, paired };
}

/**
 * The change gate for one setup and one install (PREREG.md, Amendment 13). Every baseline row of the half that needed a skill or
 * needed none is paired with the candidate's row of the same id, so the denominators stay fixed at the baseline's. A row whose
 * target left the gated catalog stays paired: when the candidate's catalog with every optional set still has the target, both
 * sides are read from those catalogs, so a pure move between sets costs nothing and a slide on the moved skill still counts;
 * otherwise the target was removed and the row counts as a miss. A target renamed through 'renames' pairs under its new name.
 * Any other label difference means the rows changed without a recorded reset, which fails the gate.
 */
export function changeGate(base: GateSide, cand: GateSide, o: GateOptions): SetupGate {
  const half = o.half ?? 'heldout';
  const ren = o.renames ?? {};
  const map = (s: string) => ren[s] ?? s;
  const now = new Map(cand.rows.map(r => [r.id, r]));
  const candAll = cand.withSets && new Map(cand.withSets.map(r => [r.id, r]));
  const baseAll = base.withSets && new Map(base.withSets.map(r => [r.id, r]));
  const skill: Array<[boolean, boolean]> = [], none: Array<[boolean, boolean]> = [];
  const counts = { moved: 0, removed: 0, renamed: 0, joined: 0 };
  const changed: string[] = [];
  const errors: string[] = [];
  const baseIds = new Set<string>();
  for (const b of base.rows) {
    if ((b.half ?? 'heldout') !== half || (b.kind !== 'skill' && b.kind !== 'no-skill')) continue;
    baseIds.add(b.id);
    const c = now.get(b.id);
    const bl = base.labels.get(b.id), cl = cand.labels.get(b.id);
    if (!c || !bl || !cl) { changed.push(b.id); continue; }
    if (b.kind === 'no-skill') {
      if (c.kind !== 'no-skill' || cl.length) { changed.push(b.id); continue; }
      none.push([c.block, b.block]);
      continue;
    }
    if (!b.expected || map(b.expected) !== c.expected || !sameSet(bl.map(map), cl)) { changed.push(b.id); continue; }
    if (map(b.expected) !== b.expected) counts.renamed++;
    if (c.kind === 'skill') { skill.push([c.hit, b.hit]); continue; }
    if (c.kind !== 'absent') { changed.push(b.id); continue; }
    const ca = candAll?.get(b.id);
    if (ca?.kind === 'skill') {
      const ba = baseAll?.get(b.id);
      if (!ba || ba.kind !== 'skill') { errors.push(b.id + ' moved to an optional set, but the baseline has no all-sets result for it'); continue; }
      counts.moved++;
      skill.push([ca.hit, ba.hit]);
      continue;
    }
    if (!candAll) { errors.push(b.id + ' has no target in the gated catalog, and the candidate has no all-sets table to tell a move from a removal'); continue; }
    counts.removed++;
    skill.push([false, b.hit]);
  }
  for (const c of cand.rows) if ((c.half ?? 'heldout') === half && c.kind === 'skill' && !baseIds.has(c.id)) counts.joined++;
  if (changed.length) errors.push(changed.length + ' baseline rows changed label or went missing without a recorded reset (first: ' + changed.slice(0, 5).join(', ') + ')');
  const rightSkill = rate(skill, -1, o.carried.rightSkill, o.limit);
  const shownWhenNone = rate(none, 1, o.carried.shownWhenNone, o.limit);
  return { rightSkill, shownWhenNone, counts, errors, pass: !errors.length && rightSkill.pass && shownWhenNone.pass };
}

/** Carried points from bench/gate.json's segments: the sum of 100 * away_rows / rows for one install, setup and rate. */
export function carriedPoints(segments: GateSegment[], install: string, setup: string, r: 'right_skill' | 'shown_when_none'): number {
  return segments.reduce((sum, s) => { const x = s.carry[install]?.[setup]?.[r]; return x ? sum + (100 * x.away_rows) / x.rows : sum; }, 0);
}

export const SETUPS = ['claude-code', 'claude-code+gstack', 'codex', 'codex+gstack'] as const;
export const INSTALLS = ['default', 'all-sets'] as const;
const RATES = ['right_skill', 'shown_when_none'] as const;

/** Refuse a bench/gate.json a mistyped key or a bad count would make lighter: every segment carries every install, setup and rate, as whole rows over a positive row count. */
export function validateConfig(cfg: any): GateConfig {
  const bad = (msg: string): never => { throw new Error('bench/gate.json: ' + msg); };
  const keys = (o: any, required: readonly string[], where: string, optional: readonly string[] = []) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) bad(where + ' must be an object');
    for (const k of Object.keys(o)) if (!required.includes(k) && !optional.includes(k)) bad(where + ' has unknown key "' + k + '"');
    for (const k of required) if (!(k in o)) bad(where + ' is missing "' + k + '"');
  };
  const validateBaseline = (b: any, where: string) => {
    keys(b, ['default', 'all_sets', 'amendment'], where);
    for (const k of ['default', 'all_sets', 'amendment']) if (typeof b[k] !== 'string' || !b[k]) bad(where + '.' + k + ' must be a non-empty string');
  };
  const validateSegment = (s: any, w: string) => {
    keys(s, ['amendment', 'reason', 'carry'], w);
    if (typeof s.amendment !== 'string' || typeof s.reason !== 'string') bad(w + ' needs an amendment and a reason');
    keys(s.carry, INSTALLS, w + '.carry');
    for (const install of INSTALLS) {
      keys(s.carry[install], SETUPS, w + '.carry.' + install);
      for (const setup of SETUPS) {
        keys(s.carry[install][setup], RATES, w + '.carry.' + install + '.' + setup);
        for (const r of RATES) {
          const x = s.carry[install][setup][r], at = w + '.carry.' + install + '.' + setup + '.' + r;
          keys(x, ['away_rows', 'rows'], at);
          if (!Number.isInteger(x.away_rows) || !Number.isInteger(x.rows) || x.rows <= 0 || Math.abs(x.away_rows) > x.rows) bad(at + ' needs whole away_rows within a positive whole rows');
        }
      }
    }
  };

  keys(cfg, ['limit_points', 'baseline', 'renames', 'segments'], 'the file', ['archived_epochs']);
  if (cfg.limit_points !== 1) bad('limit_points must be 1, the limit Amendment 13 sets');
  validateBaseline(cfg.baseline, 'baseline');
  if (!cfg.renames || typeof cfg.renames !== 'object' || Array.isArray(cfg.renames) || Object.values(cfg.renames).some(v => typeof v !== 'string')) bad('renames must map old skill names to new ones');
  if (!Array.isArray(cfg.segments)) bad('segments must be a list');
  cfg.segments.forEach((s: any, i: number) => validateSegment(s, 'segments[' + i + ']'));
  if (cfg.archived_epochs !== undefined) {
    if (!Array.isArray(cfg.archived_epochs)) bad('archived_epochs must be a list');
    cfg.archived_epochs.forEach((ep: any, i: number) => {
      const w = 'archived_epochs[' + i + ']';
      keys(ep, ['epoch', 'amendment', 'reason', 'baseline', 'segments'], w);
      for (const k of ['epoch', 'amendment', 'reason']) if (typeof ep[k] !== 'string' || !ep[k]) bad(w + '.' + k + ' must be a non-empty string');
      validateBaseline(ep.baseline, w + '.baseline');
      if (!Array.isArray(ep.segments)) bad(w + '.segments must be a list');
      ep.segments.forEach((s: any, j: number) => validateSegment(s, w + '.segments[' + j + ']'));
    });
  }
  return cfg as GateConfig;
}

export interface GateBaseline { default: string; all_sets: string; amendment: string }
export interface GateSegment { amendment: string; reason: string; carry: Record<string, Record<string, Record<string, { away_rows: number; rows: number }>>> }
export interface ArchivedEpoch { epoch: string; amendment: string; reason: string; baseline: GateBaseline; segments: GateSegment[] }
export interface GateConfig { limit_points: number; baseline: GateBaseline; renames: Record<string, string>; segments: GateSegment[]; archived_epochs?: ArchivedEpoch[] }
