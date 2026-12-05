import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, cpSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCoverage, loadMap, manifestNames, type CoverageMap } from '../../coverage/check.ts';
import { checkIdentity, checkShared, compareSkill, identityVerdict, partitionMoveNames } from '../../coverage/identity.ts';

const FIX = join(import.meta.dir, 'fixtures');
const MAP = join(import.meta.dir, '..', '..', 'coverage', 'gbrain-skills.json');

const MOVING = ['academic-verify', 'archive-crawler', 'article-enrichment', 'ask-user', 'blog-ingest', 'book-mirror', 'brain-pdf', 'briefing', 'bulk-ingestion', 'citation-graph-ingest', 'cold-start', 'company-brainify', 'conversation-archive', 'cron-scheduler', 'cross-modal-review', 'daily-task-manager', 'daily-task-prep', 'fact-check', 'meeting-ingestion', 'perplexity-research', 'reports', 'research-compendium', 'strategic-reading', 'two-tier-extraction', 'voice-note-ingest', 'webhook-transforms'];
const RUNTIME = ['brain-ops', 'capture', 'data-loss-gate', 'query', 'resolve-before-asking', 'db-repair'];
const PERSONA = ['concept-synthesis', 'context-audit', 'correction-pipeline', 'enrich', 'idea-ingest', 'idea-lineage', 'ingest', 'signal-detector'];
const HELD = ['data-research', 'draft-in-voice', 'media-ingest'];

describe('the committed map', () => {
  const map = loadMap(MAP);
  test('has the 26 skills that move and the 50 that stay', () => {
    const move = Object.entries(map.skills).filter(([, v]) => v.disposition === 'move').map(([k]) => k).sort();
    expect(move).toEqual([...MOVING].sort());
    const keep = Object.entries(map.skills).filter(([, v]) => v.disposition === 'keep').map(([k]) => k);
    expect(keep.length).toBe(50);
    for (const n of [...RUNTIME, ...PERSONA, ...HELD]) expect(keep).toContain(n);
  });
  test('covers every name in the GBrain manifest snapshot', () => {
    const r = checkCoverage(manifestNames(join(FIX, 'manifest-v0.60.766.0.json')), map);
    expect(r.manifestNames).toBe(76);
    expect(r.unmapped).toEqual([]);
    expect(r.notInManifest).toEqual([]);
    expect(r.ok).toBe(true);
  });
  const root = process.env.GBRAIN_ROOT;
  test.skipIf(!root)('covers the GBrain release in GBRAIN_ROOT', () => {
    const r = checkCoverage(manifestNames(join(root!, 'skills', 'manifest.json')), map);
    expect(r.unmapped).toEqual([]);
    expect(r.ok).toBe(true);
  });
});

describe('checkCoverage', () => {
  const map: CoverageMap = { schema_version: 1, skills: { alpha: { disposition: 'keep', reason: 'r' }, beta: { disposition: 'move', reason: 'r' } } };
  test('fails on a name the map lacks', () => {
    const r = checkCoverage(['alpha', 'beta', 'gamma'], map);
    expect(r.ok).toBe(false);
    expect(r.unmapped).toEqual(['gamma']);
  });
  test('fails on an entry with no disposition, no reason, or invalid maintained_in', () => {
    const bad = { schema_version: 1, skills: { alpha: { disposition: 'maybe', reason: 'r' }, beta: { disposition: 'keep', reason: ' ' }, gamma: { disposition: 'keep', reason: 'r', maintained_in: 'gskills' }, delta: { disposition: 'move', reason: 'r', maintained_in: 'other' } } } as unknown as CoverageMap;
    expect(checkCoverage(['alpha', 'beta', 'gamma', 'delta'], bad).invalid).toEqual(['alpha', 'beta', 'delta', 'gamma']);
  });
  test('partitionMoveNames separates gskills-maintained skills from GBrain byte-checked copies', () => {
    const map: CoverageMap = {
      schema_version: 1,
      skills: {
        kept: { disposition: 'keep', reason: 'r' },
        copied: { disposition: 'move', reason: 'r' },
        evolved: { disposition: 'move', maintained_in: 'gskills', reason: 'r' },
      },
    };
    expect(partitionMoveNames(map)).toEqual({ checked: ['copied'], maintainedInGskills: ['evolved'] });
  });
  test('notes mapped names a release no longer ships without failing', () => {
    const r = checkCoverage(['alpha'], map);
    expect(r.ok).toBe(true);
    expect(r.notInManifest).toEqual(['beta']);
  });
});

