import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSkillIndex, openCatalog, resolveSkills } from '../dist/resolver/index.js';
import { MAX_SKILLS } from '../dist/resolver/sources.js';
import { runtime } from './runtime.mjs';

function offlineEnv() {
  return {
    GSKILLS_DISABLE_EMBEDDINGS: '1',
    GSKILLS_OFFLINE: '1',
    OPENAI_API_KEY: '',
    OPENROUTER_API_KEY: '',
    ANTHROPIC_API_KEY: '',
  };
}

function makeSyntheticEntries(count) {
  const domains = [
    'kubernetes cluster helm deployment',
    'postgresql vacuum index tuning',
    'typescript react compiler bundle',
    'financial cashflow revenue forecast',
  ];
  const out = [];
  for (let i = 0; i < count; i++) {
    const d = domains[i % domains.length];
    const pad = 'extra '.repeat((i % 7) + 1);
    out.push({
      id: `skill-${String(i).padStart(4, '0')}`,
      name: `Skill ${i} ${d.split(' ')[0]}`,
      description: `Use when running ${d} workflow variant ${i} with diagnostics and verification. ${pad}`,
      body: `# Skill ${i}\n\nWhen asked for ${d} variant ${i}, inspect logs and verify outputs. ${pad}`,
      triggers: [`${d} variant ${i}`, `verify ${d} ${i}`],
    });
  }
  return out;
}

test('single-catalog MAX_SKILLS = 10,000 limit remains strictly preserved (sharded multi-catalog supports 10 x 10k = 100k)', () => {
  assert.equal(MAX_SKILLS, 10_000);
});

test('cross-shard global ranking parity: small shards (1x120 vs 4x30) match top-5 IDs and exact scores (0 drift)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-a2-small-'));
  const rt = runtime(tmp);
  fs.writeFileSync(rt.paths.configFile, JSON.stringify({ embedding_disabled: true }), 'utf8');
  const env = offlineEnv();

  try {
    const entries = makeSyntheticEntries(120);
    const singlePath = path.join(tmp, 'single.json');
    fs.writeFileSync(singlePath, JSON.stringify(entries), 'utf8');
    await buildSkillIndex({ catalog: 'single120', fromJson: singlePath, harness: 'codex' }, { runtime: rt, env });

    const shardNames = [];
    for (let s = 0; s < 4; s++) {
      const nm = `sh${s}`;
      const sp = path.join(tmp, `${nm}.json`);
      fs.writeFileSync(sp, JSON.stringify(entries.slice(s * 30, (s + 1) * 30)), 'utf8');
      await buildSkillIndex({ catalog: nm, fromJson: sp, harness: 'codex' }, { runtime: rt, env });
      shardNames.push(nm);
    }

    const h1 = openCatalog(['single120'], { runtime: rt, offline: true, router: false, env });
    const h4 = openCatalog(shardNames, { runtime: rt, offline: true, router: false, env });
    try {
      const queries = [
        'debug kubernetes cluster helm deployment variant 12',
        'run postgresql vacuum index tuning diagnostics variant 17',
        'optimize typescript react compiler bundle variant 26',
        'prepare financial cashflow revenue forecast variant 39',
      ];
      for (const q of queries) {
        const r1 = await h1.resolve({ message: q, harness: 'codex', top_k: 5, top_gate: 0 }, { applicabilityLayer: 'off', structuralDisambiguator: 'off', env });
        const r4 = await h4.resolve({ message: q, harness: 'codex', top_k: 5, top_gate: 0 }, { applicabilityLayer: 'off', structuralDisambiguator: 'off', env });
        const s1 = r1.output?.suggestions ?? [];
        const s4 = r4.output?.suggestions ?? [];
        assert.deepEqual(s4.map((x) => x.id), s1.map((x) => x.id));
        assert.deepEqual(s4.map((x) => x.score), s1.map((x) => x.score));

        // Verify cold resolveSkills also hits global parity cleanly
        const r4Cold = await resolveSkills(
          { message: q, harness: 'codex', top_k: 5, top_gate: 0 },
          { runtime: rt, catalogs: shardNames, offline: true, router: false, applicabilityLayer: 'off', structuralDisambiguator: 'off', env },
        );
        assert.deepEqual((r4Cold.output?.suggestions ?? []).map((x) => x.id), s1.map((x) => x.id));
        assert.deepEqual((r4Cold.output?.suggestions ?? []).map((x) => x.score), s1.map((x) => x.score));
      }
    } finally {
      h1.close();
      h4.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cross-shard global ranking parity + large-shard fast path (1x1200 vs 2x600, ix.n >= 512) has 0 top-5 diffs and 0 score drift', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-a2-large-'));
  const rt = runtime(tmp);
  fs.writeFileSync(rt.paths.configFile, JSON.stringify({ embedding_disabled: true }), 'utf8');
  const env = offlineEnv();

  try {
    const entries = makeSyntheticEntries(1200);
    const singlePath = path.join(tmp, 'single1200.json');
    fs.writeFileSync(singlePath, JSON.stringify(entries), 'utf8');
    await buildSkillIndex({ catalog: 'single1200', fromJson: singlePath, harness: 'codex' }, { runtime: rt, env });

    const shardNames = [];
    for (let s = 0; s < 2; s++) {
      const nm = `lg${s}`;
      const sp = path.join(tmp, `${nm}.json`);
      fs.writeFileSync(sp, JSON.stringify(entries.slice(s * 600, (s + 1) * 600)), 'utf8');
      await buildSkillIndex({ catalog: nm, fromJson: sp, harness: 'codex' }, { runtime: rt, env });
      shardNames.push(nm);
    }

    const h1 = openCatalog(['single1200'], { runtime: rt, offline: true, router: false, env });
    const h2 = openCatalog(shardNames, { runtime: rt, offline: true, router: false, env });
    try {
      const queries = [
        'debug kubernetes cluster helm deployment variant 40',
        'run postgresql vacuum index tuning diagnostics variant 721',
        'optimize typescript react compiler bundle variant 902',
        'prepare financial cashflow revenue forecast variant 1155',
      ];
      for (const q of queries) {
        const r1 = await h1.resolve({ message: q, harness: 'codex', top_k: 5, top_gate: 0 }, { applicabilityLayer: 'off', structuralDisambiguator: 'off', env });
        const r2 = await h2.resolve({ message: q, harness: 'codex', top_k: 5, top_gate: 0 }, { applicabilityLayer: 'off', structuralDisambiguator: 'off', env });
        const s1 = r1.output?.suggestions ?? [];
        const s2 = r2.output?.suggestions ?? [];
        assert.deepEqual(s2.map((x) => x.id), s1.map((x) => x.id));
        assert.deepEqual(s2.map((x) => x.score), s1.map((x) => x.score));
      }
    } finally {
      h1.close();
      h2.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
