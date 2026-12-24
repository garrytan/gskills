import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSkillIndex, resolveSkills } from '../dist/resolver/index.js';
import { runtime } from './runtime.mjs';

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('OpenClaw blocks count real path lengths on the gbrain host and stay within its documented 150 tokens', async (t) => {
  const dir = tempDir(t, 'core-host-budget-');
  const rows = ['alpha', 'beta', 'gamma'].map((name, i) => ({
    id: `skill-${name}`, name: `skill-${name}`, description: `${name} longpathprobe summary`,
    path: `/workspace/${name[0].repeat(112 + i * 4)}/${name}/SKILL.md`,
  }));
  const file = join(dir, 'skills.json');
  writeFileSync(file, JSON.stringify(rows));
  const ask = async (hostId) => {
    const root = join(dir, hostId);
    mkdirSync(root, { recursive: true });
    const host = { ...runtime(root), hostId };
    await buildSkillIndex({ catalog: 'long', fromJson: file, harness: 'openclaw' }, { runtime: host, env: {} });
    return (await resolveSkills(
      { message: 'longpathprobe', harness: 'openclaw', top_k: 3, top_gate: 0 },
      { runtime: host, catalogs: ['long'], offline: true, env: {} },
    )).output;
  };

  const gbrain = await ask('gbrain');
  assert.ok(gbrain.block_tokens <= 150, `got ${gbrain.block_tokens}`);
  assert.equal(gbrain.suggestions.length, 2);
  for (const s of gbrain.suggestions) assert.ok(gbrain.block.includes(s.path));

  const gskills = await ask('gskills');
  assert.equal(gskills.suggestions.length, 3, 'path length does not cost a gskills user a suggestion');
  assert.ok(gskills.block.includes('<this-skill-dir>'));
});
