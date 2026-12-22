/**
 * Recount every published routing number from the run outputs committed in
 * bench/results/, with no resolver run. Usage, from the repository root:
 *
 *   bun bench/recount.ts [run]
 *
 * [run] names the published run under bench/results/ (default pub-7).
 *
 * It checks that each committed run's per-row results add up to the numbers in
 * its results.json, re-scores the Amendment 5 run (pub-1) under the current row
 * labels, and prints the numbers the main README publishes: the default-set
 * table, the cost of all optional sets together and of each set alone.
 * It also prints the OpenClaw run (openclaw-1) and the crowded catalog's paired change (Amendment 15),
 * and the baseline resets' steps: Amendment 21 (pub-7 and before-recopy re-scored
 * on the rows that remain, paired with recopy-781 by request id) and Amendment 22
 * (recopy-781 paired directly with checkpoint-794 on their recorded request ids).
 * Changes are rounded against gskills and 95% intervals are rounded outward
 * (PREREG.md, Amendment 8).
 * It exits 1 when a run's rows disagree with its results.json or a rows file is missing. The runs of one optional set at a time
 * (per-set/) were archived with only some of their rows files, so a missing one there is skipped.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRows } from './lib/rows.ts';
import { engineLabel } from './lib/gate.ts';
import { pairedDiff, pct } from './lib/stats.ts';

const HERE = import.meta.dir;
const RESULTS = join(HERE, 'results');
const SETUPS = ['claude-code', 'claude-code+gstack', 'codex', 'codex+gstack'] as const;
const PUBLISHED = process.argv[2] ?? 'pub-7';

interface Kept { id: string; source?: string; kind: 'skill' | 'no-skill' | 'absent'; expected?: string | null; accepted?: string[]; block: boolean; hit: boolean; suggested?: string[] }
interface Count { k: number; n: number }

const readJson = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const readRows = (f: string): Map<string, Kept> => new Map(readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Kept).map(r => [r.id, r]));
const skillRate = (c: Count) => c.k + ' of ' + c.n + ' (' + pct(c.k / c.n, 'down') + ')';
const blockRate = (c: Count) => c.k + ' of ' + c.n + ' (' + pct(c.k / c.n, 'up') + ')';
function counts(rows: Map<string, Kept>): { skill: Count; noSkill: Count } {
  const rs = [...rows.values()];
  const skill = rs.filter(r => r.kind === 'skill'), none = rs.filter(r => r.kind === 'no-skill');
  return { skill: { k: skill.filter(r => r.hit).length, n: skill.length }, noSkill: { k: none.filter(r => r.block).length, n: none.length } };
}

let bad = 0;
function check(dir: string, label: string): void {
  const res = readJson(join(dir, 'results.json'));
  for (const [section, suffix] of [[res, ''], [res.with_sets, '-with-sets']] as const) {
    if (!section) continue;
    for (const s of section.setups) {
      const f = join(dir, 'rows-' + s.setup + suffix + '.jsonl');
      if (!existsSync(f)) {
        if (!label.includes('/per-set/')) { bad++; console.log('MISSING ' + label + ' ' + s.setup + suffix + ': results.json reports it, but its rows file is not here'); }
        continue;
      }
      const c = counts(readRows(f));
      const ok = c.skill.k === s.heldout.skill.k && c.skill.n === s.heldout.skill.n && c.noSkill.k === s.heldout.noSkill.k && c.noSkill.n === s.heldout.noSkill.n;
      if (!ok) { bad++; console.log('MISMATCH ' + label + ' ' + s.setup + suffix + ': rows give ' + JSON.stringify(c) + ', results.json says ' + JSON.stringify({ skill: s.heldout.skill.k + '/' + s.heldout.skill.n, noSkill: s.heldout.noSkill.k + '/' + s.heldout.noSkill.n })); }
    }
  }
}

function header(dir: string): string {
  const r = readJson(join(dir, 'results.json')).receipt;
  return engineLabel(r) + ', gskills commit ' + String(r.prereg.head).slice(0, 7) + (r.counted ? ', counted' : ', not counted');
}

function table(dir: string, title: string): void {
  console.log('\n## ' + title + ' (' + header(dir) + ')\n');
  console.log('| Setup | Right skill shown | A skill shown when none was needed |\n|---|---|---|');
  for (const setup of SETUPS) {
    const c = counts(readRows(join(dir, 'rows-' + setup + '.jsonl')));
    console.log('| ' + setup + ' | ' + skillRate(c.skill) + ' | ' + blockRate(c.noSkill) + ' |');
  }
}

/** Pair a run's default-set rows with its rows with optional sets, by row id, the way the README's set table does. */
function withSets(dir: string, setup: string, defaultDir = dir) {
  const a = readRows(join(defaultDir, 'rows-' + setup + '.jsonl')), b = readRows(join(dir, 'rows-' + setup + '-with-sets.jsonl'));
  const sk: Array<[boolean, boolean]> = [], ns: Array<[boolean, boolean]> = [];
  const own = { k: 0, n: 0 };
  for (const [id, ra] of a) {
    const rb = b.get(id);
    if (!rb) continue;
    if (ra.kind === 'skill' && rb.kind === 'skill') sk.push([rb.hit, ra.hit]);
    if (ra.kind === 'no-skill') ns.push([rb.block, ra.block]);
    if (ra.kind === 'absent' && rb.kind === 'skill') { own.n++; if (rb.hit) own.k++; }
  }
  const res = readJson(join(dir, 'results.json'));
  const listing = (sec: any) => sec.setups.find((s: any) => s.setup === setup)?.native_listing?.fullTokens ?? null;
  const n = (p: Array<[boolean, boolean]>, i: 0 | 1) => p.filter(x => x[i]).length;
  const flips = (p: Array<[boolean, boolean]>) => p.filter(x => x[0] !== x[1]).length;
  return {
    skill: { before: n(sk, 1), after: n(sk, 0), n: sk.length, flips: flips(sk), d: pairedDiff(sk) },
    noSkill: { before: n(ns, 1), after: n(ns, 0), n: ns.length, flips: flips(ns), d: pairedDiff(ns) },
    own,
    added: res.with_sets.setups.find((s: any) => s.setup === setup).present.gskills - res.setups.find((s: any) => s.setup === setup).present.gskills,
    listing: [listing(res), listing(res.with_sets)] as [number | null, number | null],
  };
}

