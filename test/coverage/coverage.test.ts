import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, cpSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCoverage, loadMap, manifestNames, type CoverageMap } from '../../coverage/check.ts';
import { checkIdentity, checkShared, compareSkill, identityVerdict, isValidIgnoreDir, partitionMoveNames } from '../../coverage/identity.ts';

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
  test.skipIf(!root)('leaves no skill gskills carries unchecked against the GBrain release in GBRAIN_ROOT', () => {
    const r = checkCoverage(manifestNames(join(root!, 'skills', 'manifest.json')), map);
    expect(r.unchecked).toEqual([]);
    expect(r.invalid).toEqual([]);
  });
});

describe('checkCoverage', () => {
  const map: CoverageMap = { schema_version: 1, skills: { alpha: { disposition: 'keep', reason: 'r' }, beta: { disposition: 'move', reason: 'r' } } };
  test('fails on a name the map lacks', () => {
    const r = checkCoverage(['alpha', 'beta', 'gamma'], map);
    expect(r.ok).toBe(false);
    expect(r.unmapped).toEqual(['gamma']);
  });
  test('the command warns about a skill only GBrain ships, and fails on one gskills carries or a malformed entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coverage-'));
    mkdirSync(join(dir, 'skills'));
    const run = (names: string[], skills: Record<string, unknown>) => {
      writeFileSync(join(dir, 'skills', 'manifest.json'), JSON.stringify({ skills: names.map(name => ({ name })) }));
      writeFileSync(join(dir, 'map.json'), JSON.stringify({ schema_version: 1, skills }));
      const r = spawnSync('bun', [join(import.meta.dir, '..', '..', 'coverage', 'check.ts'), '--gbrain-root', dir, '--map', join(dir, 'map.json')], { encoding: 'utf8' });
      return { status: r.status, out: r.stdout };
    };
    const keep = { disposition: 'keep', reason: 'r' };
    expect(run(['alpha', 'only-gbrain-has-this'], { alpha: keep })).toEqual({ status: 0, out: expect.stringMatching(/::warning title=GBrain skill not mapped::only-gbrain-has-this[^]*reported, does not block/) });
    expect(run(['alpha', 'fact-check'], { alpha: keep })).toEqual({ status: 1, out: expect.stringContaining('UNCHECKED fact-check') });
    expect(run(['alpha'], { alpha: { disposition: 'maybe', reason: 'r' } })).toEqual({ status: 1, out: expect.stringContaining('INVALID alpha') });
    expect(run(['alpha'], { alpha: keep }).out).toContain('coverage: ok');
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

describe('asymmetric --ignore-dir support', () => {
  const upstreamFixture = join(FIX, 'gbrain-tag', 'skills');
  const makePair = () => {
    const ours = mkdtempSync(join(tmpdir(), 'identity-ours-'));
    const upstream = mkdtempSync(join(tmpdir(), 'identity-upstream-'));
    cpSync(upstreamFixture, ours, { recursive: true });
    cpSync(upstreamFixture, upstream, { recursive: true });
    return { ours, upstream };
  };

  test('local skills/<locked>/evals/ passes with ignoreDirs=["evals"] and fails without it', () => {
    const { ours, upstream } = makePair();
    mkdirSync(join(ours, 'sample-mover', 'evals', 'tasks'), { recursive: true });
    writeFileSync(join(ours, 'sample-mover', 'evals', 'precheck.mjs'), '// local eval\n');
    writeFileSync(join(ours, 'sample-mover', 'evals', 'tasks', 't01.json'), '{}\n');

    const withoutIgnore = compareSkill('sample-mover', join(ours, 'sample-mover'), join(upstream, 'sample-mover'));
    expect(withoutIgnore.status).toBe('differs');
    expect(withoutIgnore.problems.some(p => p.includes('evals/precheck.mjs'))).toBe(true);

    const withIgnore = checkIdentity(ours, upstream, ['sample-mover', 'other-mover'], new Set(), new Set(['evals']));
    expect(identityVerdict(withIgnore).ok).toBe(true);
    expect(withIgnore.map(x => [x.skill, x.status])).toEqual([['other-mover', 'identical'], ['sample-mover', 'identical']]);
  });

  test('upstream adding evals/ FAILS CLOSED even when local also has identical evals/ (asymmetric)', () => {
    const { ours, upstream } = makePair();
    mkdirSync(join(upstream, 'sample-mover', 'evals'), { recursive: true });
    writeFileSync(join(upstream, 'sample-mover', 'evals', 'upstream.json'), '{"from":"upstream"}\n');

    const onlyUpstream = compareSkill('sample-mover', join(ours, 'sample-mover'), join(upstream, 'sample-mover'), new Set(), new Set(['evals']));
    expect(onlyUpstream.status).toBe('differs');
    expect(onlyUpstream.problems[0]).toMatch(/upstream GBrain ships evals\/upstream\.json/);

    mkdirSync(join(ours, 'sample-mover', 'evals'), { recursive: true });
    writeFileSync(join(ours, 'sample-mover', 'evals', 'upstream.json'), '{"from":"upstream"}\n');
    const bothSides = compareSkill('sample-mover', join(ours, 'sample-mover'), join(upstream, 'sample-mover'), new Set(), new Set(['evals']));
    expect(bothSides.status).toBe('differs');
    expect(bothSides.problems[0]).toMatch(/gskills-only/);
  });

  test('editing upstream-tracked files or adding non-ignored files inside a locked skill still FAILS', () => {
    const { ours, upstream } = makePair();
    mkdirSync(join(ours, 'sample-mover', 'evals'), { recursive: true });
    writeFileSync(join(ours, 'sample-mover', 'evals', 'precheck.mjs'), '// ok\n');
    writeFileSync(join(ours, 'sample-mover', 'SKILL.md'), 'edited upstream file\n');
    writeFileSync(join(ours, 'other-mover', 'RESEARCH.md'), '# extra file\n');

    const res = checkIdentity(ours, upstream, ['sample-mover', 'other-mover'], new Set(), new Set(['evals']));
    expect(res.find(x => x.skill === 'sample-mover')!.status).toBe('differs');
    expect(res.find(x => x.skill === 'sample-mover')!.problems[0]).toMatch(/SKILL\.md differs/);
    expect(res.find(x => x.skill === 'other-mover')!.status).toBe('differs');
    expect(res.find(x => x.skill === 'other-mover')!.problems[0]).toMatch(/extra RESEARCH\.md/);
  });

  test('CLI wires --ignore-dir evals asymmetrically and rejects path-traversal ignore-dir names', () => {
    expect(isValidIgnoreDir('evals')).toBe(true);
    expect(isValidIgnoreDir('../evals')).toBe(false);
    expect(isValidIgnoreDir('a/b')).toBe(false);
    expect(isValidIgnoreDir('')).toBe(false);

    const gbrainRepo = mkdtempSync(join(tmpdir(), 'identity-cli-gbrain-'));
    const oursRoot = mkdtempSync(join(tmpdir(), 'identity-cli-ours-'));
    const mapFile = join(oursRoot, 'map.json');
    cpSync(upstreamFixture, join(gbrainRepo, 'skills'), { recursive: true });
    cpSync(upstreamFixture, join(oursRoot, 'skills'), { recursive: true });
    mkdirSync(join(oursRoot, 'skills', 'sample-mover', 'evals'), { recursive: true });
    writeFileSync(join(oursRoot, 'skills', 'sample-mover', 'evals', 'precheck.mjs'), '// local\n');
    writeFileSync(mapFile, JSON.stringify({
      schema_version: 1,
      skills: {
        'sample-mover': { disposition: 'move', reason: 'test' },
        'other-mover': { disposition: 'move', reason: 'test' },
      },
    }));

    const git = (...a: string[]) => spawnSync('git', ['-C', gbrainRepo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'v0.1.0');
    git('tag', 'v0.1.0');

    const identityScript = join(import.meta.dir, '..', '..', 'coverage', 'identity.ts');
    const runCli = (extraArgs: string[]) => spawnSync(process.execPath, [identityScript, '--gbrain-root', gbrainRepo, '--tag', 'v0.1.0', '--skills', join(oursRoot, 'skills'), '--map', mapFile, ...extraArgs], { encoding: 'utf8' });

    const pass = runCli(['--ignore-dir', 'evals']);
    expect(pass.status, pass.stdout + pass.stderr).toBe(0);

    const badArg = runCli(['--ignore-dir', 'a/b']);
    expect(badArg.status).toBe(2);

    mkdirSync(join(gbrainRepo, 'skills', 'sample-mover', 'evals'), { recursive: true });
    writeFileSync(join(gbrainRepo, 'skills', 'sample-mover', 'evals', 'upstream.json'), '{}\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'upstream adds evals');
    git('tag', 'v0.2.0');
    const failUpstream = spawnSync(process.execPath, [identityScript, '--gbrain-root', gbrainRepo, '--tag', 'v0.2.0', '--skills', join(oursRoot, 'skills'), '--map', mapFile, '--ignore-dir', 'evals'], { encoding: 'utf8' });
    expect(failUpstream.status).toBe(1);
    expect(failUpstream.stdout).toMatch(/upstream GBrain ships evals\/upstream\.json/);
  });
});
