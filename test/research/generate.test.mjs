import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ResearchError } from '../../tools/research/errors.mjs';
import { generateResearch } from '../../tools/research/generate.mjs';
import { validateResearchDoc } from '../../tools/research/schema.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const GENERATE_CLI = path.join(REPO_ROOT, 'tools/research/generate.mjs');
const FIXED_DATE = '2026-12-07';
const tempDirs = [];

function makeRepo(skillSlug = 'qr-code', skillContent = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-gen-test-'));
  tempDirs.push(root);
  const skillDir = path.join(root, 'skills', skillSlug);
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    skillContent ??
      [
        '---',
        `name: ${skillSlug}`,
        'version: 1.0.0',
        'description: |',
        '  Generate scannable QR codes locally as PNG, SVG, or terminal block art.',
        '---',
        '',
        '# QR Code',
        '',
        'Reference: https://www.qrcode.com/en/about/standards.html',
        '',
      ].join('\n'),
  );
  const stateDir = path.join(root, '.state', skillSlug);
  return { root, stateDir, skillDir };
}

function makeMockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body || null });
    const handler = routes[String(url)] ?? routes['*'];
    if (!handler) {
      return new Response('not found', { status: 404 });
    }
    return handler(String(url), init);
  };
  return { fetchImpl, calls };
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('tools/research/generate.mjs', () => {
  test('generates full Exa RESEARCH.md with verified HTTP 200 sources and omits publishedDate filters', async () => {
    const { root, stateDir } = makeRepo('browser-use');
    const { fetchImpl, calls } = makeMockFetch({
      'https://api.exa.ai/search': (_url, init) => {
        const body = JSON.parse(init.body);
        expect('startPublishedDate' in body).toBe(false);
        expect('endPublishedDate' in body).toBe(false);
        return new Response(
          JSON.stringify({
            requestId: 'req_01',
            results: [
              {
                url: 'https://docs.browser-use.example.org/cloud-api',
                title: 'Browser Use Cloud API Docs',
                highlights: ['Prefer plain HTTP fetch before invoking a cloud browser session.'],
              },
              {
                url: 'https://datatracker.ietf.org/doc/html/rfc9110',
                title: 'RFC 9110 HTTP Semantics',
                highlights: ['Safe idempotent methods support retries without duplicating side effects.'],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
      'https://docs.browser-use.example.org/cloud-api': (_url, init) =>
        init.method === 'HEAD'
          ? new Response(null, { status: 405 })
          : new Response('ok', { status: 200 }),
      'https://datatracker.ietf.org/doc/html/rfc9110': () => new Response(null, { status: 200 }),
    });

    const res = await generateResearch(
      {
        skill: 'browser-use',
        tier: 'full',
        root,
        stateDir,
        now: FIXED_DATE,
        retryDelayMs: 0,
      },
      {
        env: { EXA_API_KEY: 'test-exa-key-not-real' },
        fetchImpl,
      },
    );

    expect(res.ok).toBe(true);
    expect(res.tier).toBe('full');
    expect(res.source_origin).toBe('exa');
    expect(res.url_verification).toBe('verified_http_200');
    expect(res.sources_count).toBe(2);
    expect(res.edge_cases_count).toBeGreaterThanOrEqual(3);

    const written = fs.readFileSync(path.join(root, 'skills/browser-use/RESEARCH.md'), 'utf8');
    const check = validateResearchDoc(written, { expectedSkill: 'browser-use' });
    expect(check.ok).toBe(true);
    expect(check.frontmatter.tier).toBe('full');
    expect(check.frontmatter.sources.map((s) => s.license_class)).toEqual(['official_docs', 'public_spec']);
    expect(calls.some((c) => c.url === 'https://api.exa.ai/search')).toBe(true);
    // Verifies HEAD 405 fallback to GET succeeded.
    expect(calls.some((c) => c.url.includes('cloud-api') && c.method === 'GET')).toBe(true);
  });

  test('supports zero-LLM baseline pointer mode (--links-only) with zero Exa calls', async () => {
    const { root, stateDir } = makeRepo('qr-code');
    const { fetchImpl, calls } = makeMockFetch({
      'https://www.qrcode.com/en/about/standards.html': () => new Response(null, { status: 200 }),
    });

    const res = await generateResearch(
      {
        skill: 'qr-code',
        linksOnly: true,
        root,
        stateDir,
        now: FIXED_DATE,
        retryDelayMs: 0,
      },
      { env: {}, fetchImpl },
    );

    expect(res.ok).toBe(true);
    expect(res.tier).toBe('pointer');
    expect(res.source_origin).toBe('skill_links');
    expect(calls.every((c) => !c.url.includes('api.exa.ai'))).toBe(true);

    const doc = fs.readFileSync(path.join(root, 'skills/qr-code/RESEARCH.md'), 'utf8');
    const check = validateResearchDoc(doc, { expectedSkill: 'qr-code' });
    expect(check.ok).toBe(true);
    expect(check.stats.lines).toBeLessThanOrEqual(30);
  });

  test('--dry-run reports planned sizes and writes nothing on disk', async () => {
    const { root, stateDir } = makeRepo('qr-code');
    const { fetchImpl } = makeMockFetch({
      'https://www.qrcode.com/en/about/standards.html': () => new Response(null, { status: 200 }),
    });

    const res = await generateResearch(
      {
        skill: 'qr-code',
        tier: 'pointer',
        linksOnly: true,
        dryRun: true,
        root,
        stateDir,
        now: FIXED_DATE,
        retryDelayMs: 0,
      },
      { env: {}, fetchImpl },
    );

    expect(res.ok).toBe(true);
    expect(res.dry_run).toBe(true);
    expect(res.planned.length).toBe(1);
    expect(res.planned[0].lines).toBeLessThanOrEqual(30);
    expect(res.planned[0].bytes).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(root, 'skills/qr-code/RESEARCH.md'))).toBe(false);
  });

  test('refuses to overwrite existing RESEARCH.md without --force, succeeds with --force', async () => {
    const { root, stateDir } = makeRepo('qr-code');
    const { fetchImpl } = makeMockFetch({
      'https://www.qrcode.com/en/about/standards.html': () => new Response(null, { status: 200 }),
    });

    await generateResearch(
      { skill: 'qr-code', linksOnly: true, root, stateDir, now: FIXED_DATE, retryDelayMs: 0 },
      { env: {}, fetchImpl },
    );

    let err = null;
    try {
      await generateResearch(
        { skill: 'qr-code', linksOnly: true, root, stateDir, now: FIXED_DATE, retryDelayMs: 0 },
        { env: {}, fetchImpl },
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ResearchError);
    expect(err.code).toBe('GSKILLS_RESEARCH_EXISTS');

    const overwritten = await generateResearch(
      { skill: 'qr-code', linksOnly: true, force: true, root, stateDir, now: FIXED_DATE, retryDelayMs: 0 },
      { env: {}, fetchImpl },
    );
    expect(overwritten.ok).toBe(true);
  });

  test('automatically reconciles mid-rename interruption on next run without --force and reconciles stubs idempotently', async () => {
    const { root, stateDir } = makeRepo('qr-code');
    const sourcesFile = path.join(root, 'sources.json');
    fs.writeFileSync(
      sourcesFile,
      JSON.stringify({
        sources: [
          {
            url: 'https://www.qrcode.com/en/about/standards.html',
            title: 'QR Code Standards Overview',
            license_class: 'official_docs',
          },
        ],
        edgeCases: [
          { title: 'Credential URI block', summary: 'Refuse userinfo in URI payloads.' },
          { title: 'Quiet zone minimum', summary: 'Enforce >=2 modules border for text art.' },
        ],
      }),
    );

    const { fetchImpl } = makeMockFetch({
      'https://www.qrcode.com/en/about/standards.html': () => new Response(null, { status: 200 }),
    });

    // Simulate interruption right after RESEARCH.md rename, before stub task renames.
    let interrupted = false;
    try {
      await generateResearch(
        {
          skill: 'qr-code',
          tier: 'full',
          sourcesFile,
          withStubs: true,
          root,
          stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        {
          env: {},
          fetchImpl,
          hooks: {
            afterRename(_entry, idx) {
              if (idx === 0) {
                const e = new Error('simulated mid-rename interruption');
                e.simulatedCrash = true;
                throw e;
              }
            },
          },
        },
      );
    } catch (e) {
      interrupted = Boolean(e?.simulatedCrash);
    }
    expect(interrupted).toBe(true);
    expect(fs.existsSync(path.join(root, 'skills/qr-code/RESEARCH.md'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'skills/qr-code/evals/tasks/t01-ec-1.json'))).toBe(false);

    // Re-running WITHOUT --force automatically rolls back the partial RESEARCH.md and commits all files.
    const recoveredRun = await generateResearch(
      {
        skill: 'qr-code',
        tier: 'full',
        sourcesFile,
        withStubs: true,
        root,
        stateDir,
        now: FIXED_DATE,
        retryDelayMs: 0,
      },
      { env: {}, fetchImpl },
    );
    expect(recoveredRun.ok).toBe(true);
    expect(recoveredRun.recovered_prior_journal).toBe(true);
    expect(fs.existsSync(path.join(root, 'skills/qr-code/RESEARCH.md'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'skills/qr-code/evals/tasks/t01-ec-1.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'skills/qr-code/evals/tasks/t02-ec-2.json'))).toBe(true);

    // Hand-edit t01 and check idempotent reconciliation preserves t01 while keeping t02 unchanged.
    const t01Path = path.join(root, 'skills/qr-code/evals/tasks/t01-ec-1.json');
    const handEdited = JSON.stringify({ schema_version: 2, id: 't01-ec-1', edges: ['EC-1'], custom: true }, null, 2) + '\n';
    fs.writeFileSync(t01Path, handEdited);

    const rerun = await generateResearch(
      {
        skill: 'qr-code',
        tier: 'full',
        sourcesFile,
        withStubs: true,
        force: true,
        root,
        stateDir,
        now: FIXED_DATE,
        retryDelayMs: 0,
      },
      { env: {}, fetchImpl },
    );
    expect(rerun.stubs).toEqual([
      { rel_path: 'skills/qr-code/evals/tasks/t01-ec-1.json', edge: 'EC-1', action: 'preserved' },
      { rel_path: 'skills/qr-code/evals/tasks/t02-ec-2.json', edge: 'EC-2', action: 'unchanged' },
    ]);
    expect(fs.readFileSync(t01Path, 'utf8')).toBe(handEdited);
  });

  test('refuses secrets and sealed markers before Exa dispatch (0 outbound calls)', async () => {
    const { root, stateDir } = makeRepo('qr-code');
    const { fetchImpl, calls } = makeMockFetch({});
    const syntheticToken = ['sk', 'ant', 'a1b2c3d4e5f6g7h8i9j0k1l2'].join('-');

    let err = null;
    try {
      await generateResearch(
        {
          skill: 'qr-code',
          tier: 'full',
          query: `Check docs with ${syntheticToken}`,
          root,
          stateDir,
          now: FIXED_DATE,
        },
        { env: { EXA_API_KEY: 'unused-key' }, fetchImpl },
      );
    } catch (e) {
      err = e;
    }

    expect(err).toBeInstanceOf(ResearchError);
    expect(err.code).toBe('GSKILLS_RESEARCH_SECRET_REFUSED');
    expect(calls.length).toBe(0);
  });

  test('rejects non-permissive license class and non-200 HTTP URLs', async () => {
    const { root, stateDir } = makeRepo('qr-code');
    const { fetchImpl } = makeMockFetch({
      'https://docs.example.com/dead': () => new Response('missing', { status: 404 }),
      'https://docs.example.com/ok': () => new Response(null, { status: 200 }),
    });

    let licErr = null;
    try {
      await generateResearch(
        {
          skill: 'qr-code',
          linksOnly: true,
          urls: ['https://docs.example.com/ok'],
          licenseClass: 'restricted',
          root,
          stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        { env: {}, fetchImpl },
      );
    } catch (e) {
      licErr = e;
    }
    expect(licErr).toBeInstanceOf(ResearchError);
    expect(licErr.code).toBe('GSKILLS_RESEARCH_LICENSE_REJECTED');

    let urlErr = null;
    try {
      await generateResearch(
        {
          skill: 'qr-code',
          linksOnly: true,
          urls: ['https://docs.example.com/dead'],
          licenseClass: 'official_docs',
          root,
          stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        { env: {}, fetchImpl },
      );
    } catch (e) {
      urlErr = e;
    }
    expect(urlErr).toBeInstanceOf(ResearchError);
    expect(urlErr.code).toBe('GSKILLS_RESEARCH_URL_UNVERIFIED');

    // Redirecting from a public URL to a loopback/private address must be refused.
    const { fetchImpl: redirectFetch, calls: redirectCalls } = makeMockFetch({
      'https://docs.example.com/bounce': () =>
        new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } }),
    });
    let redirErr = null;
    try {
      await generateResearch(
        {
          skill: 'qr-code',
          linksOnly: true,
          urls: ['https://docs.example.com/bounce'],
          licenseClass: 'official_docs',
          root,
          stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        { env: {}, fetchImpl: redirectFetch },
      );
    } catch (e) {
      redirErr = e;
    }
    expect(redirErr).toBeInstanceOf(ResearchError);
    expect(redirErr.code).toBe('GSKILLS_RESEARCH_URL_UNVERIFIED');
    expect(redirectCalls.length).toBe(1);

    // Symlink target at RESEARCH.md must be refused.
    const symlinkTarget = path.join(root, 'outside.md');
    fs.writeFileSync(symlinkTarget, 'do not overwrite');
    fs.symlinkSync(symlinkTarget, path.join(root, 'skills/qr-code/RESEARCH.md'));
    let symErr = null;
    try {
      await generateResearch(
        {
          skill: 'qr-code',
          linksOnly: true,
          force: true,
          urls: ['https://docs.example.com/ok'],
          root,
          stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        { env: {}, fetchImpl },
      );
    } catch (e) {
      symErr = e;
    }
    expect(symErr).toBeInstanceOf(ResearchError);
    expect(symErr.code).toBe('GSKILLS_RESEARCH_SCHEMA_INVALID');
    expect(fs.readFileSync(symlinkTarget, 'utf8')).toBe('do not overwrite');
  });

  test('rejects oversized full doc with GSKILLS_RESEARCH_CAP_EXCEEDED before staging', async () => {
    const { root, stateDir } = makeRepo('qr-code');
    const sourcesFile = path.join(root, 'oversized.json');
    fs.writeFileSync(
      sourcesFile,
      JSON.stringify({
        sources: [
          {
            url: 'https://docs.example.com/ok',
            title: 'Docs',
            license_class: 'official_docs',
          },
        ],
        guardrails: Array.from({ length: 245 }, (_, i) => `Guardrail item ${i + 1}`),
      }),
    );
    const { fetchImpl } = makeMockFetch({
      'https://docs.example.com/ok': () => new Response(null, { status: 200 }),
    });

    let err = null;
    try {
      await generateResearch(
        {
          skill: 'qr-code',
          tier: 'full',
          sourcesFile,
          root,
          stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        { env: {}, fetchImpl },
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ResearchError);
    expect(err.code).toBe('GSKILLS_RESEARCH_CAP_EXCEEDED');
    expect(fs.existsSync(path.join(root, 'skills/qr-code/RESEARCH.md'))).toBe(false);
  });

  test('CLI supports --links-only --offline, --dry-run, JSON output, and actionable error envelopes', () => {
    const { root, stateDir } = makeRepo('qr-code');
    const dry = spawnSync(
      process.execPath,
      [
        GENERATE_CLI,
        '--skill', 'qr-code',
        '--tier', 'pointer',
        '--links-only',
        '--offline',
        '--dry-run',
        '--root', root,
        '--state-dir', stateDir,
        '--now', FIXED_DATE,
        '--json',
      ],
      { encoding: 'utf8' },
    );
    expect(dry.status).toBe(0);
    const parsedDry = JSON.parse(dry.stdout);
    expect(parsedDry.ok).toBe(true);
    expect(parsedDry.dry_run).toBe(true);
    expect(parsedDry.url_verification).toBe('skipped_offline');

    const writeRes = spawnSync(
      process.execPath,
      [
        GENERATE_CLI,
        '--skill', 'qr-code',
        '--tier', 'pointer',
        '--links-only',
        '--offline',
        '--root', root,
        '--state-dir', stateDir,
        '--now', FIXED_DATE,
        '--json',
      ],
      { encoding: 'utf8' },
    );
    expect(writeRes.status).toBe(0);

    // Second run without --force must fail with GSKILLS_RESEARCH_EXISTS and fix line on stderr.
    const dupRes = spawnSync(
      process.execPath,
      [
        GENERATE_CLI,
        '--skill', 'qr-code',
        '--tier', 'pointer',
        '--links-only',
        '--offline',
        '--root', root,
        '--state-dir', stateDir,
        '--now', FIXED_DATE,
      ],
      { encoding: 'utf8' },
    );
    expect(dupRes.status).toBe(1);
    expect(dupRes.stderr).toContain('GSKILLS_RESEARCH_EXISTS');
    expect(dupRes.stderr).toContain('fix:');
  });
});