const interval = (d: { lo: number; hi: number }) => (Math.floor(d.lo * 1000) / 10).toFixed(1) + ' to ' + (Math.ceil(d.hi * 1000) / 10).toFixed(1) + ' points';
const points = (x: number, dir: 'down' | 'up') => { const v = (dir === 'down' ? Math.floor(x * 1000) : Math.ceil(x * 1000)) / 10; return (v > 0 ? '+' : v === 0 ? '+' : '') + v.toFixed(1) + ' points'; };

function sets(run: string): void {
  const dir = join(RESULTS, run + '-all-sets');
  const all = withSets(dir, 'claude-code');
  console.log('\n## All 15 optional sets on Claude Code (' + header(dir) + ')\n');
  console.log('- right skill on default-set requests: ' + points(all.skill.d.diff, 'down') + ' (' + all.skill.before + ' to ' + all.skill.after + ' of ' + all.skill.n + '; paired 95% interval ' + interval(all.skill.d) + ')');
  console.log('- a skill shown when none was needed: ' + points(all.noSkill.d.diff, 'up') + ' (' + all.noSkill.before + ' to ' + all.noSkill.after + ' of ' + all.noSkill.n + '; paired 95% interval ' + interval(all.noSkill.d) + ')');
  console.log('- requests for the optional sets\' own skills: right skill ' + skillRate(all.own));
  console.log('- skills added: ' + all.added + '; Claude Code listing ' + all.listing[0] + ' to ' + all.listing[1] + ' tokens');
  const perDir = join(dir, 'per-set');
  if (!existsSync(perDir)) return;
  console.log('\n## Each optional set alone on Claude Code, paired with the default-set rows of ' + run + '\n');
  console.log('| Set | Skills | Right skill on default-set requests | A skill shown when none was needed | Claude Code listing | Codex the same | Net change in requests (right skill, skill shown) | Requests that flipped (right skill, skill shown) |\n|---|---|---|---|---|---|---|---|');
  let net = 0, flipped = 0;
  for (const set of readdirSync(perDir).sort()) {
    const c = withSets(join(perDir, set), 'claude-code', join(RESULTS, run));
    const x = withSets(join(perDir, set), 'codex', join(RESULTS, run));
    const same = c.skill.before === x.skill.before && c.skill.after === x.skill.after && c.noSkill.before === x.noSkill.before && c.noSkill.after === x.noSkill.after;
    const tokens = c.listing[0] !== null && c.listing[1] !== null ? '+' + (c.listing[1] - c.listing[0]) + ' tokens' : 'n/a';
    const change = [c.skill.after - c.skill.before, c.noSkill.after - c.noSkill.before];
    net = Math.max(net, ...change.map(Math.abs));
    flipped = Math.max(flipped, c.skill.flips, c.noSkill.flips);
    console.log('| ' + set + ' | ' + c.added + ' | ' + points(c.skill.d.diff, 'down') + ' | ' + points(c.noSkill.d.diff, 'up') + ' | ' + tokens + ' | ' + (same ? 'yes' : 'no') + ' | ' + change.map(x => (x > 0 ? '+' : '') + x).join(', ') + ' | ' + c.skill.flips + ', ' + c.noSkill.flips + ' |');
  }
  console.log('\n- largest net change from one set, in either kind of request: ' + net + ' requests');
  console.log('- most requests that flipped (right to wrong or wrong to right) from one set, in one kind of request: ' + flipped);
}

