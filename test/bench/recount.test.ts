import { expect, test } from 'bun:test';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { regression } from '../../bench/lib/bars.ts';
import { previousWasCounted } from '../../bench/run.ts';
import { loadRows } from '../../bench/lib/rows.ts';

const ROOT = join(import.meta.dir, '..', '..');
const rowFiles = () => [
  ...readdirSync(join(ROOT, 'bench', 'rows')).map(f => join(ROOT, 'bench', 'rows', f)),
  ...readdirSync(join(ROOT, 'bench', 'routing')).filter(d => d.startsWith('w')).flatMap(d => readdirSync(join(ROOT, 'bench', 'routing', d)).filter(f => f.endsWith('.jsonl')).map(f => join(ROOT, 'bench', 'routing', d, f))),
];

test('the recount of the committed runs gives the numbers the main README publishes', () => {
  const run = Bun.spawnSync(['bun', join(ROOT, 'bench', 'recount.ts')], { cwd: ROOT });
  const out = run.stdout.toString();
  expect(run.exitCode).toBe(0);
  const section = readFileSync(join(ROOT, 'README.md'), 'utf8').split('## What the routing bench measured')[1].split('\n## ')[0];
  const counts = [...section.matchAll(/^\| .+ \| (\d+ of \d+ \(\d+\.\d%\)) \| (\d+ of \d+ \(\d+\.\d%\)) \|$/gm)];
  expect(counts.length).toBe(4);
  for (const m of counts) expect(out).toContain(' | ' + m[1] + ' | ' + m[2] + ' |');
  const sets = [...section.matchAll(/^\| ([a-z-]+) \| (\d+) \| ([-+]\d+\.\d points) \| ([-+]\d+\.\d points) \| (\+\d+ tokens) \|$/gm)];
  expect(sets.length).toBe(15);
  for (const m of sets) expect(out).toContain('| ' + m.slice(1).join(' | ') + ' | yes |');
  const net = out.match(/largest net change from one set, in either kind of request: (\d+) requests/)![1];
  const flipped = out.match(/most requests that flipped .* in one kind of request: (\d+)/)![1];
  expect(section).toContain('changes the net count of either kind of request by at most ' + net + ',');
  expect(section).toContain('flips the result of at most ' + flipped + ' requests of one kind');
});

test('a catalog that moved after pub-1 skips its re-scoring instead of failing the recount', () => {
  const dir = mkdtempSync(join(tmpdir(), 'recount-'));
  cpSync(join(ROOT, 'bench'), join(dir, 'bench'), { recursive: true });
  cpSync(join(ROOT, 'coverage'), join(dir, 'coverage'), { recursive: true });
  const sets = JSON.parse(readFileSync(join(ROOT, 'sets.json'), 'utf8'));
  sets.sets.default.skills.push('a-skill-added-later');
  writeFileSync(join(dir, 'sets.json'), JSON.stringify(sets));
  const run = Bun.spawnSync(['bun', join(dir, 'bench', 'recount.ts')], { cwd: dir });
  expect(run.exitCode).toBe(0);
  expect(run.stdout.toString()).toContain('Amendment 5, item 4: not re-scored');
});

test('every committed full run can be the --previous run of a later counted run', () => {
  const labels = new Map(loadRows(rowFiles()).map(r => [r.id, r]));
  const results = join(ROOT, 'bench', 'results');
  let checked = 0;
  for (const run of readdirSync(results)) {
    for (const f of readdirSync(join(results, run)).filter(x => /^rows-.+\.jsonl$/.test(x))) {
      const rows = readFileSync(join(results, run, f), 'utf8').trim().split('\n').map(l => JSON.parse(l));
      for (const r of rows) {
        const label = labels.get(r.id);
        r.accepted = !label || label.expected_skill === null ? [] : [label.expected_skill, ...(label.ambiguous_with ?? [])];
      }
      const held = rows.filter(r => r.kind === 'skill' || r.kind === 'no-skill');
      const reg = regression(rows, rows);
      expect({ run, f, paired: reg.skill.n + reg.noSkill.n }).toEqual({ run, f, paired: held.length });
      checked++;
    }
  }
  expect(checked).toBe(2510);
});

