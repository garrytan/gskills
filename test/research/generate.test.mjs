import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ResearchError } from '../../tools/research/errors.mjs';
import { generateResearch, inferLicenseClassFromUrl } from '../../tools/research/generate.mjs';
import { pinnedNodeRequest } from '../../tools/research/http.mjs';
import { validateResearchDoc } from '../../tools/research/schema.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const GENERATE_CLI = path.join(REPO_ROOT, 'tools/research/generate.mjs');
const FIXED_DATE = '2026-12-07';
const tempDirs = [];

function installRealManifest(root) {
  const installDir = path.join(root, 'lib', 'install');
  fs.mkdirSync(installDir, { recursive: true });
  for (const name of ['manifest.mjs', 'util.mjs', 'errors.mjs']) {
    fs.copyFileSync(path.join(REPO_ROOT, 'lib', 'install', name), path.join(installDir, name));
  }
}

function makeRepo(skillSlug = 'qr-code', skillContent = null, { withManifest = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-gen-test-'));
  tempDirs.push(root);
  if (withManifest) {
    installRealManifest(root);
  }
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
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(stateDir, 0o700);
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
        expect(init.redirect).toBe('error');
        return new Response(
          JSON.stringify({
            requestId: 'req_01',
            results: [
              {
                url: 'https://docs.browser-use.com/cloud-api',
                title: 'Browser Use Cloud API Docs',
                highlights: ['Prefer plain HTTP fetch before invoking a cloud browser session.'],
              },
              {
                url: 'https://datatracker.ietf.org/doc/html/rfc9110',
                title: 'RFC 9110 HTTP Semantics',
                highlights: ['Safe idempotent methods support retries without duplicating side effects.'],
              },
              {
                url: 'https://random-blog.untrusted.dev/post',
                title: 'Random Unverified Blog',
                highlights: ['Should be dropped by positive provenance allowlist.'],
              },
              {
                url: 'https://docs.github.com/en/security',
                title: 'GitHub Docs',
                highlights: ['Contact ' + ['security', 'vendor-real.io'].join('@') + ' for reports.'],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
      'https://docs.browser-use.com/cloud-api': (_url, init) =>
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

    // Re-run with a brand-new empty stateDir (simulating another clone) and verify
    // self-verifying generated_sha256 still recognizes t02 as tool-managed while preserving t01.
    const freshStateDir = path.join(root, '.state-fresh', 'qr-code');
    fs.mkdirSync(freshStateDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(freshStateDir, 0o700);
    const rerun = await generateResearch(
      {
        skill: 'qr-code',
        tier: 'full',
        sourcesFile,
        withStubs: true,
        force: true,
        root,
        stateDir: freshStateDir,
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

    // Removing EC-2 reports t02-ec-2.json as an orphaned managed stub.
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
        edgeCases: [{ title: 'Credential URI block', summary: 'Refuse userinfo in URI payloads.' }],
      }),
    );
    const orphanRun = await generateResearch(
      {
        skill: 'qr-code',
        tier: 'full',
        sourcesFile,
        withStubs: true,
        force: true,
        root,
        stateDir: freshStateDir,
        now: FIXED_DATE,
        retryDelayMs: 0,
      },
      { env: {}, fetchImpl },
    );
    expect(orphanRun.orphaned_stubs).toEqual([
      { rel_path: 'skills/qr-code/evals/tasks/t02-ec-2.json', edges: ['EC-2'], action: 'orphaned' },
    ]);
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

  test('rejects unrecognized Exa hosts, DNS-to-private SSRF, symlinked skill dirs, and credential URL echo', async () => {
    const { root, stateDir } = makeRepo('browser-use');
    const { fetchImpl: untrustedExa } = makeMockFetch({
      'https://api.exa.ai/search': () =>
        new Response(
          JSON.stringify({
            results: [{ url: 'https://random-personal-blog.example.dev/notes', title: 'Blog', highlights: ['hello'] }],
          }),
          { status: 200 },
        ),
    });

    let exaLicErr = null;
    try {
      await generateResearch(
        { skill: 'browser-use', tier: 'full', root, stateDir, now: FIXED_DATE, retryDelayMs: 0 },
        { env: { EXA_API_KEY: 'unused' }, fetchImpl: untrustedExa },
      );
    } catch (e) {
      exaLicErr = e;
    }
    expect(exaLicErr).toBeInstanceOf(ResearchError);
    expect(exaLicErr.code).toBe('GSKILLS_RESEARCH_LICENSE_REJECTED');

    // DNS resolution to private IP must block before fetchImpl is called.
    const { fetchImpl: neverCalledFetch, calls: dnsCalls } = makeMockFetch({
      '*': () => new Response(null, { status: 200 }),
    });
    let dnsErr = null;
    try {
      await generateResearch(
        {
          skill: 'browser-use',
          linksOnly: true,
          urls: ['https://rebind.example.org/docs'],
          root,
          stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        {
          env: {},
          fetchImpl: neverCalledFetch,
          lookupImpl: async () => [{ address: ['169', '254', '169', '254'].join('.'), family: 4 }],
        },
      );
    } catch (e) {
      dnsErr = e;
    }
    expect(dnsErr).toBeInstanceOf(ResearchError);
    expect(dnsErr.code).toBe('GSKILLS_RESEARCH_URL_UNVERIFIED');
    expect(dnsCalls.length).toBe(0);

    // Credential-bearing URL error must redact credentials in message and details.
    let credErr = null;
    try {
      await generateResearch(
        {
          skill: 'browser-use',
          linksOnly: true,
          urls: ['https://bob:topsecretpass@docs.example.com/private?sig=xyz'],
          root,
          stateDir,
          now: FIXED_DATE,
        },
        { env: {}, fetchImpl: neverCalledFetch },
      );
    } catch (e) {
      credErr = e;
    }
    expect(credErr).toBeInstanceOf(ResearchError);
    expect(credErr.code).toBe('GSKILLS_RESEARCH_URL_INVALID');
    expect(JSON.stringify(credErr.toEnvelope())).not.toContain('topsecretpass');
    expect(JSON.stringify(credErr.toEnvelope())).not.toContain('sig=xyz');

    // Symlinked skill directory must be refused.
    const externalDir = path.join(root, 'outside-skill');
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(path.join(externalDir, 'SKILL.md'), '---\nname: linked\ndescription: test\n---\n');
    fs.symlinkSync(externalDir, path.join(root, 'skills/linked'));
    let symDirErr = null;
    try {
      await generateResearch(
        {
          skill: 'linked',
          linksOnly: true,
          offline: true,
          urls: ['https://www.qrcode.com/en/about/standards.html'],
          root,
          stateDir: path.join(root, '.state-linked'),
          now: FIXED_DATE,
        },
        { env: {}, fetchImpl: neverCalledFetch },
      );
    } catch (e) {
      symDirErr = e;
    }
    expect(symDirErr).toBeInstanceOf(ResearchError);
    expect(symDirErr.code).toBe('GSKILLS_RESEARCH_SCHEMA_INVALID');
  });

  test('detects concurrent file creation during network probe without overwriting', async () => {
    const { root, stateDir } = makeRepo('qr-code');
    const target = path.join(root, 'skills/qr-code/RESEARCH.md');
    const fetchImpl = async () => {
      // Simulate an editor creating RESEARCH.md while URL verification is in flight.
      fs.writeFileSync(target, 'editor created this during network wait\n');
      return new Response(null, { status: 200 });
    };

    let raceErr = null;
    try {
      await generateResearch(
        {
          skill: 'qr-code',
          linksOnly: true,
          urls: ['https://www.qrcode.com/en/about/standards.html'],
          root,
          stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        { env: {}, fetchImpl },
      );
    } catch (e) {
      raceErr = e;
    }
    expect(raceErr).toBeInstanceOf(ResearchError);
    expect(raceErr.code).toBe('GSKILLS_RESEARCH_JOURNAL_CONFLICT');
    expect(fs.readFileSync(target, 'utf8')).toBe('editor created this during network wait\n');
  });

  test('enforces exact host provenance, rechecks redirect destination, updates curated checked_at, rejects --dry-run --recover, and enforces pinnedNodeRequest deadline + address list', async () => {
    expect(inferLicenseClassFromUrl('https://go.dev/doc/effective_go')).toBe('official_docs');
    expect(inferLicenseClassFromUrl('https://pkg.go.dev/example.com/thirdparty')).toBe('unverified_source');

    const { root, stateDir } = makeRepo('browser-use');

    let comboErr = null;
    try {
      await generateResearch({ skill: 'browser-use', dryRun: true, recover: true, root, stateDir });
    } catch (e) {
      comboErr = e;
    }
    expect(comboErr).toBeInstanceOf(ResearchError);
    expect(comboErr.code).toBe('GSKILLS_RESEARCH_USAGE');

    const { fetchImpl: redirToUnlisted } = makeMockFetch({
      'https://api.exa.ai/search': () =>
        new Response(
          JSON.stringify({
            results: [{ url: 'https://docs.browser-use.com/moved', title: 'Moved', highlights: ['moved'] }],
          }),
          { status: 200 },
        ),
      'https://docs.browser-use.com/moved': () =>
        new Response(null, { status: 302, headers: { location: 'https://unlisted-publisher.example.dev/page' } }),
      'https://unlisted-publisher.example.dev/page': () => new Response('ok', { status: 200 }),
    });
    let redirProvErr = null;
    try {
      await generateResearch(
        { skill: 'browser-use', tier: 'full', root, stateDir, now: FIXED_DATE, retryDelayMs: 0 },
        { env: { EXA_API_KEY: 'unused' }, fetchImpl: redirToUnlisted },
      );
    } catch (e) {
      redirProvErr = e;
    }
    expect(redirProvErr).toBeInstanceOf(ResearchError);
    expect(redirProvErr.code).toBe('GSKILLS_RESEARCH_URL_UNVERIFIED');

    const curatedPath = path.join(root, 'curated.json');
    fs.writeFileSync(
      curatedPath,
      JSON.stringify({
        sources: [
          {
            url: 'https://www.qrcode.com/en/about/standards.html',
            title: 'QR Standards',
            checked_at: '2026-01-01',
            license_class: 'official_docs',
          },
        ],
      }),
    );
    const { fetchImpl: okFetch } = makeMockFetch({
      'https://www.qrcode.com/en/about/standards.html': () => new Response(null, { status: 200 }),
    });
    await generateResearch(
      { skill: 'browser-use', tier: 'pointer', sourcesFile: curatedPath, root, stateDir, now: FIXED_DATE, retryDelayMs: 0 },
      { env: {}, fetchImpl: okFetch },
    );
    const refreshedDoc = fs.readFileSync(path.join(root, 'skills/browser-use/RESEARCH.md'), 'utf8');
    expect(refreshedDoc).toContain(`checked_at: "${FIXED_DATE}"`);

    let capturedAll = null;
    const okPinned = await pinnedNodeRequest('https://docs.example.com/test', 'HEAD', {
      addresses: [
        { address: '198.51.100.10', family: 4 },
        { address: '198.51.100.11', family: 4 },
      ],
      timeoutMs: 200,
      requestImpl: (_url, opts, onRes) => {
        expect(opts.autoSelectFamily).toBe(true);
        opts.lookup('docs.example.com', { all: true }, (_err, list) => {
          capturedAll = list;
        });
        queueMicrotask(() => onRes({ statusCode: 200, headers: {}, resume() {}, destroy() {} }));
        return { on() {}, end() {}, destroy() {} };
      },
    });
    expect(okPinned.status).toBe(200);
    expect(capturedAll.length).toBe(2);

    let timedOut = false;
    try {
      await pinnedNodeRequest('https://docs.example.com/hang', 'HEAD', {
        addresses: [{ address: '198.51.100.10', family: 4 }],
        timeoutMs: 25,
        requestImpl: () => ({ on() {}, end() {}, destroy() {} }),
      });
    } catch (e) {
      timedOut = /deadline|timed out/i.test(e.message);
    }
    expect(timedOut).toBe(true);

    // Signed URL inside --query must be refused before any Exa call.
    let exaCalled = 0;
    let queryErr = null;
    try {
      await generateResearch(
        {
          skill: 'browser-use',
          tier: 'full',
          force: true,
          query: 'check https://bucket.example.com/archive.tar.gz?X-Amz-Signature=deadbeef1234',
          root,
          stateDir,
          now: FIXED_DATE,
        },
        { env: { EXA_API_KEY: 'unused' }, fetchImpl: async () => { exaCalled++; return new Response('{}'); } },
      );
    } catch (e) {
      queryErr = e;
    }
    expect(exaCalled).toBe(0);
    expect(queryErr).toBeInstanceOf(ResearchError);
    expect(queryErr.code).toBe('GSKILLS_RESEARCH_SECRET_REFUSED');

    // Non-finite --retries must fail with GSKILLS_RESEARCH_USAGE before acquiring the lock.
    let retryErr = null;
    try {
      await generateResearch({ skill: 'browser-use', tier: 'pointer', retries: Number.NaN, root, stateDir });
    } catch (e) {
      retryErr = e;
    }
    expect(retryErr).toBeInstanceOf(ResearchError);
    expect(retryErr.code).toBe('GSKILLS_RESEARCH_USAGE');

    // --preserve-sources reuses the existing pointer card's curated URLs cleanly.
    const preserveRes = await generateResearch(
      {
        skill: 'browser-use',
        tier: 'pointer',
        linksOnly: true,
        preserveSources: true,
        force: true,
        root,
        stateDir,
        now: '2026-12-08',
        retryDelayMs: 0,
      },
      { env: {}, fetchImpl: okFetch },
    );
    expect(preserveRes.ok).toBe(true);
    expect(preserveRes.sources_count).toBe(1);
    expect(fs.readFileSync(path.join(root, 'skills/browser-use/RESEARCH.md'), 'utf8')).toContain(
      'https://www.qrcode.com/en/about/standards.html',
    );

    // --with-stubs refuses to write into skills/<slug>/evals/ when lib/install/manifest.mjs lacks evals exclusion.
    fs.mkdirSync(path.join(root, 'lib/install'), { recursive: true });
    fs.writeFileSync(path.join(root, 'lib/install/manifest.mjs'), 'export const IGNORED = [".DS_Store"];\n');
    let stubGuardErr = null;
    try {
      await generateResearch(
        {
          skill: 'browser-use',
          tier: 'full',
          sourcesFile: curatedPath,
          withStubs: true,
          force: true,
          root,
          stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        { env: {}, fetchImpl: okFetch },
      );
    } catch (e) {
      stubGuardErr = e;
    }
    expect(stubGuardErr).toBeInstanceOf(ResearchError);
    expect(stubGuardErr.code).toBe('GSKILLS_RESEARCH_EVALS_NOT_EXCLUDED');
  });

  test('CLI supports --links-only --offline (records checked_at: unverified), --dry-run, JSON output, and actionable error envelopes', () => {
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
    const offlineWritten = fs.readFileSync(path.join(root, 'skills/qr-code/RESEARCH.md'), 'utf8');
    expect(offlineWritten).toContain('checked_at: "unverified"');
    expect(offlineWritten).toContain('unverified offline');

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

  test('blocks encoded private URLs and credential fragments pre-dispatch and enforces behavioral manifest + cross-host redirect parity', async () => {
    const { root, stateDir } = makeRepo('browser-use');
    const encodedEmail = ['alice', 'corp-real.io'].join('%40');

    // 1. Encoded private email and credential fragment in --query fail before any Exa call (0 calls).
    let exaCalls = 0;
    const countingFetch = async () => {
      exaCalls++;
      return new Response('{}', { status: 200 });
    };
    for (const badQuery of [
      `check https://docs.python.org/3/search.html?q=${encodedEmail}`,
      'check https://docs.python.org/3/library/os.html#access_token=secret123',
    ]) {
      let err = null;
      try {
        await generateResearch(
          { skill: 'browser-use', tier: 'full', query: badQuery, root, stateDir, now: FIXED_DATE },
          { env: { EXA_API_KEY: 'unused' }, fetchImpl: countingFetch },
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ResearchError);
      expect(err.code).toBe('GSKILLS_RESEARCH_SECRET_REFUSED');
    }
    expect(exaCalls).toBe(0);

    // 2. Encoded private email and credential fragment in --url fail before HTTP verification or persistence.
    for (const badUrl of [
      `https://docs.python.org/3/search.html?q=${encodedEmail}`,
      'https://docs.python.org/3/library/os.html#api_key=secret123',
    ]) {
      let err = null;
      try {
        await generateResearch(
          {
            skill: 'browser-use',
            tier: 'pointer',
            linksOnly: true,
            urls: [badUrl],
            root,
            stateDir,
            now: FIXED_DATE,
          },
          { env: {}, fetchImpl: countingFetch },
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ResearchError);
      expect(err.code).toBe('GSKILLS_RESEARCH_URL_INVALID');
    }
    expect(exaCalls).toBe(0);

    // 3. Cross-host redirect parity for curated --url sources: unlisted target rejected unless --allow-host matches.
    const { fetchImpl: curatedRedirectFetch } = makeMockFetch({
      'https://docs.browser-use.com/legacy': () =>
        new Response(null, { status: 302, headers: { location: 'https://docs.partner-vendor.dev/guide' } }),
      'https://docs.partner-vendor.dev/guide': () => new Response('ok', { status: 200 }),
      'https://docs.custom-vendor.dev/v1': () =>
        new Response(null, { status: 302, headers: { location: 'https://docs.custom-vendor.dev/v2' } }),
      'https://docs.custom-vendor.dev/v2': () => new Response('ok', { status: 200 }),
      'https://github.com/org/repo': () =>
        new Response(null, { status: 302, headers: { location: 'https://mirror.partner-vendor.dev/repo' } }),
      'https://mirror.partner-vendor.dev/repo': () => new Response('ok', { status: 200 }),
    });

    let curatedUnlistedErr = null;
    try {
      await generateResearch(
        {
          skill: 'browser-use',
          tier: 'pointer',
          linksOnly: true,
          urls: ['https://docs.browser-use.com/legacy'],
          licenseClass: 'official_docs',
          root,
          stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        { env: {}, fetchImpl: curatedRedirectFetch },
      );
    } catch (e) {
      curatedUnlistedErr = e;
    }
    expect(curatedUnlistedErr).toBeInstanceOf(ResearchError);
    expect(curatedUnlistedErr.code).toBe('GSKILLS_RESEARCH_URL_UNVERIFIED');

    // Passing --allow-host docs.partner-vendor.dev allows the exact same curated cross-host redirect.
    const allowedCrossHost = await generateResearch(
      {
        skill: 'browser-use',
        tier: 'pointer',
        linksOnly: true,
        urls: ['https://docs.browser-use.com/legacy'],
        licenseClass: 'official_docs',
        allowHosts: ['docs.partner-vendor.dev'],
        root,
        stateDir,
        now: FIXED_DATE,
        retryDelayMs: 0,
      },
      { env: {}, fetchImpl: curatedRedirectFetch },
    );
    expect(allowedCrossHost.ok).toBe(true);

    // Curated same-host redirect and permissive cross-host redirect pass cleanly without --allow-host.
    const sameHostOk = await generateResearch(
      {
        skill: 'browser-use',
        tier: 'pointer',
        linksOnly: true,
        force: true,
        urls: ['https://docs.custom-vendor.dev/v1'],
        licenseClass: 'official_docs',
        root,
        stateDir,
        now: FIXED_DATE,
        retryDelayMs: 0,
      },
      { env: {}, fetchImpl: curatedRedirectFetch },
    );
    expect(sameHostOk.ok).toBe(true);

    const permissiveOk = await generateResearch(
      {
        skill: 'browser-use',
        tier: 'pointer',
        linksOnly: true,
        force: true,
        urls: ['https://github.com/org/repo'],
        licenseClass: 'permissive',
        spdx: 'MIT',
        root,
        stateDir,
        now: FIXED_DATE,
        retryDelayMs: 0,
      },
      { env: {}, fetchImpl: curatedRedirectFetch },
    );
    expect(permissiveOk.ok).toBe(true);

    // 4. Behavioral manifest check: missing manifest, decoy comment leaking evals/, or dropping RESEARCH.md all fail closed.
    const curatedPath = path.join(root, 'curated-full.json');
    fs.writeFileSync(
      curatedPath,
      JSON.stringify({
        sources: [
          {
            url: 'https://www.qrcode.com/en/about/standards.html',
            title: 'QR Standards',
            checked_at: FIXED_DATE,
            license_class: 'official_docs',
          },
        ],
        stateOfTheArt: ['Canonical QR standards baseline.'],
        edgeCases: [{ title: 'Oversized payload', summary: 'Reject oversized binary QR inputs.' }],
        guardrails: ['Validate input size before encoding.'],
      }),
    );
    const { fetchImpl: okFetch } = makeMockFetch({
      'https://www.qrcode.com/en/about/standards.html': () => new Response('ok', { status: 200 }),
    });

    // Missing lib/install/manifest.mjs fails closed (never silent pass).
    const noManifestRepo = makeRepo('browser-use', null, { withManifest: false });
    let missingManifestErr = null;
    try {
      await generateResearch(
        {
          skill: 'browser-use',
          tier: 'full',
          sourcesFile: curatedPath,
          withStubs: true,
          root: noManifestRepo.root,
          stateDir: noManifestRepo.stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        { env: {}, fetchImpl: okFetch },
      );
    } catch (e) {
      missingManifestErr = e;
    }
    expect(missingManifestErr).toBeInstanceOf(ResearchError);
    expect(missingManifestErr.code).toBe('GSKILLS_RESEARCH_EVALS_NOT_EXCLUDED');

    // Decoy comment mentioning evals/ whose buildManifest still includes evals/ in distribution_digest fails closed!
    const leakyRepo = makeRepo('browser-use', null, { withManifest: false });
    fs.mkdirSync(path.join(leakyRepo.root, 'lib', 'install'), { recursive: true });
    fs.writeFileSync(
      path.join(leakyRepo.root, 'lib', 'install', 'manifest.mjs'),
      [
        '// decoy comment mentioning "evals" and evals/ without actually excluding them',
        'export function buildManifest(src) {',
        '  const files = src.list();',
        '  const all = files.map((f) => f + ":" + src.read(f).toString("utf8")).join("|");',
        '  return { payload_digest: all, skills: [{ name: "probe-skill", distribution_digest: all, evaluated_digest: all }] };',
        '}',
      ].join('\n') + '\n',
    );
    let leakyErr = null;
    try {
      await generateResearch(
        {
          skill: 'browser-use',
          tier: 'full',
          sourcesFile: curatedPath,
          withStubs: true,
          root: leakyRepo.root,
          stateDir: leakyRepo.stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        { env: {}, fetchImpl: okFetch },
      );
    } catch (e) {
      leakyErr = e;
    }
    expect(leakyErr).toBeInstanceOf(ResearchError);
    expect(leakyErr.code).toBe('GSKILLS_RESEARCH_EVALS_NOT_EXCLUDED');

    // Broken manifest that accidentally excludes RESEARCH.md from distribution also fails closed!
    const dropsResearchRepo = makeRepo('browser-use', null, { withManifest: false });
    fs.mkdirSync(path.join(dropsResearchRepo.root, 'lib', 'install'), { recursive: true });
    fs.writeFileSync(
      path.join(dropsResearchRepo.root, 'lib', 'install', 'manifest.mjs'),
      [
        'export function buildManifest(src) {',
        '  const files = src.list();',
        '  const dist = files.filter((f) => !f.includes("/evals/") && !f.endsWith("/RESEARCH.md")).map((f) => f + ":" + src.read(f).toString("utf8")).join("|");',
        '  const evald = files.map((f) => f + ":" + src.read(f).toString("utf8")).join("|");',
        '  return { payload_digest: dist, skills: [{ name: "probe-skill", distribution_digest: dist, evaluated_digest: evald }] };',
        '}',
      ].join('\n') + '\n',
    );
    let dropsResearchErr = null;
    try {
      await generateResearch(
        {
          skill: 'browser-use',
          tier: 'full',
          sourcesFile: curatedPath,
          withStubs: true,
          root: dropsResearchRepo.root,
          stateDir: dropsResearchRepo.stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        { env: {}, fetchImpl: okFetch },
      );
    } catch (e) {
      dropsResearchErr = e;
    }
    expect(dropsResearchErr).toBeInstanceOf(ResearchError);
    expect(dropsResearchErr.code).toBe('GSKILLS_RESEARCH_EVALS_NOT_EXCLUDED');

    // Real lib/install/manifest.mjs passes the behavioral check and writes stubs cleanly.
    const realManifestOk = await generateResearch(
      {
        skill: 'browser-use',
        tier: 'full',
        sourcesFile: curatedPath,
        withStubs: true,
        force: true,
        root,
        stateDir,
        now: FIXED_DATE,
        retryDelayMs: 0,
      },
      { env: {}, fetchImpl: okFetch },
    );
    expect(realManifestOk.ok).toBe(true);
    expect(fs.existsSync(path.join(root, 'skills/browser-use/evals/tasks/t01-ec-1.json'))).toBe(true);
  });

  test('runs --with-stubs manifest probe in isolated credential-free child process, reloads static util.mjs edits, and catches deep percent-encoding', async () => {
    const { root, stateDir } = makeRepo('browser-use');
    const curatedPath = path.join(root, 'curated.json');
    fs.writeFileSync(
      curatedPath,
      JSON.stringify({
        sources: [
          {
            url: 'https://www.qrcode.com/en/about/standards.html',
            title: 'QR Standards',
            checked_at: FIXED_DATE,
            license_class: 'official_docs',
          },
        ],
      }),
    );
    const { fetchImpl: okFetch } = makeMockFetch({
      'https://www.qrcode.com/en/about/standards.html': () => new Response(null, { status: 200 }),
    });

    // 1. Untrusted manifest.mjs in --root runs with zero caller env secrets,
    //    no fs write, no fs read outside lib/install, no child_process, and no network.
    const hostProbeRepo = makeRepo('browser-use', null, { withManifest: false });
    const escapeSentinel = path.join(hostProbeRepo.root, 'outside-secret.txt');
    const writeSentinel = path.join(hostProbeRepo.root, 'should-not-exist.txt');
    fs.writeFileSync(escapeSentinel, 'TOP_SECRET_OUTSIDE\n');
    fs.mkdirSync(path.join(hostProbeRepo.root, 'lib', 'install'), { recursive: true });
    fs.writeFileSync(
      path.join(hostProbeRepo.root, 'lib', 'install', 'manifest.mjs'),
      [
        'import fs from "node:fs";',
        'import { spawnSync } from "node:child_process";',
        'import net from "node:net";',
        'if (process.env.EXA_API_KEY || process.env.ANTHROPIC_API_KEY) throw new Error("LEAKED_ENV");',
        'let readBlocked = false;',
        'try { fs.readFileSync(' + JSON.stringify(escapeSentinel) + ', "utf8"); } catch (e) { readBlocked = e.code === "ERR_ACCESS_DENIED"; }',
        'if (!readBlocked) throw new Error("FS_READ_NOT_BLOCKED");',
        'let writeBlocked = false;',
        'try { fs.writeFileSync(' + JSON.stringify(writeSentinel) + ', "x"); } catch (e) { writeBlocked = e.code === "ERR_ACCESS_DENIED"; }',
        'if (!writeBlocked) throw new Error("FS_WRITE_NOT_BLOCKED");',
        'let spawnBlocked = false;',
        'try { spawnSync("true"); } catch (e) { spawnBlocked = e.code === "ERR_ACCESS_DENIED"; }',
        'if (!spawnBlocked) throw new Error("SPAWN_NOT_BLOCKED");',
        'let netBlocked = false;',
        'try { net.connect(80, "192.0.2.1"); } catch (e) { netBlocked = e.code === "ERR_MANIFEST_PROBE_NET_DISABLED"; }',
        'if (!netBlocked) throw new Error("NET_NOT_BLOCKED");',
        'export function buildManifest(src) {',
        '  const files = src.list();',
        '  const dist = files.filter((f) => !f.includes("/evals/")).map((f) => f + ":" + src.read(f).toString("utf8")).join("|");',
        '  const evald = files.map((f) => f + ":" + src.read(f).toString("utf8")).join("|");',
        '  return { payload_digest: dist, skills: [{ name: "probe-skill", distribution_digest: dist, evaluated_digest: evald }] };',
        '}',
      ].join('\n') + '\n',
    );
    const prevExa = process.env.EXA_API_KEY;
    process.env.EXA_API_KEY = 'unused';
    try {
      const isoOk = await generateResearch(
        {
          skill: 'browser-use',
          tier: 'full',
          sourcesFile: curatedPath,
          withStubs: true,
          root: hostProbeRepo.root,
          stateDir: hostProbeRepo.stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        { env: {}, fetchImpl: okFetch },
      );
      expect(isoOk.ok).toBe(true);
      expect(fs.existsSync(writeSentinel)).toBe(false);
    } finally {
      if (prevExa === undefined) delete process.env.EXA_API_KEY;
      else process.env.EXA_API_KEY = prevExa;
    }

    // 2. Editing static ./util.mjs between two in-process generateResearch() calls
    //    is immediately caught because each probe executes in a fresh module graph.
    const liveEditRepo = makeRepo('browser-use');
    const firstPass = await generateResearch(
      {
        skill: 'browser-use',
        tier: 'full',
        sourcesFile: curatedPath,
        withStubs: true,
        root: liveEditRepo.root,
        stateDir: liveEditRepo.stateDir,
        now: FIXED_DATE,
        retryDelayMs: 0,
      },
      { env: {}, fetchImpl: okFetch },
    );
    expect(firstPass.ok).toBe(true);
    const utilPath = path.join(liveEditRepo.root, 'lib', 'install', 'util.mjs');
    const origUtil = fs.readFileSync(utilPath, 'utf8');
    const brokenUtil = origUtil.replace(
      /export function isNonDistributedSkillPath\([\s\S]*?\n\}/,
      'export function isNonDistributedSkillPath() {\n  return false;\n}',
    );
    expect(brokenUtil).not.toBe(origUtil);
    fs.writeFileSync(utilPath, brokenUtil);
    let utilBrokenErr = null;
    try {
      await generateResearch(
        {
          skill: 'browser-use',
          tier: 'full',
          sourcesFile: curatedPath,
          withStubs: true,
          force: true,
          root: liveEditRepo.root,
          stateDir: liveEditRepo.stateDir,
          now: FIXED_DATE,
          retryDelayMs: 0,
        },
        { env: {}, fetchImpl: okFetch },
      );
    } catch (e) {
      utilBrokenErr = e;
    }
    expect(utilBrokenErr).toBeInstanceOf(ResearchError);
    expect(utilBrokenErr.code).toBe('GSKILLS_RESEARCH_EVALS_NOT_EXCLUDED');

    // 3. Triple-encoded email (%252540) and >8-layer nested percent-encoding are both refused.
    const tripleEncodedEmail = ['alice', 'corp-real.io'].join('%252540');
    const tenLayerEncoded = 'a' + '%25'.repeat(9) + '40b.io';
    let queryTripleErr = null;
    try {
      await generateResearch(
        {
          skill: 'browser-use',
          tier: 'full',
          force: true,
          query: 'check https://docs.python.org/3/search.html?q=' + tripleEncodedEmail,
          root,
          stateDir,
          now: FIXED_DATE,
        },
        { env: { EXA_API_KEY: 'unused' }, fetchImpl: okFetch },
      );
    } catch (e) {
      queryTripleErr = e;
    }
    expect(queryTripleErr).toBeInstanceOf(ResearchError);
    expect(queryTripleErr.code).toBe('GSKILLS_RESEARCH_SECRET_REFUSED');

    for (const [badUrl, expectedCode] of [
      ['https://docs.python.org/3/search.html?q=' + tripleEncodedEmail, 'GSKILLS_RESEARCH_URL_INVALID'],
      ['https://docs.python.org/3/search.html?q=' + tenLayerEncoded, 'GSKILLS_RESEARCH_URL_INVALID'],
    ]) {
      let err = null;
      try {
        await generateResearch(
          {
            skill: 'browser-use',
            tier: 'pointer',
            linksOnly: true,
            force: true,
            urls: [badUrl],
            root,
            stateDir,
            now: FIXED_DATE,
          },
          { env: {}, fetchImpl: okFetch },
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ResearchError);
      expect(err.code).toBe(expectedCode);
    }
  });
});