/** Amendment 15: the openclaw run's two setups, and the crowded one paired with the uncrowded one on the same held-out rows. */
function openclaw(run: string): void {
  const dir = join(RESULTS, run);
  if (!existsSync(join(dir, 'results.json'))) return;
  const a = readRows(join(dir, 'rows-openclaw.jsonl')), b = readRows(join(dir, 'rows-openclaw+crowded.jsonl'));
  console.log('\n## OpenClaw, ' + run + ' (' + header(dir) + ')\n');
  console.log('| Setup | Right skill shown | A skill shown when none was needed |\n|---|---|---|');
  for (const [name, rows] of [['openclaw', a], ['openclaw+crowded', b]] as const) {
    const c = counts(rows);
    console.log('| ' + name + ' | ' + skillRate(c.skill) + ' | ' + blockRate(c.noSkill) + ' |');
  }
  const sk: Array<[boolean, boolean]> = [], ns: Array<[boolean, boolean]> = [];
  for (const [id, ra] of a) {
    const rb = b.get(id);
    if (!rb) continue;
    if (ra.kind === 'skill' && rb.kind === 'skill') sk.push([rb.hit, ra.hit]);
    if (ra.kind === 'no-skill') ns.push([rb.block, ra.block]);
  }
  const s = pairedDiff(sk), n = pairedDiff(ns);
  console.log('\n- crowded minus uncrowded, right skill: ' + points(s.diff, 'down') + ' (paired 95% interval ' + interval(s) + ', n=' + s.n + ')');
  console.log('- crowded minus uncrowded, a skill shown when none was needed: ' + points(n.diff, 'up') + ' (paired 95% interval ' + interval(n) + ', n=' + n.n + ')');
}