test('gate-excluded picker runs are rejected as --previous runs while plain checkpoint and router-v4 bridge runs are accepted', () => {
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'checkpoint-794'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'checkpoint-794-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'router-v4-bridge'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'router-v4-bridge-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'router-v4-bridge-2'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'router-v4-bridge-2-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-2'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-2-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-3'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-3-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-5'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-5-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-6'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-6-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-7'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-7-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-8'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-8-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-9'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-9-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-10'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-10-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-11'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-11-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-12'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-12-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-13'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-13-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-14'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-14-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-15'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-15-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-16'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-16-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-17'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-17-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-18'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-18-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-19'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-19-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-20'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-20-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-21'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-21-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-22'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-22-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-23'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-23-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-24'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-24-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-25'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-25-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-26'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-26-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-27'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-27-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-28'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-28-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-29'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-29-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-30'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'v4-gate-bridge-30-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'enrichment-privacy-fields-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'enrichment-privacy-fields-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'edit-video-frames-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'edit-video-frames-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'edit-video-frames-v4-r2'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'edit-video-frames-v4-r2-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'plain-english-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'plain-english-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'swiss-editorial-preset-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'swiss-editorial-preset-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'swiss-editorial-preset-v4-r2'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'swiss-editorial-preset-v4-r2-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'swiss-editorial-preset-v4-r3'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'swiss-editorial-preset-v4-r3-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'swiss-editorial-preset-v4-r4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'swiss-editorial-preset-v4-r4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'swiss-editorial-preset-v4-r5'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'swiss-editorial-preset-v4-r5-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'optional-fp-hygiene-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'optional-fp-hygiene-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'optional-fp-hygiene-v4-r2'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'optional-fp-hygiene-v4-r2-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-batch1-v4-final'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-batch1-v4-final-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-batch1-v4-final-r2'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-batch1-v4-final-r2-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-batch2-refs-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-batch2-refs-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-batch2-refs-v4-r2'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-batch2-refs-v4-r2-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-batch3-refs-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-batch3-refs-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-batch3-refs-v4-r2'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-batch3-refs-v4-r2-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'locked-gbrain-recopy-833-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'locked-gbrain-recopy-833-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'locked-gbrain-recopy-849-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'locked-gbrain-recopy-849-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'page-layout-svg-css-chart-memo-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'page-layout-svg-css-chart-memo-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'crossfire-discovery-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'crossfire-discovery-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'personalized-travel-atlas-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'personalized-travel-atlas-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r2'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r2-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r3'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r3-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r5'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r5-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r6'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r6-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r7'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r7-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r8'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r8-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r9'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r9-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r10'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r10-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r11'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'essay-review-consent-v4-r11-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'mega-skillify-opt-in-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'mega-skillify-opt-in-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'mega-skillify-opt-in-v4-r2'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'mega-skillify-opt-in-v4-r2-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-prose-polish-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-prose-polish-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-prose-polish-v4-r2'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-prose-polish-v4-r2-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-prose-polish-v4-r3'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-prose-polish-v4-r3-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-public-sources-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-public-sources-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-public-sources-v4-r2'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'hardware-public-sources-v4-r2-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'wave2-editable-triggers-v4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'wave2-editable-triggers-v4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'wave2-editable-triggers-v4-r2'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'wave2-editable-triggers-v4-r2-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'wave2-editable-triggers-v4-r3'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'wave2-editable-triggers-v4-r3-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'wave2-editable-triggers-v4-r4'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'wave2-editable-triggers-v4-r4-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'wave2-editable-triggers-v4-r5'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'wave2-editable-triggers-v4-r5-all-sets'))).toBe(true);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'checkpoint-794-picker'))).toBe(false);
  expect(previousWasCounted(join(ROOT, 'bench', 'results', 'checkpoint-794-picker-all-sets'))).toBe(false);
});

test('Amendment 22 reset recount pairs recorded ids directly even when later row edits remove a held-out row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'recount-a22-'));
  try {
    cpSync(join(ROOT, 'bench'), join(dir, 'bench'), { recursive: true });
    cpSync(join(ROOT, 'coverage'), join(dir, 'coverage'), { recursive: true });
    cpSync(join(ROOT, 'sets.json'), join(dir, 'sets.json'));
    const targetId = 'g-ingest-6';
    const scoredRow = readFileSync(join(dir, 'bench', 'results', 'recopy-781', 'rows-claude-code.jsonl'), 'utf8')
      .trim().split('\n').map(l => JSON.parse(l)).find(r => r.id === targetId);
    expect(scoredRow?.half).toBe('heldout');
    expect(scoredRow?.kind).toBe('skill');
    const gbrainPath = join(dir, 'bench', 'rows', 'gbrain.jsonl');
    const lines = readFileSync(gbrainPath, 'utf8').trim().split('\n');
    const kept = lines.filter(l => JSON.parse(l).id !== targetId);
    expect(kept.length).toBe(lines.length - 1);
    writeFileSync(gbrainPath, kept.join('\n') + '\n');
    const run = Bun.spawnSync(['bun', join(dir, 'bench', 'recount.ts')], { cwd: dir });
    const out = run.stdout.toString();
    expect(run.exitCode).toBe(0);
    expect(out).toContain('## Amendment 22: recopy-781');
    expect(out).toContain('| claude-code | 349 of 633 (55.1%) | 338 of 633 (53.3%) |');
    expect(out).toContain('| claude-code | 681 of 1076 (63.2%) | 672 of 1076 (62.4%) |');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