describe('byte identity', () => {
  const upstream = join(FIX, 'gbrain-tag', 'skills');
  const copy = () => {
    const d = mkdtempSync(join(tmpdir(), 'identity-'));
    cpSync(upstream, d, { recursive: true });
    return d;
  };
  test('an exact copy passes', () => {
    const d = copy();
    const r = checkIdentity(d, upstream, ['sample-mover', 'other-mover']);
    expect(r.map(x => [x.skill, x.status])).toEqual([['other-mover', 'identical'], ['sample-mover', 'identical']]);
  });
  test('one changed byte fails and names the file and offset', () => {
    const d = copy();
    const f = join(d, 'sample-mover', 'SKILL.md');
    const b = readFileSync(f);
    b[40] = b[40]! ^ 1;
    writeFileSync(f, b);
    const r = compareSkill('sample-mover', join(d, 'sample-mover'), join(upstream, 'sample-mover'));
    expect(r.status).toBe('differs');
    expect(r.problems).toEqual([expect.stringContaining('SKILL.md differs at byte 40')]);
  });
  test('a missing file, an extra file and a skill GBrain lacks all fail', () => {
    const d = copy();
    writeFileSync(join(d, 'sample-mover', 'notes.txt'), 'extra');
    const rm = join(d, 'other-mover', 'routing-eval.jsonl');
    writeFileSync(rm, readFileSync(rm));
    require('node:fs').rmSync(rm);
    mkdirSync(join(d, 'ghost'));
    writeFileSync(join(d, 'ghost', 'SKILL.md'), 'x');
    const r = checkIdentity(d, upstream, ['sample-mover', 'other-mover', 'ghost']);
    expect(r.find(x => x.skill === 'sample-mover')!.problems).toEqual(['extra notes.txt (not in GBrain\'s copy)']);
    expect(r.find(x => x.skill === 'other-mover')!.problems).toEqual(['missing routing-eval.jsonl']);
    expect(r.find(x => x.skill === 'ghost')!.status).toBe('missing-upstream');
  });
  test('only skills the map moves are checked', () => {
    const d = copy();
    writeFileSync(join(d, 'sample-mover', 'SKILL.md'), 'changed');
    expect(checkIdentity(d, upstream, ['other-mover']).map(x => x.status)).toEqual(['identical']);
  });
  test('an empty skills folder checks nothing and passes', () => {
    expect(checkIdentity(join(tmpdir(), 'no-such-skills-dir'), upstream, ['sample-mover'])).toEqual([]);
  });
  test('the verdict fails when no skill was checked', () => {
    const v = identityVerdict(checkIdentity(join(tmpdir(), 'no-such-skills-dir'), upstream, ['sample-mover']));
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/no GBrain-origin skills/);
  });
  test('the verdict passes on identical copies and fails on any difference', () => {
    const d = copy();
    expect(identityVerdict(checkIdentity(d, upstream, ['sample-mover', 'other-mover'])).ok).toBe(true);
    writeFileSync(join(d, 'sample-mover', 'SKILL.md'), 'changed');
    const v = identityVerdict(checkIdentity(d, upstream, ['sample-mover', 'other-mover']));
    expect(v.ok).toBe(false);
    expect(v.failing.map(x => x.skill)).toEqual(['sample-mover']);
  });
});

describe('shared files beside the skills', () => {
  const tree = () => {
    const ours = mkdtempSync(join(tmpdir(), 'shared-ours-'));
    const theirs = mkdtempSync(join(tmpdir(), 'shared-theirs-'));
    for (const d of [ours, theirs]) {
      mkdirSync(join(d, 'conventions'));
      mkdirSync(join(d, 'sample-mover'));
      writeFileSync(join(d, 'sample-mover', 'SKILL.md'), 'skill');
      writeFileSync(join(d, 'conventions', 'kept.md'), 'kept');
      writeFileSync(join(d, '_rules.md'), 'rules');
    }
    writeFileSync(join(theirs, 'conventions', 'not-carried.md'), 'gskills does not carry this one');
    return { ours, theirs };
  };
  test('every file gskills carries in conventions/ and at the top of skills/ is compared, and GBrain files gskills does not carry are not required', () => {
    const { ours, theirs } = tree();
    expect(checkShared(ours, theirs).map(x => [x.skill, x.status])).toEqual([['_rules.md', 'identical'], ['conventions/kept.md', 'identical']]);
  });
  test('a changed byte or a file GBrain lacks fails', () => {
    const { ours, theirs } = tree();
    writeFileSync(join(ours, 'conventions', 'kept.md'), 'kepT');
    writeFileSync(join(ours, 'conventions', 'invented.md'), 'x');
    const r = checkShared(ours, theirs);
    expect(r.find(x => x.skill === 'conventions/kept.md')!.problems).toEqual(['differs at byte 3 (ours 4 bytes, GBrain 4)']);
    expect(r.find(x => x.skill === 'conventions/invented.md')!.status).toBe('missing-upstream');
    expect(identityVerdict([...checkIdentity(ours, theirs, ['sample-mover']), ...r]).failing.map(x => x.skill)).toEqual(['conventions/invented.md', 'conventions/kept.md']);
  });
});