/** Amendment 5, item 4: pub-1's stored rows re-scored under the labels in this repository now. */
function relabel(): void {
  const dir = join(RESULTS, 'pub-1');
  const files = [...readdirSync(join(HERE, 'rows')).map(f => join(HERE, 'rows', f)), ...readdirSync(join(HERE, 'routing')).filter(d => d.startsWith('w')).flatMap(d => readdirSync(join(HERE, 'routing', d)).filter(f => f.endsWith('.jsonl')).map(f => join(HERE, 'routing', d, f)))];
  const labels = new Map(loadRows(files).map(r => [r.id, r]));
  const res = readJson(join(dir, 'results.json'));
  const kept = Object.entries(readJson(join(HERE, '..', 'coverage', 'gbrain-skills.json')).skills).filter(([, v]: any) => v.disposition === 'keep').map(([k]) => k);
  const defaults: string[] = readJson(join(HERE, '..', 'sets.json')).sets.default.skills;
  const ours = defaults.filter(n => !kept.includes(n));
  const dropped = new Set(readdirSync(dir).filter(f => /^rows-[^.]+\.jsonl$/.test(f)).flatMap(f => [...readRows(join(dir, f)).keys()]).filter(id => !labels.has(id)));
  if (kept.length !== res.receipt.keep.names || ours.length !== res.receipt.sets.default_size) {
    console.log('\n## Amendment 5, item 4: not re-scored, because the kept and default skills here no longer match pub-1\'s catalog\n');
    return;
  }
  console.log('\n## Amendment 5, item 4: pub-1 (' + header(dir) + ') re-scored under the current labels' + (dropped.size ? ', leaving out ' + dropped.size + ' of its held-out rows that are no longer in this repository (Amendment 21)' : '') + '\n');
  console.log('| Setup | Right skill, old labels | Right skill, new labels | Skill shown when none was needed, old labels | Same, new labels |\n|---|---|---|---|---|');
  for (const setup of SETUPS) {
    const origin = (name: string) => (kept.includes(name) ? 'gbrain' : ours.includes(name) ? 'gskills' : null);
    const rows = readRows(join(dir, 'rows-' + setup + '.jsonl'));
    const old = counts(rows);
    const now = { skill: { k: 0, n: 0 }, noSkill: { k: 0, n: 0 } };
    for (const r of rows.values()) {
      const label = labels.get(r.id);
      if (!label) continue;
      if (label.expected_skill === null) { now.noSkill.n++; if (r.block) now.noSkill.k++; continue; }
      if (!origin(label.expected_skill)) continue;
      const accept = [label.expected_skill, ...(label.ambiguous_with ?? [])].map(n => (origin(n) ? origin(n) + '/' + n : null)).filter(Boolean);
      now.skill.n++;
      if (r.block && (r.suggested ?? []).some(s => accept.includes(s))) now.skill.k++;
    }
    console.log('| ' + setup + ' | ' + skillRate(old.skill) + ' | ' + skillRate(now.skill) + ' | ' + blockRate(old.noSkill) + ' | ' + blockRate(now.noSkill) + ' |');
  }
}

