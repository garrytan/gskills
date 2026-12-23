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

test('a request that is one word from a trigger or routing phrase suggests the skill; that word in a longer message or a follow-up does not', async (t) => {
  const dir = tempDir(t, 'core-short-requests-');
  const host = runtime(join(dir, 'state'));
  mkdirSync(host.paths.stateRoot, { recursive: true });
  const rows = [
    {
      id: 'weather-check', name: 'weather-check', description: 'Local meteorological observations',
      triggers: ['is it going to rain', 'umbrella today', 'temperature outside', 'wind advisory alert', 'storm warning check'],
    },
    {
      id: 'daily-agenda', name: 'daily-agenda', description: 'Morning overview',
      routing: ['what is on my plate', 'show commitments due soon', 'summarize upcoming appointments', 'anything urgent waiting'],
    },
    ...Array.from({ length: 60 }, (_, i) => ({
      id: `filler-${i}`, name: `filler-${i}`, description: `Specialized workflow number ${i} for alpha${i}`,
      triggers: [`run alpha${i} pipeline`],
    })),
  ];
  const file = join(dir, 'skills.json');
  writeFileSync(file, JSON.stringify(rows));
  await buildSkillIndex({ catalog: 'short', fromJson: file, harness: 'claude-code' }, { runtime: host, env: {} });
  const ask = async (message) => (await resolveSkills(
    { message, harness: 'claude-code' },
    { runtime: host, catalogs: ['short'], offline: true, env: {} },
  )).output;

  for (const [message, id] of [
    ['rain?', 'weather-check'],
    ['temperature', 'weather-check'],
    ['the umbrella?', 'weather-check'],
    ['appointments?', 'daily-agenda'],
  ]) {
    assert.equal((await ask(message)).suggestions[0]?.id, id, message);
  }
  assert.deepEqual((await ask('summarize it now')).suggestions, [], 'a follow-up on the work at hand is not a new request');
  assert.deepEqual((await ask('caught in the storm')).suggestions, [], 'an idiom is not a request');
  const longer = await ask('Fix the login parser bug caused by temperature rounding');
  assert.deepEqual(longer.suggestions, []);
  assert.equal(longer.block_reason, 'weak_top_match');
});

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
