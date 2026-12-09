import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkFreshness } from '../../tools/research/check-freshness.mjs';
import { EXITS, ResearchError } from '../../tools/research/errors.mjs';
import { renderResearchDoc } from '../../tools/research/schema.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FRESHNESS_CLI = path.join(REPO_ROOT, 'tools/research/check-freshness.mjs');
const tempDirs = [];

function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-fresh-test-'));
  tempDirs.push(root);
  fs.mkdirSync(path.join(root, 'skills'), { recursive: true });
  return root;
}

function writeDoc(root, skill, content) {
  const dir = path.join(root, 'skills', skill);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'RESEARCH.md'), content);
}

function makePointer(skill, { date, cadence = 180, url }) {
  return renderResearchDoc({
    skill,
    tier: 'pointer',
    lastResearched: date,
    cadenceDays: cadence,
    scope: `Official docs for ${skill}`,
    sources: [
      {
        url,
        title: `${skill} docs`,
        checked_at: date,
        license_class: 'official_docs',
      },
    ],
  });
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('tools/research/check-freshness.mjs', () => {
  test('succeeds cleanly with 0 RESEARCH.md docs in both advisory and strict modes', async () => {
    const root = makeTree();
    const res = await checkFreshness({ root, strict: true, now: '2026-12-07' });
    expect(res.ok).toBe(true);
    expect(res.exit_code).toBe(EXITS.ok);
    expect(res.total_docs).toBe(0);
    expect(res.audit_complete).toBe(true);
  });

  test('classifies fresh, expired, dead_link, invalid, and unverified_network distinctly', async () => {
    const root = makeTree();
    writeDoc(root, 'alpha-fresh', makePointer('alpha-fresh', { date: '2026-11-20', cadence: 90, url: 'https://docs.example.com/fresh' }));
    writeDoc(root, 'beta-expired', makePointer('beta-expired', { date: '2026-01-01', cadence: 90, url: 'https://docs.example.com/expired' }));
    writeDoc(root, 'gamma-dead', makePointer('gamma-dead', { date: '2026-11-20', cadence: 90, url: 'https://docs.example.com/dead' }));
    writeDoc(root, 'delta-net', makePointer('delta-net', { date: '2026-11-20', cadence: 90, url: 'https://docs.example.com/timeout' }));
    writeDoc(root, 'epsilon-invalid', 'not valid frontmatter\n');

    const fetchImpl = async (url) => {
      if (url.endsWith('/dead')) return new Response('gone', { status: 404 });
      if (url.endsWith('/timeout')) throw new Error('ETIMEDOUT');
      return new Response(null, { status: 200 });
    };

    const strictReport = await checkFreshness(
      { root, strict: true, now: '2026-12-07', retries: 1, retryDelayMs: 0 },
      { fetchImpl },
    );

    expect(strictReport.counts).toEqual({
      fresh: 1,
      expired: 1,
      dead_link: 1,
      invalid: 1,
      unverified_network: 1,
    });
    const bySkill = Object.fromEntries(strictReport.docs.map((d) => [d.skill, d]));
    expect(bySkill['alpha-fresh'].status).toBe('fresh');
    expect(bySkill['alpha-fresh'].refresh_command).toBeNull();
    expect(bySkill['beta-expired'].status).toBe('expired');
    expect(bySkill['beta-expired'].refresh_command).toContain('--skill beta-expired');
    expect(bySkill['gamma-dead'].status).toBe('dead_link');
    expect(bySkill['delta-net'].status).toBe('unverified_network');
    expect(bySkill['epsilon-invalid'].status).toBe('invalid');

    // Strict mode fails closed with E_RESEARCH_AUDIT_INCOMPLETE whenever any source is unverified_network.
    expect(strictReport.ok).toBe(false);
    expect(strictReport.exit_code).toBe(EXITS.incomplete);
    expect(strictReport.error_code).toBe('E_RESEARCH_AUDIT_INCOMPLETE');
    expect(strictReport.audit_complete).toBe(false);
  });

  test('strict audit fails closed with E_RESEARCH_AUDIT_INCOMPLETE on total network outage (never silent green)', async () => {
    const root = makeTree();
    writeDoc(root, 'alpha-fresh', makePointer('alpha-fresh', { date: '2026-12-01', cadence: 180, url: 'https://docs.example.com/a' }));
    writeDoc(root, 'beta-fresh', makePointer('beta-fresh', { date: '2026-12-01', cadence: 180, url: 'https://docs.example.com/b' }));

    let attempts = 0;
    const fetchImpl = async () => {
      attempts++;
      throw new Error('ENOTFOUND dns resolution failed');
    };

    const strictRes = await checkFreshness(
      { root, strict: true, now: '2026-12-07', retries: 2, retryDelayMs: 0 },
      { fetchImpl },
    );
    expect(strictRes.ok).toBe(false);
    expect(strictRes.exit_code).toBe(EXITS.incomplete);
    expect(strictRes.error_code).toBe('E_RESEARCH_AUDIT_INCOMPLETE');
    expect(strictRes.audit_complete).toBe(false);
    expect(strictRes.counts.unverified_network).toBe(2);
    // 2 URLs * (1 initial + 2 retries) = 6 attempts
    expect(attempts).toBe(6);

    // Local advisory mode (without --strict) exits 0 with refresh commands when schema is valid.
    const localRes = await checkFreshness(
      { root, strict: false, now: '2026-12-07', retries: 0, retryDelayMs: 0 },
      { fetchImpl },
    );
    expect(localRes.ok).toBe(true);
    expect(localRes.exit_code).toBe(EXITS.ok);
    expect(localRes.advisory).toBe(true);
    expect(localRes.docs.every((d) => typeof d.refresh_command === 'string')).toBe(true);
  });

  test('local advisory mode exits 0 on expired/dead_link, but exits non-zero on invalid schema', async () => {
    const root = makeTree();
    writeDoc(root, 'expired-skill', makePointer('expired-skill', { date: '2026-01-01', cadence: 90, url: 'https://docs.example.com/old' }));
    writeDoc(root, 'dead-skill', makePointer('dead-skill', { date: '2026-12-01', cadence: 90, url: 'https://docs.example.com/missing' }));

    const fetchImpl = async (url) =>
      url.endsWith('/missing') ? new Response('not found', { status: 404 }) : new Response(null, { status: 200 });

    const advisory = await checkFreshness(
      { root, strict: false, now: '2026-12-07', retries: 0, retryDelayMs: 0 },
      { fetchImpl },
    );
    expect(advisory.ok).toBe(true);
    expect(advisory.exit_code).toBe(EXITS.ok);
    expect(advisory.advisory).toBe(true);

    const strict = await checkFreshness(
      { root, strict: true, now: '2026-12-07', retries: 0, retryDelayMs: 0 },
      { fetchImpl },
    );
    expect(strict.ok).toBe(false);
    expect(strict.exit_code).toBe(EXITS.fail);
    expect(strict.error_code).toBe('GSKILLS_RESEARCH_AUDIT_FAILED');

    // Adding an invalid schema doc forces non-zero exit even in local mode.
    writeDoc(root, 'broken-skill', '---\nskill: wrong-slug\n---\n');
    const localWithInvalid = await checkFreshness(
      { root, strict: false, now: '2026-12-07', retries: 0, retryDelayMs: 0 },
      { fetchImpl },
    );
    expect(localWithInvalid.ok).toBe(false);
    expect(localWithInvalid.exit_code).toBe(EXITS.fail);
    expect(localWithInvalid.error_code).toBe('GSKILLS_RESEARCH_SCHEMA_INVALID');
  });

  test('recovers transient network errors within bounded retries and respects concurrency cap', async () => {
    const root = makeTree();
    for (let i = 1; i <= 5; i++) {
      writeDoc(root, `s-${i}`, makePointer(`s-${i}`, { date: '2026-12-01', cadence: 90, url: `https://docs.example.com/p/${i}` }));
    }

    let inFlight = 0;
    let maxInFlight = 0;
    const seen = new Map();
    const fetchImpl = async (url) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      const count = (seen.get(url) ?? 0) + 1;
      seen.set(url, count);
      if (url.endsWith('/p/1') && count === 1) {
        throw new Error('transient reset');
      }
      return new Response(null, { status: 200 });
    };

    const res = await checkFreshness(
      { root, strict: true, now: '2026-12-07', retries: 2, retryDelayMs: 0, concurrency: 2 },
      { fetchImpl },
    );
    expect(res.ok).toBe(true);
    expect(res.counts.fresh).toBe(5);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(seen.get('https://docs.example.com/p/1')).toBe(2);
  });

  test('--offline checks schema and age with zero network calls and marks URL checks skipped', async () => {
    const root = makeTree();
    writeDoc(root, 'fresh-skill', makePointer('fresh-skill', { date: '2026-12-01', cadence: 90, url: 'https://docs.example.com/ok' }));
    writeDoc(root, 'stale-skill', makePointer('stale-skill', { date: '2026-06-01', cadence: 90, url: 'https://docs.example.com/stale' }));

    let called = 0;
    const fetchImpl = async () => {
      called++;
      throw new Error('network should never be called in --offline mode');
    };

    const localOffline = await checkFreshness(
      { root, offline: true, strict: false, now: '2026-12-07' },
      { fetchImpl },
    );
    expect(called).toBe(0);
    expect(localOffline.ok).toBe(true);
    expect(localOffline.url_checks).toBe('skipped_offline');
    expect(localOffline.counts.fresh).toBe(1);
    expect(localOffline.counts.expired).toBe(1);
    expect(localOffline.docs[0].sources[0].state).toBe('skipped_offline');

    const strictOffline = await checkFreshness(
      { root, offline: true, strict: true, now: '2026-12-07' },
      { fetchImpl },
    );
    expect(strictOffline.ok).toBe(false);
    expect(strictOffline.exit_code).toBe(EXITS.fail);
    expect(strictOffline.error_code).toBe('GSKILLS_RESEARCH_AUDIT_FAILED');
  });

  test('--skill filters to a single skill and errors cleanly if missing', async () => {
    const root = makeTree();
    writeDoc(root, 'one-skill', makePointer('one-skill', { date: '2026-12-01', cadence: 90, url: 'https://docs.example.com/one' }));

    const single = await checkFreshness(
      { root, skill: 'one-skill', offline: true, now: '2026-12-07' },
    );
    expect(single.total_docs).toBe(1);
    expect(single.docs[0].skill).toBe('one-skill');

    let missingErr = null;
    try {
      await checkFreshness({ root, skill: 'absent-skill', offline: true, now: '2026-12-07' });
    } catch (e) {
      missingErr = e;
    }
    expect(missingErr).toBeInstanceOf(ResearchError);
    expect(missingErr.code).toBe('GSKILLS_RESEARCH_SKILL_NOT_FOUND');
  });

  test('classifies redirect to loopback/private host as dead_link without following it', async () => {
    const root = makeTree();
    writeDoc(root, 'redir-skill', makePointer('redir-skill', { date: '2026-12-01', cadence: 90, url: 'https://docs.example.com/jump' }));

    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(url);
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } });
    };

    const res = await checkFreshness(
      { root, strict: true, now: '2026-12-07', retries: 0, retryDelayMs: 0 },
      { fetchImpl },
    );
    expect(seen).toEqual(['https://docs.example.com/jump']);
    expect(res.ok).toBe(false);
    expect(res.exit_code).toBe(EXITS.fail);
    expect(res.counts.dead_link).toBe(1);
    expect(res.docs[0].status).toBe('dead_link');
  });

  test('flags symlinked, dangling, and directory RESEARCH.md entries as invalid in full scan', async () => {
    const root = makeTree();
    fs.mkdirSync(path.join(root, 'skills/dangling'), { recursive: true });
    fs.symlinkSync(path.join(root, 'nonexistent.md'), path.join(root, 'skills/dangling/RESEARCH.md'));

    fs.mkdirSync(path.join(root, 'skills/dir-doc/RESEARCH.md'), { recursive: true });

    const res = await checkFreshness({ root, strict: true, offline: true, now: '2026-12-07' });
    expect(res.ok).toBe(false);
    expect(res.counts.invalid).toBe(2);
    expect(res.docs.map((d) => d.skill)).toEqual(['dangling', 'dir-doc']);
  });

  test('rejects future dates and flags offline unverified pointer cards as expired', async () => {
    const root = makeTree();
    writeDoc(root, 'future-skill', makePointer('future-skill', { date: '2099-01-01', cadence: 90, url: 'https://docs.example.com/future' }));
    const futRes = await checkFreshness({ root, strict: true, offline: true, now: '2026-12-07' });
    expect(futRes.ok).toBe(false);
    expect(futRes.counts.invalid).toBe(1);

    const root2 = makeTree();
    writeDoc(
      root2,
      'offline-pointer',
      renderResearchDoc({
        skill: 'offline-pointer',
        tier: 'pointer',
        lastResearched: '2026-12-07',
        cadenceDays: 180,
        scope: 'Offline baseline pointer',
        sources: [
          {
            url: 'https://www.qrcode.com/en/about/standards.html',
            title: 'QR Standards',
            checked_at: 'unverified',
            license_class: 'official_docs',
          },
        ],
      }),
    );
    const offRes = await checkFreshness({ root: root2, strict: true, offline: true, now: '2026-12-07' });
    expect(offRes.ok).toBe(false);
    expect(offRes.counts.expired).toBe(1);
    expect(offRes.docs[0].status).toBe('expired');
  });

  test('blocks DNS resolution to loopback IP as dead_link without calling fetch', async () => {
    const root = makeTree();
    writeDoc(root, 'rebind-skill', makePointer('rebind-skill', { date: '2026-12-01', cadence: 90, url: 'https://rebind.example.org/docs' }));
    let fetched = 0;
    const res = await checkFreshness(
      { root, strict: true, now: '2026-12-07', retries: 0, retryDelayMs: 0 },
      {
        fetchImpl: async () => { fetched++; return new Response(null, { status: 200 }); },
        lookupImpl: async () => [{ address: ['127', '0', '0', '1'].join('.'), family: 4 }],
      },
    );
    expect(fetched).toBe(0);
    expect(res.ok).toBe(false);
    expect(res.counts.dead_link).toBe(1);
  });

  test('CLI emits structured JSON and proper exit codes', () => {
    const root = makeTree();
    writeDoc(root, 'stale-skill', makePointer('stale-skill', { date: '2026-01-01', cadence: 90, url: 'https://docs.example.com/old' }));

    const adv = spawnSync(
      process.execPath,
      [FRESHNESS_CLI, '--root', root, '--offline', '--now', '2026-12-07', '--json'],
      { encoding: 'utf8' },
    );
    expect(adv.status).toBe(0);
    expect(JSON.parse(adv.stdout).counts.expired).toBe(1);

    const strict = spawnSync(
      process.execPath,
      [FRESHNESS_CLI, '--root', root, '--offline', '--strict', '--now', '2026-12-07', '--json'],
      { encoding: 'utf8' },
    );
    expect(strict.status).toBe(1);
    expect(JSON.parse(strict.stdout).error_code).toBe('GSKILLS_RESEARCH_AUDIT_FAILED');
  });

  test('enforces root validity, strict+offline fail-closed, sanitized invalid reports, safe refresh commands, redirect provenance, and bounded numeric flags', async () => {
    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-no-skills-'));
    let rootErr = null;
    try {
      await checkFreshness({ root: emptyRoot, strict: true, now: '2026-12-07' });
    } catch (e) {
      rootErr = e;
    } finally {
      fs.rmSync(emptyRoot, { recursive: true, force: true });
    }
    expect(rootErr).toBeInstanceOf(ResearchError);
    expect(rootErr.code).toBe('GSKILLS_RESEARCH_INVALID_ROOT');

    const freshRoot = makeTree();
    writeDoc(freshRoot, 'ok-skill', makePointer('ok-skill', { date: '2026-12-01', cadence: 90, url: 'https://www.qrcode.com/en/about/standards.html' }));
    const strictOffFresh = await checkFreshness({ root: freshRoot, strict: true, offline: true, now: '2026-12-07' });
    expect(strictOffFresh.ok).toBe(false);
    expect(strictOffFresh.exit_code).toBe(EXITS.incomplete);
    expect(strictOffFresh.error_code).toBe('E_RESEARCH_AUDIT_INCOMPLETE');
    expect(strictOffFresh.audit_complete).toBe(false);

    const badRoot = makeTree();
    const badDir = path.join(badRoot, 'skills', 'bad dir;id');
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'RESEARCH.md'), '---\nskill: x\n---\n');
    writeDoc(
      badRoot,
      'bad-fm',
      [
        '---',
        'skill: bad-fm',
        'tier: SECRET_DO_NOT_ECHO_VALUE',
        'last_researched: 2026-12-01',
        'refresh_cadence_days: 999',
        'research_scope: "test"',
        'sources:',
        '  - { url: "https://www.qrcode.com/en/about/standards.html", title: "QR", checked_at: "2026-12-01", license_class: "SECRET_CLASS_DO_NOT_ECHO" }',
        '---',
        '',
        '## Verified Primary Sources',
        '- [QR](https://www.qrcode.com/en/about/standards.html)',
        '',
      ].join('\n'),
    );
    const badRep = await checkFreshness({ root: badRoot, strict: false, offline: true, now: '2026-12-07' });
    expect(badRep.counts.invalid).toBe(2);
    const jsonText = JSON.stringify(badRep);
    expect(jsonText).not.toContain('SECRET_DO_NOT_ECHO_VALUE');
    expect(jsonText).not.toContain('SECRET_CLASS_DO_NOT_ECHO');
    const badDirDoc = badRep.docs.find((d) => d.skill === null);
    expect(badDirDoc.refresh_command).toBeNull();
    const badFmDoc = badRep.docs.find((d) => d.skill === 'bad-fm');
    expect(badFmDoc.tier).toBeNull();
    expect(badFmDoc.refresh_cadence_days).toBeNull();

    const expRoot = makeTree();
    writeDoc(expRoot, 'qr-code', makePointer('qr-code', { date: '2026-01-01', cadence: 90, url: 'https://www.qrcode.com/en/about/standards.html' }));
    const expRep = await checkFreshness({ root: expRoot, strict: false, offline: true, now: '2026-12-07' });
    expect(expRep.docs[0].refresh_command).toContain('--preserve-sources');

    const redirRoot = makeTree();
    writeDoc(redirRoot, 'moved-doc', makePointer('moved-doc', { date: '2026-12-01', cadence: 90, url: 'https://docs.browser-use.com/start' }));
    const redirRep = await checkFreshness(
      { root: redirRoot, strict: true, now: '2026-12-07', retries: 0, retryDelayMs: 0 },
      {
        fetchImpl: async (u) => {
          if (String(u) === 'https://docs.browser-use.com/start') {
            return new Response(null, { status: 302, headers: { location: 'https://unlisted-publisher.example.dev/landing' } });
          }
          return new Response(null, { status: 200 });
        },
        lookupImpl: null,
      },
    );
    expect(redirRep.ok).toBe(false);
    expect(redirRep.counts.dead_link).toBe(1);

    let nanErr = null;
    try {
      await checkFreshness({ root: freshRoot, concurrency: Number.NaN, now: '2026-12-07' });
    } catch (e) {
      nanErr = e;
    }
    expect(nanErr).toBeInstanceOf(ResearchError);
    expect(nanErr.code).toBe('GSKILLS_RESEARCH_USAGE');
  });

  test('supports --allow-host parity for cross-host redirects and flags credential fragments / encoded private URLs as invalid', async () => {
    const redirRoot = makeTree();
    writeDoc(
      redirRoot,
      'partner-doc',
      makePointer('partner-doc', { date: '2026-12-01', cadence: 90, url: 'https://docs.browser-use.com/legacy' }),
    );
    const redirectFetch = async (u) => {
      if (String(u) === 'https://docs.browser-use.com/legacy') {
        return new Response(null, { status: 302, headers: { location: 'https://docs.partner-vendor.dev/guide' } });
      }
      return new Response('ok', { status: 200 });
    };

    // Without --allow-host, cross-host redirect to unlisted host is dead_link.
    const denied = await checkFreshness(
      { root: redirRoot, strict: true, now: '2026-12-07', retries: 0, retryDelayMs: 0 },
      { fetchImpl: redirectFetch, lookupImpl: null },
    );
    expect(denied.ok).toBe(false);
    expect(denied.counts.dead_link).toBe(1);

    // With --allow-host docs.partner-vendor.dev, exact parity with generate.mjs marks it fresh!
    const allowed = await checkFreshness(
      {
        root: redirRoot,
        strict: true,
        allowHosts: ['docs.partner-vendor.dev'],
        now: '2026-12-07',
        retries: 0,
        retryDelayMs: 0,
      },
      { fetchImpl: redirectFetch, lookupImpl: null },
    );
    expect(allowed.ok).toBe(true);
    expect(allowed.counts.fresh).toBe(1);

    // CLI parses repeatable --allow-host cleanly in offline mode.
    const cliAllow = spawnSync(
      process.execPath,
      [FRESHNESS_CLI, '--root', redirRoot, '--offline', '--allow-host', 'docs.partner-vendor.dev', '--now', '2026-12-07', '--json'],
      { encoding: 'utf8' },
    );
    expect(cliAllow.status).toBe(0);
    expect(JSON.parse(cliAllow.stdout).counts.fresh).toBe(1);

    // Docs with credential-bearing fragment or percent-encoded private email are flagged invalid!
    const badHygieneRoot = makeTree();
    const encodedEmail = ['alice', 'corp-real.io'].join('%40');
    writeDoc(
      badHygieneRoot,
      'frag-leak',
      makePointer('frag-leak', { date: '2026-12-01', cadence: 90, url: 'https://docs.python.org/3/guide#access_token=abc123' }),
    );
    writeDoc(
      badHygieneRoot,
      'encoded-leak',
      makePointer('encoded-leak', { date: '2026-12-01', cadence: 90, url: `https://docs.python.org/3/search.html?q=${encodedEmail}` }),
    );
    const badHygiene = await checkFreshness({ root: badHygieneRoot, offline: true, now: '2026-12-07' });
    expect(badHygiene.ok).toBe(false);
    expect(badHygiene.counts.invalid).toBe(2);
  });
});