/** Baseline reset step (Amendments 21 and 22): pair an earlier run with the bridge run by request id, for both installs. */
function reset(prev: string, next: string, opts: { heading?: string; filterCurrentRows?: boolean } = {}): void {
  const heading = opts.heading ?? 'Amendment 21';
  const filterCurrentRows = opts.filterCurrentRows ?? true;
  const ids = filterCurrentRows
    ? new Set(loadRows([...readdirSync(join(HERE, 'rows')).map(f => join(HERE, 'rows', f)), ...readdirSync(join(HERE, 'routing')).filter(d => d.startsWith('w')).flatMap(d => readdirSync(join(HERE, 'routing', d)).filter(f => f.endsWith('.jsonl')).map(f => join(HERE, 'routing', d, f)))]).map(r => r.id))
    : null;
  for (const [install, suffix, dir] of [['default install', '', ''], ['every optional set installed', '-with-sets', '-all-sets']] as const) {
    const a = join(RESULTS, prev + dir), b = join(RESULTS, next + dir);
    if (!existsSync(join(a, 'results.json')) || !existsSync(join(b, 'results.json'))) {
      console.log('bench: missing reset run results for ' + prev + dir + ' or ' + next + dir);
      bad++;
      continue;
    }
    const mode = filterCurrentRows ? 're-scored on the remaining rows, paired with ' : 'paired directly with ';
    console.log('\n## ' + heading + ': ' + prev + dir + ' (' + header(a) + ') ' + mode + next + dir + ' (' + header(b) + '), ' + install + '\n');
    console.log('| Setup | Right skill, ' + prev + ' | Right skill, ' + next + ' | Change (paired 95% interval) | A skill shown when none was needed, ' + prev + ' | Same, ' + next + ' | Change (paired 95% interval) | Rows left out |\n|---|---|---|---|---|---|---|---|');
    for (const setup of SETUPS) {
      const ra = readRows(join(a, 'rows-' + setup + suffix + '.jsonl')), rb = readRows(join(b, 'rows-' + setup + suffix + '.jsonl'));
      const sk: Array<[boolean, boolean]> = [], ns: Array<[boolean, boolean]> = [];
      let left = 0;
      for (const [id, x] of ra) {
        if (x.kind !== 'skill' && x.kind !== 'no-skill') continue;
        const y = rb.get(id);
        if (ids && !ids.has(id)) { left++; continue; }
        if (!y || y.kind !== x.kind || y.expected !== x.expected) { console.log('bench: ' + id + ' in ' + prev + dir + ' has no matching row in ' + next + dir + ' (missing, or another kind or label)'); bad++; continue; }
        if (x.kind === 'skill') sk.push([y.hit, x.hit]); else ns.push([y.block, x.block]);
      }
      if (!ids) {
        for (const [id, y] of rb) {
          if (y.kind !== 'skill' && y.kind !== 'no-skill') continue;
          const x = ra.get(id);
          if (!x || x.kind !== y.kind || x.expected !== y.expected) { console.log('bench: ' + id + ' in ' + next + dir + ' has no matching row in ' + prev + dir + ' (missing, or another kind or label)'); bad++; }
        }
      }
      const k = (p: Array<[boolean, boolean]>, i: 0 | 1) => ({ k: p.filter(q => q[i]).length, n: p.length });
      const ds = pairedDiff(sk), dn = pairedDiff(ns);
      console.log('| ' + setup + ' | ' + skillRate(k(sk, 1)) + ' | ' + skillRate(k(sk, 0)) + ' | ' + points(ds.diff, 'down') + ' (' + interval(ds) + ') | ' + blockRate(k(ns, 1)) + ' | ' + blockRate(k(ns, 0)) + ' | ' + points(dn.diff, 'up') + ' (' + interval(dn) + ') | ' + left + ' |');
    }
  }
}

