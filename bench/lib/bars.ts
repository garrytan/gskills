import type { Summary } from './score.ts';
import { pairedDiff, type PairedDiff } from './stats.ts';
import type { RowResult } from './score.ts';

/** The preregistered bars (bench/PREREG.md). Changing a number here is a change to the preregistration. */
export const BARS = {
  topK: 5,
  topGate: 0.6,
  minSkillRate: 0.70,
  maxNoSkillUpper: 0.20,
  minHeldoutSkillRows: 400,
  minHeldoutNoSkillRows: 300,
  minTaskListShare: 1 / 3,
  maxRegressionPoints: 3,
} as const;

export interface Verdict { pass: boolean; skillOk: boolean; noSkillOk: boolean; powered: boolean; reasons: string[] }

export function judge(s: Summary, taskListShare: number): Verdict {
  const reasons: string[] = [];
  const skillOk = s.skill.n > 0 && s.skill.p >= BARS.minSkillRate;
  const noSkillOk = s.noSkill.n > 0 && s.noSkill.hi <= BARS.maxNoSkillUpper;
  const powered = s.skill.n >= BARS.minHeldoutSkillRows && s.noSkill.n >= BARS.minHeldoutNoSkillRows && taskListShare >= BARS.minTaskListShare;
  if (!skillOk) reasons.push(`right skill in block on ${s.skill.k}/${s.skill.n} held-out skill rows, under 70%`);
  if (!noSkillOk) reasons.push(`block on ${s.noSkill.k}/${s.noSkill.n} held-out no-skill rows; 95% upper bound above 20%`);
  if (s.skill.n < BARS.minHeldoutSkillRows) reasons.push(`only ${s.skill.n} held-out skill rows (need 400)`);
  if (s.noSkill.n < BARS.minHeldoutNoSkillRows) reasons.push(`only ${s.noSkill.n} held-out no-skill rows (need 300)`);
  if (taskListShare < BARS.minTaskListShare) reasons.push(`task-list rows are ${(taskListShare * 100).toFixed(1)}% of held-out rows (need a third)`);
  return { pass: skillOk && noSkillOk && powered, skillOk, noSkillOk, powered, reasons };
}

export interface LeftOut { count: number; reasons: Record<string, number> }
export interface Regression {
  skill: PairedDiff;
  noSkill: PairedDiff;
  /** False when rows are missing, so the two runs couldn't be compared. That still blocks; a score that fell doesn't (PREREG.md, Amendment 250). */
  comparable: boolean;
  pass: boolean;
  reasons: string[];
  left_out: LeftOut;
}

/** Why a row the two runs share cannot be paired: its labels differ, or the previous run's alternates are unknown. */
export function labelChange(current: RowResult, previous: RowResult): string | null {
  if (current.kind !== previous.kind) return 'kind changed';
  if (current.expected !== previous.expected) return 'expected skill changed';
  if (!current.accepted || !previous.accepted) return 'accepted alternates unknown';
  if (current.accepted === previous.accepted) return null;
  if (current.accepted.length === 0 && previous.accepted.length === 0) return null;
  if (current.accepted.length === 1 && previous.accepted.length === 1) {
    return current.accepted[0] === previous.accepted[0] ? null : 'accepted alternates changed';
  }
  const key = (r: RowResult) => [...new Set(r.accepted)].sort().join('\n');
  return key(current) === key(previous) ? null : 'accepted alternates changed';
}

/**
 * Paired regression check on the rows both runs held out with the same labels: the right-skill rate may not fall, and the
 * no-skill block rate may not rise, by more than 3 points. A row whose kind, expected skill or accepted alternates differ
 * between the runs is left out and counted by reason, so a label change is never scored as a routing change.
 */
export function regression(current: RowResult[], previous: RowResult[]): Regression {
  const now = new Map<string, RowResult>();
  for (const r of current) now.set(r.id, r);
  const left: LeftOut = { count: 0, reasons: {} };
  const skillPairs: [boolean, boolean][] = [];
  const noSkillPairs: [boolean, boolean][] = [];
  let beforeSkill = 0;
  let beforeNoSkill = 0;
  for (const p of previous) {
    if (p.half !== 'heldout') continue;
    if (p.kind === 'skill') beforeSkill++;
    else if (p.kind === 'no-skill') beforeNoSkill++;
    else continue;
    const c = now.get(p.id);
    if (!c || c.half !== 'heldout') continue;
    const why = labelChange(c, p);
    if (why) { left.count++; left.reasons[why] = (left.reasons[why] ?? 0) + 1; continue; }
    if (p.kind === 'skill') skillPairs.push([c.hit, p.hit]);
    else noSkillPairs.push([c.block, p.block]);
  }
  const skill = pairedDiff(skillPairs);
  const noSkill = pairedDiff(noSkillPairs);
  const reasons: string[] = [];
  const limit = BARS.maxRegressionPoints / 100;
  if (beforeSkill + beforeNoSkill === 0) reasons.push('the previous run has no held-out rows to compare with');
  if (beforeSkill > 0 && skill.n === 0) reasons.push('no held-out skill rows pair with the previous run');
  if (beforeNoSkill > 0 && noSkill.n === 0) reasons.push('no held-out no-skill rows pair with the previous run');
  const comparable = reasons.length === 0;
  if (skill.n && skill.diff < -limit - 1e-12) reasons.push(`right-skill rate fell ${(-skill.diff * 100).toFixed(1)} points on ${skill.n} paired rows`);
  if (noSkill.n && noSkill.diff > limit + 1e-12) reasons.push(`no-skill block rate rose ${(noSkill.diff * 100).toFixed(1)} points on ${noSkill.n} paired rows`);
  return { skill, noSkill, comparable, pass: reasons.length === 0, reasons, left_out: left };
}

/** One line for the output: how many shared rows were left out of the pairing, and why. */
export function leftOutLine(l: LeftOut): string {
  if (!l.count) return 'no rows left out for label changes';
  return `${l.count} rows left out (${Object.entries(l.reasons).sort().map(([k, v]) => `${v} ${k}`).join(', ')})`;
}
