import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = process.env.GBRAIN_ROOT;
const REPO = join(import.meta.dir, '..', '..');

describe('bench against a real GBrain', () => {
  test.skipIf(!root)('runs both setups through the CLI and the in-process resolver with identical results', () => {
    const work = mkdtempSync(join(tmpdir(), 'bench-int-'));
    const map = JSON.parse(readFileSync(join(REPO, 'coverage', 'gbrain-skills.json'), 'utf8')).skills as Record<string, { disposition: string }>;
    const gsk = join(work, 'gskills');
    mkdirSync(gsk);
    for (const [n, v] of Object.entries(map)) if (v.disposition === 'move') cpSync(join(root!, 'skills', n), join(gsk, n), { recursive: true });
    // A newer GBrain can keep skills an older one doesn't have yet.
    const kept = Object.entries(map).filter(([n, v]) => v.disposition === 'keep' && existsSync(join(root!, 'skills', n, 'SKILL.md')));
    expect(kept.length).toBeGreaterThanOrEqual(50);
    const lines = (f: string) => readFileSync(join(REPO, 'bench', 'rows', f), 'utf8').trim().split('\n');
    const rows = [...lines('gbrain.jsonl').slice(0, 30), ...lines('no-skill.jsonl').slice(0, 20)];
    writeFileSync(join(work, 'rows.jsonl'), rows.join('\n') + '\n');
    const out = join(work, 'out');
    const r = spawnSync('bun', [join(REPO, 'bench', 'run.ts'), '--gbrain', `bun ${join(root!, 'src', 'cli.ts')}`, '--gbrain-src', root!, '--gbrain-skills', join(root!, 'skills'), '--gskills', gsk, '--rows', join(work, 'rows.jsonl'), '--setups', 'claude-code,codex', '--parity', '10', '--out', out], { encoding: 'utf8', env: { ...process.env, GBRAIN_HOME: join(work, 'home') } });
    expect([0, 3]).toContain(r.status);
    const res = JSON.parse(readFileSync(join(out, 'results.json'), 'utf8'));
    expect(res.setups.map((s: { setup: string }) => s.setup)).toEqual(['claude-code', 'codex']);
    for (const s of res.setups) {
      expect(s.parity.checked).toBe(10);
      expect(s.parity.mismatches).toEqual([]);
      expect(s.present.gskills).toBe(26);
      expect(s.present.gbrain).toBe(kept.length);
      expect(s.heldout.skill.n + s.dev.skill.n).toBe(30);
    }
  }, 120_000);
  test.skipIf(!root)('measures OpenClaw alone and crowded with the plugin\'s top_k 3 and description floor, identical through the CLI', () => {
    const work = mkdtempSync(join(tmpdir(), 'bench-int-'));
    const lines = (f: string) => readFileSync(join(REPO, 'bench', 'rows', f), 'utf8').trim().split('\n');
    writeFileSync(join(work, 'rows.jsonl'), [...lines('gbrain.jsonl').slice(0, 30), ...lines('no-skill.jsonl').slice(0, 20)].join('\n') + '\n');
    const out = join(work, 'out');
    const r = spawnSync('bun', [join(REPO, 'bench', 'run.ts'), '--gbrain', `bun ${join(root!, 'src', 'cli.ts')}`, '--gbrain-src', root!, '--gbrain-skills', join(root!, 'skills'), '--gskills', join(REPO, 'skills'), '--rows', join(work, 'rows.jsonl'), '--setups', 'openclaw,openclaw+crowded', '--parity', '10', '--out', out], { encoding: 'utf8', env: { ...process.env, GBRAIN_HOME: join(work, 'home') } });
    expect([0, 3]).toContain(r.status);
    const res = JSON.parse(readFileSync(join(out, 'results.json'), 'utf8'));
    expect(res.setups.map((s: { setup: string }) => s.setup)).toEqual(['openclaw', 'openclaw+crowded']);
    expect(res.receipt.settings.openclaw).toEqual({ top_k: 3, min_match_strength: 'description', top_gate: 0.6 });
    for (const s of res.setups) expect(s.parity.mismatches).toEqual([]);
    expect(res.setups[0].present.distractor).toBe(0);
    expect(res.setups[1].present.distractor).toBe(700);
    for (const name of ['openclaw', 'openclaw+crowded']) {
      const rows = readFileSync(join(out, `rows-${name}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { suggested: string[] });
      expect(Math.max(...rows.map(x => x.suggested.length))).toBeLessThanOrEqual(3);
    }
  }, 300_000);
});
