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

test('Round-1 regression: early topLimit truncation never drops eligible lower-ranked skills when top hits are preloaded/hidden', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-a2-replenish-'));
  const rt = runtime(tmp);
  fs.writeFileSync(rt.paths.configFile, JSON.stringify({ embedding_disabled: true }), 'utf8');
  const env = { GSKILLS_DISABLE_EMBEDDINGS: '1', GSKILLS_OFFLINE: '1' };
  try {
    const skills = [];
    // 600 matching skills (> 512 fast-core threshold); first 120 score highest on "analytics telemetry"
    // and will be marked preloaded; skill #121..#125 must still be surfaced via lossless replenishment!
    for (let i = 0; i < 600; i++) {
      const highTier = i < 120;
      const targetTier = i >= 120 && i < 125;
      skills.push({
        id: `telemetry-skill-${String(i).padStart(3, '0')}`,
        name: highTier ? `Analytics Telemetry Core ${i}` : targetTier ? `Analytics Telemetry Worker ${i}` : `Misc Utility ${i}`,
        description: highTier
          ? `analytics telemetry analytics telemetry pipeline diagnostics handler ${i}`
          : targetTier
            ? `analytics telemetry pipeline handler ${i}`
            : `generic telemetry helper ${i}`,
      });
    }
    const p = path.join(tmp, 'c600.json');
    fs.writeFileSync(p, JSON.stringify(skills), 'utf8');
    await buildSkillIndex({ catalog: 'c600', fromJson: p, harness: 'codex' }, { runtime: rt, env });

    const preloadedTop120 = skills.slice(0, 120).map((s) => s.id);
    const h = openCatalog(['c600'], { runtime: rt, offline: true, router: false, env });
    try {
      const r = await h.resolve(
        { message: 'analytics telemetry pipeline diagnostics', harness: 'codex', top_k: 5, top_gate: 0 },
        { applicabilityLayer: 'off', structuralDisambiguator: 'off', preloaded: preloadedTop120, env },
      );
      const ids = r.output.suggestions.map((s) => s.id);
      assert.equal(ids.length, 5, `expected 5 replenished skills, got ${JSON.stringify(ids)}`);
      assert.ok(ids.includes('telemetry-skill-120'), `expected telemetry-skill-120 in ${JSON.stringify(ids)}`);
    } finally {
      h.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round-1 regression: asymmetric empty-body shards match monolithic 1xN positive-length BM25 averages identically', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-a2-emptybody-'));
  const rt = runtime(tmp);
  fs.writeFileSync(rt.paths.configFile, JSON.stringify({ embedding_disabled: true }), 'utf8');
  const env = { GSKILLS_DISABLE_EMBEDDINGS: '1', GSKILLS_OFFLINE: '1' };
  try {
    // Shard 0: 100 skills, only 1 has a long body (99 empty bodies).
    // Shard 1: 100 skills, all 100 have short bodies.
    const shard0 = [];
    const shard1 = [];
    for (let i = 0; i < 100; i++) {
      shard0.push({
        id: `asym-a-${String(i).padStart(3, '0')}`,
        name: `Asymmetric Alpha ${i}`,
        description: `alpha workflow orchestration tool ${i}`,
        body: i === 0 ? 'kubernetes deployment manifest '.repeat(35) : '',
      });
      shard1.push({
        id: `asym-b-${String(i).padStart(3, '0')}`,
        name: `Asymmetric Beta ${i}`,
        description: `beta workflow orchestration tool ${i}`,
        body: `kubernetes deployment manifest short body ${i}`,
      });
    }
    const all = [...shard0, ...shard1];
    const pAll = path.join(tmp, 'all.json');
    const p0 = path.join(tmp, 's0.json');
    const p1 = path.join(tmp, 's1.json');
    fs.writeFileSync(pAll, JSON.stringify(all), 'utf8');
    fs.writeFileSync(p0, JSON.stringify(shard0), 'utf8');
    fs.writeFileSync(p1, JSON.stringify(shard1), 'utf8');
    await buildSkillIndex({ catalog: 'asym-mono', fromJson: pAll, harness: 'codex' }, { runtime: rt, env });
    await buildSkillIndex({ catalog: 'asym-s0', fromJson: p0, harness: 'codex' }, { runtime: rt, env });
    await buildSkillIndex({ catalog: 'asym-s1', fromJson: p1, harness: 'codex' }, { runtime: rt, env });

    const hMono = openCatalog(['asym-mono'], { runtime: rt, offline: true, router: false, env });
    const hShard = openCatalog(['asym-s0', 'asym-s1'], { runtime: rt, offline: true, router: false, env });
    try {
      const q = 'kubernetes deployment manifest workflow orchestration';
      const r1 = await hMono.resolve({ message: q, harness: 'codex', top_k: 5, top_gate: 0 }, { applicabilityLayer: 'off', env });
      const r2 = await hShard.resolve({ message: q, harness: 'codex', top_k: 5, top_gate: 0 }, { applicabilityLayer: 'off', env });
      assert.deepEqual(r2.output.suggestions.map((s) => s.id), r1.output.suggestions.map((s) => s.id));
      assert.deepEqual(r2.output.suggestions.map((s) => s.score), r1.output.suggestions.map((s) => s.score));
    } finally {
      hMono.close();
      hShard.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Round-1 regression: >512 shard retains positive ngramSim <= NGRAM_FLOOR for lexical gate parity and honors deadlineMs during cold multi-shard scan', async () => {
  const { IndexReader } = await import('../dist/resolver/index-format.js');
  const { catalogFile } = await import('../dist/resolver/paths.js');
  const { rankIndex } = await import('../dist/resolver/rank.js');
  const { NGRAM_FLOOR } = await import('../dist/resolver/ngram.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-a2-ngram-deadline-'));
  const rt = runtime(tmp);
  fs.writeFileSync(rt.paths.configFile, JSON.stringify({ embedding_disabled: true }), 'utf8');
  const env = { GSKILLS_DISABLE_EMBEDDINGS: '1', GSKILLS_OFFLINE: '1' };
  try {
    const skills = [];
    for (let i = 0; i < 600; i++) {
      skills.push({
        id: `ng-skill-${String(i).padStart(3, '0')}`,
        name: i === 7 ? 'GraphQL Schema Validator' : `Background Worker ${i}`,
        description: i === 7
          ? 'Validate GraphQL schema syntax and inspect resolver federation mappings across local modules'
          : `Generic background job runner number ${i} with unrelated payload tokens alpha${i} beta${i}`,
      });
    }
    const p = path.join(tmp, 'ng600.json');
    fs.writeFileSync(p, JSON.stringify(skills), 'utf8');
    await buildSkillIndex({ catalog: 'ng600', fromJson: p, harness: 'codex' }, { runtime: rt, env });
    const ix = IndexReader.open(catalogFile(rt.paths.stateRoot, 'ng600', 'index.bin'));
    try {
      // Partial query shares a few n-grams (0 < sim <= NGRAM_FLOOR) with doc 7
      const res = rankIndex(ix, 'graphql notes about weather coffee music baking hiking travel photography gardening astronomy cooking', () => {});
      const d7 = ix.docOfId('ng-skill-007');
      const sim = res.ngramSimOf(d7);
      assert.ok(sim > 0 && sim <= NGRAM_FLOOR, `expected 0 < ngramSim <= ${NGRAM_FLOOR} on >512 shard, got ${sim}`);
    } finally {
      ix.close();
    }

    // Cold multi-shard deadline check: expired deadlineMs must abort cleanly rather than hanging
    const pA = path.join(tmp, 'dl-a.json');
    const pB = path.join(tmp, 'dl-b.json');
    fs.writeFileSync(pA, JSON.stringify(skills.slice(0, 300)), 'utf8');
    fs.writeFileSync(pB, JSON.stringify(skills.slice(300)), 'utf8');
    await buildSkillIndex({ catalog: 'dl-a', fromJson: pA, harness: 'codex' }, { runtime: rt, env });
    await buildSkillIndex({ catalog: 'dl-b', fromJson: pB, harness: 'codex' }, { runtime: rt, env });
    const h = openCatalog(['dl-a', 'dl-b'], { runtime: rt, offline: true, router: false, env });
    try {
      await assert.rejects(
        () => h.resolve(
          { message: 'validate graphql schema', harness: 'codex', top_k: 5 },
          { applicabilityLayer: 'off', deadlineMs: 0, env },
        ),
        (err) => /deadline/i.test(String(err?.code ?? '')) || /deadline|timed? out/i.test(String(err?.message ?? err)),
      );
    } finally {
      h.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
