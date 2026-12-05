import { describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, lstatSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { materialize, originOf, parseSetup, type CatalogSpec } from '../../bench/lib/topology.ts';
import { perSkill, scoreRow, summarize, type RowResult } from '../../bench/lib/score.ts';
import { judge, leftOutLine, regression } from '../../bench/lib/bars.ts';
import type { TurnOutput } from '../../bench/lib/engine.ts';
import { estimateListing } from '../../bench/lib/listing.ts';
import { buildSessions, replay } from '../../bench/lib/replay.ts';
import { OPENCLAW_TURN } from '../../bench/lib/topology.ts';
import type { Row } from '../../bench/lib/rows.ts';

function skillsDir(names: string[]): string {
  const d = mkdtempSync(join(tmpdir(), 'bench-skills-'));
  for (const n of names) {
    mkdirSync(join(d, n), { recursive: true });
    writeFileSync(join(d, n, 'SKILL.md'), `---\nname: ${n}\ndescription: Synthetic skill ${n} for tests\n---\nBody of ${n}.\n`);
  }
  return d;
}

const spec = (): CatalogSpec => ({
  gbrainSkills: skillsDir(['keeper', 'mover']),
  gbrainKeep: ['keeper'],
  gskills: [skillsDir(['mover', 'newbie'])],
  gstackClaude: skillsDir(['review']),
  gstackCodex: skillsDir(['gstack-review', 'keeper']),
  project: skillsDir(['proj-skill']),
  gskillsPlugin: 'gsk',
});

const out = (suggestions: Array<{ id: string; name: string; catalog: string }>): TurnOutput => ({
  block: suggestions.length ? '<relevant_skills>...</relevant_skills>' : '', block_tokens: suggestions.length ? 100 : 0,
  suggestions: suggestions.map(s => ({ ...s, score: 1, match_strength: 'description' })), no_skill: false,
  block_reason: suggestions.length ? null : 'weak_top_match', budget_exhausted: false, catalog_hash: 'h', gbrain_version: 't',
});

describe('materialize', () => {
  test('Claude Code: GBrain and gskills as plugins, gstack in the user folder, project catalog', () => {
    const root = mkdtempSync(join(tmpdir(), 'bench-root-'));
    const m = materialize(root, parseSetup('claude-code+gstack'), spec());
    expect(m.catalogs.map(c => c.name)).toEqual(['claude-code-user', 'claude-code-plugins', 'claude-code-project-bench']);
    expect(m.present).toEqual({ gbrain: ['keeper'], gskills: ['mover', 'newbie'], gstack: ['review'], project: ['proj-skill'], distractor: [] });
    const installed = JSON.parse(readFileSync(join(root, 'home', '.claude', 'plugins', 'installed_plugins.json'), 'utf8'));
    expect(Object.keys(installed.plugins).sort()).toEqual(['gbrain@bench', 'gsk@bench']);
    expect(existsSync(join(root, 'home', 'plugins', 'gbrain', 'skills', 'mover'))).toBe(false);
    expect(originOf(m, { id: 'gsk:mover', name: 'mover', catalog: 'claude-code-plugins' })).toBe('gskills');
    expect(originOf(m, { id: 'gbrain:keeper', name: 'keeper', catalog: 'claude-code-plugins' })).toBe('gbrain');
    expect(originOf(m, { id: 'review', name: 'review', catalog: 'claude-code-user' })).toBe('gstack');
    expect(m.nativeListing.map(e => e.id).sort()).toEqual(['gbrain:keeper', 'gsk:mover', 'gsk:newbie', 'proj-skill', 'review']);
  });
  test('Codex: one user catalog over three folders, earlier folders win a duplicate name', () => {
    const m = materialize(mkdtempSync(join(tmpdir(), 'bench-root-')), parseSetup('codex+gstack'), spec());
    expect(m.catalogs.map(c => c.name)).toEqual(['codex-user', 'codex-project-bench']);
    expect(m.catalogs[0]!.build.filter(a => a === '--dir').length).toBe(3);
    expect(m.duplicates).toEqual(['gstack:keeper (kept gbrain)']);
    expect(originOf(m, { id: 'newbie', name: 'newbie', catalog: 'codex-user' })).toBe('gskills');
  });
  test('installed gstack keeps its symlinks; copied gstack is plain files', () => {
    const real = skillsDir(['qa']);
    const linked = mkdtempSync(join(tmpdir(), 'bench-linked-'));
    mkdirSync(join(linked, 'qa'));
    symlinkSync(join(real, 'qa', 'SKILL.md'), join(linked, 'qa', 'SKILL.md'));
    for (const mode of ['installed', 'copied'] as const) {
      const root = mkdtempSync(join(tmpdir(), 'bench-root-'));
      materialize(root, parseSetup('claude-code+gstack'), { ...spec(), gstackClaude: linked, gstackMode: mode });
      expect(lstatSync(join(root, 'home', '.claude', 'skills', 'qa', 'SKILL.md')).isSymbolicLink()).toBe(mode === 'installed');
    }
  });
  test('OpenClaw: one catalog built for openclaw over the kept GBrain skills and gskills; crowded adds each distractor folder', () => {
    const distractors = mkdtempSync(join(tmpdir(), 'bench-distractors-'));
    for (const [r, names] of [['root-1', ['plant-log']], ['root-2', ['bike-plan', 'keeper']]] as const) {
      const d = skillsDir([...names]);
      cpSync(d, join(distractors, r), { recursive: true });
    }
    const plain = materialize(mkdtempSync(join(tmpdir(), 'bench-root-')), parseSetup('openclaw'), { ...spec(), distractors });
    expect(plain.catalogs.map(c => c.name)).toEqual(['openclaw-main']);
    expect(plain.catalogs[0]!.build.slice(-2)).toEqual(['--harness', 'openclaw']);
    expect(plain.catalogs[0]!.build.filter(a => a === '--dir').length).toBe(2);
    expect(plain.present).toEqual({ gbrain: ['keeper'], gskills: ['mover', 'newbie'], gstack: [], project: [], distractor: [] });
    const crowded = materialize(mkdtempSync(join(tmpdir(), 'bench-root-')), parseSetup('openclaw+crowded'), { ...spec(), distractors });
    expect(crowded.catalogs[0]!.build.filter(a => a === '--dir').length).toBe(4);
    expect(crowded.present.distractor).toEqual(['plant-log', 'bike-plan']);
    expect(crowded.duplicates).toEqual(['distractor:keeper (kept gbrain)']);
    expect(originOf(crowded, { id: 'plant-log', name: 'plant-log', catalog: 'openclaw-main' })).toBe('distractor');
    expect(() => materialize(mkdtempSync(join(tmpdir(), 'b-')), parseSetup('openclaw+crowded'), spec())).toThrow(/distractor/);
    expect(() => materialize(mkdtempSync(join(tmpdir(), 'b-')), parseSetup('openclaw+crowded'), { ...spec(), distractors: mkdtempSync(join(tmpdir(), 'bench-empty-')) })).toThrow(/found no distractor skills/);
    expect(() => parseSetup('openclaw+gstack')).toThrow(/unknown setup/);
  });
  test("replay sends the setup's own turn settings, so an OpenClaw replay ranks the way the plugin does", async () => {
    const m = materialize(mkdtempSync(join(tmpdir(), 'bench-root-')), parseSetup('openclaw'), spec());
    const sent: Array<Record<string, unknown>> = [];
    const engine = { kind: 'cli', version: () => '0', resolve: async (_h: string, _c: string[], input: Record<string, unknown>) => { sent.push(input); return out([]); } } as never;
    const turn = { harness: 'openclaw', top_k: 5, top_gate: 0.6, ...OPENCLAW_TURN };
    await replay(engine, m, [[{ id: 'a', intent: 'plan my week', expected_skill: null, source: 'skill-text', half: 'heldout' }]], 1000, turn, 't');
    expect(sent).toEqual([{ message: 'plan my week', harness: 'openclaw', top_k: 3, top_gate: 0.6, min_match_strength: 'description', session_id: 'replay-t-1000-0' }]);
  });
  test('refuses a gstack setup without a gstack folder', () => {
    expect(() => materialize(mkdtempSync(join(tmpdir(), 'b-')), parseSetup('codex+gstack'), { ...spec(), gstackCodex: undefined })).toThrow(/gstack/);
  });
});

describe('scoring', () => {
  const m = materialize(mkdtempSync(join(tmpdir(), 'bench-root-')), parseSetup('claude-code'), spec());
  const r = (id: string, skill: string | null, extra: Partial<Row> = {}): Row => ({ id, intent: id, expected_skill: skill, source: 'skill-text', half: 'heldout', ...extra });
  test('a hit needs the right skill from the right origin', () => {
    expect(scoreRow(m, r('a', 'mover'), out([{ id: 'gsk:mover', name: 'mover', catalog: 'claude-code-plugins' }])).hit).toBe(true);
    expect(scoreRow(m, r('b', 'keeper'), out([{ id: 'gsk:keeper', name: 'keeper', catalog: 'claude-code-plugins' }])).hit).toBe(false);
    expect(scoreRow(m, r('c', 'keeper', { ambiguous_with: ['newbie'] }), out([{ id: 'gsk:newbie', name: 'newbie', catalog: 'claude-code-plugins' }])).hit).toBe(true);
    expect(scoreRow(m, r('d', 'mover'), out([])).hit).toBe(false);
    expect(scoreRow(m, r('e', 'not-here'), out([])).kind).toBe('absent');
    expect(scoreRow(m, r('f', null), out([{ id: 'proj-skill', name: 'proj-skill', catalog: 'claude-code-project-bench' }])).block).toBe(true);
  });
  test('summaries, verdicts and the per-skill bar', () => {
    const results: RowResult[] = [];
    for (let i = 0; i < 400; i++) results.push(scoreRow(m, r(`s${i}`, 'mover', { source: i % 3 ? 'skill-text' : 'task-list' }), out(i < 290 ? [{ id: 'gsk:mover', name: 'mover', catalog: 'claude-code-plugins' }] : [])));
    for (let i = 0; i < 300; i++) results.push(scoreRow(m, r(`n${i}`, null, { source: i % 3 ? 'skill-text' : 'task-list' }), out(i < 30 ? [{ id: 'gbrain:keeper', name: 'keeper', catalog: 'claude-code-plugins' }] : [])));
    const s = summarize(results);
    expect(s.skill.k).toBe(290);
    expect(s.noSkill.k).toBe(30);
    const share = results.filter(x => x.source === 'task-list').length / results.length;
    expect(judge(s, share).pass).toBe(true);
    const tooFew = summarize(results.slice(0, 100).concat(results.slice(400, 500)));
    expect(judge(tooFew, share).powered).toBe(false);
    expect(perSkill(results, ['mover', 'newbie'])).toEqual([
      { skill: 'mover', heldout: 400, hits: 290, pass: true },
      { skill: 'newbie', heldout: 0, hits: 0, pass: false },
    ]);
  });
  test('the no-skill bar is judged on the Wilson upper bound', () => {
    const results: RowResult[] = [];
    for (let i = 0; i < 400; i++) results.push(scoreRow(m, r(`s${i}`, 'mover'), out([{ id: 'gsk:mover', name: 'mover', catalog: 'claude-code-plugins' }])));
    for (let i = 0; i < 300; i++) results.push(scoreRow(m, r(`n${i}`, null, { source: 'task-list' }), out(i < 54 ? [{ id: 'gbrain:keeper', name: 'keeper', catalog: 'claude-code-plugins' }] : [])));
    const v = judge(summarize(results), 0.5);
    expect(v.noSkillOk).toBe(false);
  });
  test('regression: a 4-point paired drop fails, a 2-point drop passes', () => {
    const mk = (hits: number) => [...Array(100)].map((_, i) => ({ id: `s${i}`, half: 'heldout', kind: 'skill', expected: 'a', accepted: ['a'], hit: i < hits, block: i < hits } as RowResult));
    expect(regression(mk(76), mk(80)).pass).toBe(false);
    expect(regression(mk(78), mk(80)).pass).toBe(true);
  });
  test('regression: no paired rows is a failure, not a pass', () => {
    const skill = (id: string) => ({ id, half: 'heldout', kind: 'skill', expected: 'a', accepted: ['a'], hit: true, block: true } as RowResult);
    const none = (id: string) => ({ id, half: 'heldout', kind: 'no-skill', expected: null, accepted: [], hit: false, block: false } as RowResult);
    expect(regression([skill('a'), none('n1')], []).pass).toBe(false);
    const r = regression([skill('b'), none('n2')], [skill('a'), none('n1')]);
    expect(r.pass).toBe(false);
    expect(r.reasons).toEqual(['no held-out skill rows pair with the previous run', 'no held-out no-skill rows pair with the previous run']);
    expect(regression([skill('a'), none('n1')], [skill('a'), none('n1')]).pass).toBe(true);
  });
  test('regression: a row pairs only when both runs held it out', () => {
    const row = (id: string, half: 'heldout' | 'dev', hit: boolean) => ({ id, half, kind: 'skill', expected: 'a', accepted: ['a'], hit, block: hit } as RowResult);
    const r = regression([row('a', 'dev', false), row('b', 'heldout', true)], [row('a', 'heldout', true), row('b', 'heldout', true)]);
    expect(r.skill.n).toBe(1);
  });
  test('regression: a 4-point paired rise in no-skill blocks fails', () => {
    const mk = (b: number) => [...Array(100)].map((_, i) => ({ id: `n${i}`, half: 'heldout', kind: 'no-skill', expected: null, accepted: [], hit: false, block: i < b } as RowResult));
    expect(regression(mk(14), mk(10)).pass).toBe(false);
    expect(regression(mk(12), mk(10)).pass).toBe(true);
  });
  test('regression: a relabelled row is left out of the pairing and counted, not scored as a routing change', () => {
    const row = (id: string, expected: string | null, accepted: string[] | undefined, hit: boolean, kind: RowResult['kind'] = expected ? 'skill' : 'no-skill') =>
      ({ id, half: 'heldout', kind, expected, accepted, hit, block: hit } as RowResult);
    const before = [row('a', 'old', ['old'], true), row('b', 'b', ['b'], true), row('c', 'c', ['c'], true), row('d', 'd', ['d'], true), row('e', 'e', undefined, true), row('n', null, [], false)];
    const after = [row('a', 'new', ['new'], false), row('b', 'b', ['b', 'x'], false), row('c', 'c', ['c'], false, 'absent'), row('d', 'd', ['d'], true), row('e', 'e', ['e'], true), row('n', null, [], false)];
    const r = regression(after, before);
    expect(r.skill.n).toBe(1);
    expect(r.noSkill.n).toBe(1);
    expect(r.pass).toBe(true);
    expect(r.left_out).toEqual({ count: 4, reasons: { 'expected skill changed': 1, 'accepted alternates changed': 1, 'kind changed': 1, 'accepted alternates unknown': 1 } });
    expect(leftOutLine(r.left_out)).toBe('4 rows left out (1 accepted alternates changed, 1 accepted alternates unknown, 1 expected skill changed, 1 kind changed)');
    expect(regression(before, before).left_out.count).toBe(1);
  });
  test('regression: the same alternates in another order still pair', () => {
    const row = (accepted: string[]) => ({ id: 'a', half: 'heldout', kind: 'skill', expected: 'a', accepted, hit: true, block: true } as RowResult);
    expect(regression([row(['a', 'b'])], [row(['b', 'a'])]).left_out.count).toBe(0);
  });
});

describe('listing estimate', () => {
  test('drops the fewest descriptions needed to fit the budget', () => {
    const entries = [...Array(100)].map((_, i) => ({ id: `s${i}`, description: 'x'.repeat(200) }));
    const e = estimateListing(entries, [200_000]);
    expect(e.windows[0]!.budgetChars).toBe(8000);
    expect(e.windows[0]!.listedChars).toBeLessThanOrEqual(8000);
    expect(e.windows[0]!.descriptionsDropped).toBeGreaterThan(0);
    expect(estimateListing(entries.slice(0, 5), [200_000]).windows[0]!.descriptionsDropped).toBe(0);
    expect(estimateListing([{ id: 'a', description: 'y'.repeat(5000) }]).fullChars).toBe('- a: '.length + 1536 + 1);
  });
});

describe('session replay', () => {
  test('cuts held-out rows into fixed sessions deterministically', () => {
    const rows: Row[] = [...Array(70)].map((_, i) => ({ id: `r${i}`, intent: 'x', expected_skill: null, source: 'task-list', half: i < 65 ? 'heldout' : 'dev' }));
    const a = buildSessions(rows, 5, 30);
    expect(a.length).toBe(2);
    expect(a.flat().every(r => r.half === 'heldout')).toBe(true);
    expect(buildSessions([...rows].reverse(), 5, 30)).toEqual(a);
  });
});