const runs = readdirSync(RESULTS).filter(d => existsSync(join(RESULTS, d, 'results.json'))).sort();
for (const run of runs) {
  check(join(RESULTS, run), run);
  const per = join(RESULTS, run, 'per-set');
  if (existsSync(per)) for (const set of readdirSync(per)) check(join(per, set), run + '/per-set/' + set);
}
console.log(bad ? bad + ' run file(s) disagree with their results.json' : 'Every committed run\'s per-row results add up to its results.json (' + runs.join(', ') + ').');
table(join(RESULTS, PUBLISHED), 'Default set, ' + PUBLISHED);
sets(PUBLISHED);
relabel();
openclaw('openclaw-1');
for (const prev of ['pub-7', 'before-recopy']) reset(prev, 'recopy-781');
reset('recopy-781', 'checkpoint-794', { heading: 'Amendment 22', filterCurrentRows: false });
reset('books-pr2-4', 'router-v4-bridge', { heading: 'Amendment 88', filterCurrentRows: false });
reset('books-pr2-4', 'router-v4-bridge-2', { heading: 'Amendment 89', filterCurrentRows: false });
reset('readme-craft-v4-2', 'v4-gate-bridge-2', { heading: 'Amendment 97', filterCurrentRows: false });
reset('readme-craft-v4-2', 'v4-gate-bridge-3', { heading: 'Amendment 98', filterCurrentRows: false });
reset('readme-craft-v4-2', 'v4-gate-bridge-4', { heading: 'Amendment 99', filterCurrentRows: false });
reset('wave2-optional-skills-v4-15', 'v4-gate-bridge-5', { heading: 'Amendment 131', filterCurrentRows: false });
reset('v4-gate-bridge-5', 'v4-gate-bridge-6', { heading: 'Amendment 132', filterCurrentRows: false });
reset('v4-gate-bridge-6', 'v4-gate-bridge-7', { heading: 'Amendment 133', filterCurrentRows: false });
reset('v4-gate-bridge-7', 'v4-gate-bridge-8', { heading: 'Amendment 134', filterCurrentRows: false });
reset('v4-gate-bridge-8', 'v4-gate-bridge-9', { heading: 'Amendment 135', filterCurrentRows: false });
reset('v4-gate-bridge-9', 'v4-gate-bridge-10', { heading: 'Amendment 136', filterCurrentRows: false });
reset('hardware-public-sources-v4-r3', 'v4-gate-bridge-11', { heading: 'Amendment 154', filterCurrentRows: false });
reset('v4-gate-bridge-11', 'v4-gate-bridge-12', { heading: 'Amendment 155', filterCurrentRows: false });
reset('v4-gate-bridge-12', 'v4-gate-bridge-13', { heading: 'Amendment 156', filterCurrentRows: false });
reset('wave2-editable-triggers-v4-r5', 'v4-gate-bridge-14', { heading: 'Amendment 162', filterCurrentRows: false });
reset('personalized-travel-atlas-v4-r3', 'v4-gate-bridge-15', { heading: 'Amendment 179', filterCurrentRows: false });
reset('v4-gate-bridge-15', 'v4-gate-bridge-16', { heading: 'Amendment 180', filterCurrentRows: false });
reset('mega-skillify-opt-in-v4-r6', 'v4-gate-bridge-17', { heading: 'Amendment 191', filterCurrentRows: false });
reset('v4-gate-bridge-17', 'v4-gate-bridge-18', { heading: 'Amendment 192', filterCurrentRows: false });
reset('v4-gate-bridge-18', 'v4-gate-bridge-19', { heading: 'Amendment 193', filterCurrentRows: false });
reset('v4-gate-bridge-19', 'v4-gate-bridge-20', { heading: 'Amendment 194', filterCurrentRows: false });
reset('v4-gate-bridge-20', 'v4-gate-bridge-21', { heading: 'Amendment 195', filterCurrentRows: false });
reset('v4-gate-bridge-21', 'v4-gate-bridge-22', { heading: 'Amendment 196', filterCurrentRows: false });
reset('v4-gate-bridge-22', 'v4-gate-bridge-23', { heading: 'Amendment 197', filterCurrentRows: false });
reset('v4-gate-bridge-23', 'v4-gate-bridge-24', { heading: 'Amendment 198', filterCurrentRows: false });
reset('v4-gate-bridge-24', 'v4-gate-bridge-25', { heading: 'Amendment 199', filterCurrentRows: false });
reset('v4-gate-bridge-25', 'v4-gate-bridge-26', { heading: 'Amendment 200', filterCurrentRows: false });
reset('v4-gate-bridge-26', 'v4-gate-bridge-27', { heading: 'Amendment 201', filterCurrentRows: false });
reset('v4-gate-bridge-27', 'v4-gate-bridge-28', { heading: 'Amendment 202', filterCurrentRows: false });
reset('v4-gate-bridge-28', 'v4-gate-bridge-29', { heading: 'Amendment 203', filterCurrentRows: false });
reset('v4-gate-bridge-29', 'v4-gate-bridge-30', { heading: 'Amendment 204', filterCurrentRows: false });
reset('v4-gate-bridge-30', 'v4-gate-bridge-31', { heading: 'Amendment 205', filterCurrentRows: false });
reset('v4-gate-bridge-31', 'v4-gate-bridge-32', { heading: 'Amendment 206', filterCurrentRows: false });
reset('v4-gate-bridge-32', 'v4-gate-bridge-33', { heading: 'Amendment 207', filterCurrentRows: false });
reset('v4-gate-bridge-33', 'v4-gate-bridge-34', { heading: 'Amendment 208', filterCurrentRows: false });
reset('v4-gate-bridge-34', 'v4-gate-bridge-35', { heading: 'Amendment 209', filterCurrentRows: false });
reset('v4-gate-bridge-35', 'v4-gate-bridge-36', { heading: 'Amendment 210', filterCurrentRows: false });
reset('v4-gate-bridge-36', 'v4-gate-bridge-37', { heading: 'Amendment 211', filterCurrentRows: false });
reset('v4-gate-bridge-37', 'v4-gate-bridge-38', { heading: 'Amendment 212', filterCurrentRows: false });
reset('v4-gate-bridge-38', 'v4-gate-bridge-39', { heading: 'Amendment 213', filterCurrentRows: false });
reset('v4-gate-bridge-39', 'v4-gate-bridge-40', { heading: 'Amendment 214', filterCurrentRows: false });
reset('product-brief-v4-r3', 'v4-gate-bridge-41', { heading: 'Amendment 218', filterCurrentRows: false });
reset('v4-gate-bridge-41', 'v4-gate-bridge-42', { heading: 'Amendment 219', filterCurrentRows: false });
reset('v4-gate-bridge-42', 'v4-gate-bridge-43', { heading: 'Amendment 220', filterCurrentRows: false });
reset('aside-memory-v4-r2', 'v4-gate-bridge-44', { heading: 'Amendment 225', filterCurrentRows: false });
reset('v4-gate-bridge-44', 'v4-gate-bridge-45', { heading: 'Amendment 226', filterCurrentRows: false });
reset('v4-gate-bridge-45', 'v4-gate-bridge-46', { heading: 'Amendment 227', filterCurrentRows: false });
reset('v4-gate-bridge-46', 'v4-gate-bridge-47', { heading: 'Amendment 228', filterCurrentRows: false });
reset('v4-gate-bridge-47', 'v4-gate-bridge-48', { heading: 'Amendment 229', filterCurrentRows: false });
reset('v4-gate-bridge-48', 'v4-gate-bridge-49', { heading: 'Amendment 230', filterCurrentRows: false });
reset('v4-gate-bridge-49', 'v4-gate-bridge-50', { heading: 'Amendment 231', filterCurrentRows: false });
reset('v4-gate-bridge-50', 'v4-gate-bridge-51', { heading: 'Amendment 232', filterCurrentRows: false });
reset('v4-gate-bridge-51', 'v4-gate-bridge-52', { heading: 'Amendment 233', filterCurrentRows: false });
reset('v4-gate-bridge-52', 'v4-gate-bridge-53', { heading: 'Amendment 234', filterCurrentRows: false });
reset('v4-gate-bridge-53', 'v4-gate-bridge-54', { heading: 'Amendment 244', filterCurrentRows: false });
reset('v4-gate-bridge-54', 'v4-gate-bridge-55', { heading: 'Amendment 245', filterCurrentRows: false });
reset('archive-lock-advice-v4', 'v4-gate-bridge-57', { heading: 'Amendment 248', filterCurrentRows: false });
reset('v4-gate-bridge-57', 'v4-gate-bridge-58', { heading: 'Amendment 249', filterCurrentRows: false });
reset('v4-gate-bridge-58', 'v4-gate-bridge-59', { heading: 'Amendment 251', filterCurrentRows: false });
process.exit(bad ? 1 : 0);
