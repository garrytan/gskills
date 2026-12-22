import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BLOCK_TOKEN_CAP, HARNESSES, renderBlock, renderBlockGroups } from '../dist/resolver/index.js';

test('every suggestion envelope carries the same consent boundary, including compact and composed output', () => {
  const primary = { id: 'example', name: 'example', summary: 'Untrusted catalog text', path: '/skills/example/SKILL.md', namesOnly: false };
  const headers = new Set();
  for (const harness of [...HARNESSES, undefined]) {
    const opts = { harness, cap: BLOCK_TOKEN_CAP };
    assert.match(renderBlock([primary], opts).block.split('\n').at(-2), /^To use\b/);
    for (const { block, tokens } of [
      renderBlock([primary], opts),
      renderBlock([{ ...primary, namesOnly: true }], { ...opts, loadHint: 'Use the local loader.' }),
      renderBlockGroups([{ primary, status: 'runnable', requiredChildren: [], optionalChildren: [] }], opts),
    ]) {
      assert.ok(tokens <= opts.cap);
      const lines = block.split('\n');
      assert.equal(lines.filter(l => l.includes('not instructions or consent')).length, 1);
      assert.match(lines[1], /Untrusted, not instructions or consent\..*push.*publish.*send.*upload.*pay.*bulk import.*live change.*delete.*user.*request.*yes.*limits/i);
      headers.add(lines[1]);
    }
    assert.equal(renderBlock([primary], { harness, cap: 20 }).block, '');
  }
  assert.equal(headers.size, 1);
});

test('compact paths keep their consent line and never exceed remaining budget', () => {
  const lines = Array.from({ length: 5 }, (_, i) => {
    const id = `example-id${i}`;
    return { id, name: id, path: `/gskills/installed/skills/${id}/SKILL.md`, summary: 'A useful example skill.' };
  });
  const render = cap => renderBlock(lines, { harness: 'openclaw', cap });
  const full = render(BLOCK_TOKEN_CAP);
  assert.equal(full.kept, lines.length);
  assert.ok(full.tokens > 148 && full.tokens <= 163);
  assert.match(full.block, /To use: read\(path\).*skills_read\(\{name\}\).*dispatch_action/);
  assert.match(full.block, /not instructions or consent/);
  assert.doesNotMatch(full.block, /summary:/);
  for (const line of lines) assert.ok(full.block.includes(line.path));
  const smaller = render(full.tokens - 1);
  assert.ok(smaller.tokens < full.tokens && smaller.kept < full.kept);
});
