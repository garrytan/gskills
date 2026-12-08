import { describe, expect, test } from 'bun:test';
import { buildExaSearchPayload } from '../../tools/research/generate.mjs';
import {
  ALLOWED_LICENSE_CLASSES,
  ALLOWED_PERMISSIVE_SPDX,
  redactUrlForError,
  scanOutboundText,
  validateSourceLicense,
  validateSourceUrl,
} from '../../tools/research/hygiene.mjs';
import {
  extractEdgeCases,
  parseResearchFrontmatter,
  renderResearchDoc,
  validateResearchDoc,
} from '../../tools/research/schema.mjs';

const SAMPLE_DATE = '2026-12-07';

function sampleFullDoc(overrides = {}) {
  return renderResearchDoc({
    skill: 'qr-code',
    tier: 'full',
    lastResearched: SAMPLE_DATE,
    cadenceDays: 90,
    scope: 'QR byte-mode capacity limits, quiet zones, and Wi-Fi payload escaping',
    sources: [
      {
        url: 'https://www.qrcode.com/en/about/standards.html',
        title: 'QR Code Standards Overview',
        checked_at: SAMPLE_DATE,
        license_class: 'official_docs',
      },
      {
        url: 'https://datatracker.ietf.org/doc/html/rfc3986',
        title: 'RFC 3986 URI Generic Syntax',
        checked_at: SAMPLE_DATE,
        license_class: 'public_spec',
        spdx: 'MIT',
      },
    ],
    stateOfTheArt: [
      'Byte-mode UTF-8 payloads cap at 2,331 bytes at error-correction level M and 2,953 bytes at level L.',
    ],
    edgeCases: [
      {
        title: 'Embedded URI credentials',
        summary: 'Refuse URLs carrying userinfo before @ so scanned QR codes never expose logins.',
      },
      {
        title: 'Quiet zone truncation',
        summary: 'Preserve at least 2 modules of border for terminal art and 4 modules for raster/SVG files.',
      },
    ],
    guardrails: [
      'Read Wi-Fi passwords from stdin only and never render Wi-Fi payloads as terminal text art.',
    ],
    ...overrides,
  });
}

describe('research schema & hygiene', () => {
  test('renders and validates a compliant full RESEARCH.md', () => {
    const doc = sampleFullDoc();
    const res = validateResearchDoc(doc, { expectedSkill: 'qr-code' });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.frontmatter.skill).toBe('qr-code');
    expect(res.frontmatter.tier).toBe('full');
    expect(res.frontmatter.refresh_cadence_days).toBe(90);
    expect(res.frontmatter.sources.length).toBe(2);
    expect(res.edgeCases.map((e) => e.id)).toEqual(['EC-1', 'EC-2']);
    expect(res.stats.lines).toBeLessThanOrEqual(250);
    expect(res.stats.bytes).toBeLessThanOrEqual(12 * 1024);
  });

  test('renders and validates a compact pointer card <= 30 lines using inline source mappings', () => {
    const doc = renderResearchDoc({
      skill: 'qr-code',
      tier: 'pointer',
      lastResearched: SAMPLE_DATE,
      cadenceDays: 180,
      scope: 'Official QR code standards and URI reference links',
      sources: [
        {
          url: 'https://www.qrcode.com/en/about/standards.html',
          title: 'QR Code Standards Overview',
          checked_at: SAMPLE_DATE,
          license_class: 'official_docs',
        },
        {
          url: 'https://datatracker.ietf.org/doc/html/rfc3986',
          title: 'RFC 3986',
          checked_at: SAMPLE_DATE,
          license_class: 'public_spec',
        },
      ],
    });
    const res = validateResearchDoc(doc, { expectedSkill: 'qr-code' });
    expect(res.ok).toBe(true);
    expect(res.stats.lines).toBeLessThanOrEqual(30);
    expect(res.frontmatter.sources.length).toBe(2);
  });

  test('extractEdgeCases handles common bold, numbered, and parenthesized title formats', () => {
    const body = [
      '## Edge Cases & Failure Modes',
      '',
      '- **EC-1 (Timeouts (HTTP 504)):** Handle gateway timeouts cleanly.',
      '- **EC-2 (Calling foo() twice)**: Reject duplicate idempotency keys.',
      '- **EC-3:** Reject oversized payloads.',
      '4. EC-4: Enforce explicit timeouts.',
      '### EC-5: Boundary check — clamp values safely.',
    ].join('\n');
    const ecs = extractEdgeCases(body);
    expect(ecs.map((e) => e.id)).toEqual(['EC-1', 'EC-2', 'EC-3', 'EC-4', 'EC-5']);
    expect(ecs[0].title).toBe('Timeouts (HTTP 504)');
    expect(ecs[1].title).toBe('Calling foo() twice');

    const roundTrip = sampleFullDoc({
      edgeCases: [
        { title: 'Timeouts (HTTP 504)', summary: 'Retry idempotent requests only.' },
        { title: 'Calling foo() twice', summary: 'Guard against double invocation.' },
      ],
    });
    const checked = validateResearchDoc(roundTrip, { expectedSkill: 'qr-code', nowDate: SAMPLE_DATE });
    expect(checked.ok).toBe(true);
    expect(checked.edgeCases.map((e) => e.title)).toEqual(['Timeouts (HTTP 504)', 'Calling foo() twice']);

    // Title capture stops at its own closing paren even when the summary has parentheticals followed by '-' or ':'.
    const summaryParens = extractEdgeCases(
      '## Edge Cases & Failure Modes\n\n- **EC-1 (Timeouts):** Retry (2s, 4s) - then fail.\n- **EC-2 (Size):** Reject (see RFC 1234): oversized.\n',
    );
    expect(summaryParens[0].title).toBe('Timeouts');
    expect(summaryParens[0].summary).toBe('Retry (2s, 4s) - then fail.');
    expect(summaryParens[1].title).toBe('Size');
    expect(summaryParens[1].summary).toBe('Reject (see RFC 1234): oversized.');
  });

  test('source URL with balanced parentheses round-trips render->validate and malformed frontmatter does not echo secrets', () => {
    const parenDoc = renderResearchDoc({
      skill: 'qr-code',
      tier: 'pointer',
      lastResearched: SAMPLE_DATE,
      cadenceDays: 180,
      scope: 'Reference with parenthesized URL',
      sources: [
        {
          url: 'https://en.wikipedia.org/wiki/QR_code_(disambiguation)',
          title: 'QR Code Overview',
          checked_at: SAMPLE_DATE,
          license_class: 'official_docs',
        },
      ],
    });
    expect(validateResearchDoc(parenDoc, { expectedSkill: 'qr-code', nowDate: SAMPLE_DATE }).ok).toBe(true);

    const secretish = ['sk', 'ant', 'notreal0123456789abcdef012345'].join('-');
    const badFm = ['---', `not a valid line ${secretish}`, '---', ''].join('\n');
    const parsed = parseResearchFrontmatter(badFm);
    expect(parsed.error).toBeTruthy();
    expect(parsed.error).not.toContain(secretish);
  });

  test('rejects non-sequential EC numbering and missing required headings', () => {
    const doc = sampleFullDoc().replace('EC-2', 'EC-4');
    const res = validateResearchDoc(doc, { expectedSkill: 'qr-code' });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.message.includes('sequential'))).toBe(true);

    const missingHeading = sampleFullDoc().replace('## Practical Reference & Guardrails', '## Extra Notes');
    const res2 = validateResearchDoc(missingHeading, { expectedSkill: 'qr-code' });
    expect(res2.ok).toBe(false);
    expect(res2.errors.some((e) => e.message.includes('Missing required heading'))).toBe(true);
  });

  test('rejects pointer cards that include synthetic prose sections', () => {
    const badPointer = [
      '---',
      'skill: qr-code',
      'tier: pointer',
      `last_researched: ${SAMPLE_DATE}`,
      'refresh_cadence_days: 180',
      'research_scope: "Official specs"',
      'sources:',
      `  - { url: "https://example.org/spec", title: "Spec", checked_at: "${SAMPLE_DATE}", license_class: "public_spec" }`,
      '---',
      '',
      '## Current State of the Art',
      '',
      '- Synthetic prose should not appear in pointer cards.',
      '',
      '## Verified Primary Sources',
      '',
      '- [Spec](https://example.org/spec)',
      '',
    ].join('\n');
    const res = validateResearchDoc(badPointer, { expectedSkill: 'qr-code' });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.message.includes('synthetic prose'))).toBe(true);
  });

  test('enforces full (<=250L / 12KB) and pointer (<=30L) caps', () => {
    const longGuardrails = Array.from({ length: 240 }, (_, i) => `Guardrail line number ${i + 1}`);
    const bigFull = sampleFullDoc({ guardrails: longGuardrails });
    const resFull = validateResearchDoc(bigFull, { expectedSkill: 'qr-code' });
    expect(resFull.ok).toBe(false);
    expect(resFull.errors.some((e) => e.code === 'GSKILLS_RESEARCH_CAP_EXCEEDED')).toBe(true);

    const manySources = Array.from({ length: 14 }, (_, i) => ({
      url: `https://docs.example.com/ref-${i + 1}`,
      title: `Ref ${i + 1}`,
      checked_at: SAMPLE_DATE,
      license_class: 'official_docs',
    }));
    const bigPointer = renderResearchDoc({
      skill: 'qr-code',
      tier: 'pointer',
      lastResearched: SAMPLE_DATE,
      cadenceDays: 180,
      scope: 'Too many sources for pointer card',
      sources: manySources,
    });
    const resPointer = validateResearchDoc(bigPointer, { expectedSkill: 'qr-code' });
    expect(resPointer.ok).toBe(false);
    expect(resPointer.errors.some((e) => e.code === 'GSKILLS_RESEARCH_CAP_EXCEEDED')).toBe(true);
  });

  test('enforces positive permissive-only license allowlist', () => {
    for (const cls of ALLOWED_LICENSE_CLASSES) {
      expect(validateSourceLicense({ license_class: cls }).ok).toBe(true);
    }
    for (const spdx of ALLOWED_PERMISSIVE_SPDX) {
      expect(validateSourceLicense({ license_class: 'permissive', spdx }).ok).toBe(true);
    }

    const rejectedClasses = ['restricted', 'proprietary', 'non_permissive', 'unknown', ''];
    for (const cls of rejectedClasses) {
      const r = validateSourceLicense({ license_class: cls });
      expect(r.ok).toBe(false);
      expect(r.reason).toBe('non_permissive');
    }

    const badSpdx = validateSourceLicense({ license_class: 'permissive', spdx: 'Proprietary-Custom-1.0' });
    expect(badSpdx.ok).toBe(false);
    expect(badSpdx.reason).toBe('non_permissive');
  });

  test('validates source URLs, allows fc/fd public domains, and refuses IPv6 ULA/credentials/secrets', () => {
    expect(validateSourceUrl('https://docs.example.com/guide#section').ok).toBe(true);
    expect(validateSourceUrl('https://fcc.gov/').ok).toBe(true);
    expect(validateSourceUrl('https://www.fda.gov/docs').ok).toBe(true);
    expect(validateSourceUrl('https://fdic.gov/resources').ok).toBe(true);
    expect(validateSourceUrl('http://[fd00::1]/').ok).toBe(false);
    expect(validateSourceUrl('http://[fc00::1]/').ok).toBe(false);
    expect(validateSourceUrl('http://[fe80::1]/').ok).toBe(false);
    expect(validateSourceUrl('http://[64:ff9b::7f00:1]/').ok).toBe(false);
    expect(validateSourceUrl('http://[64:ff9b:1::1]/').ok).toBe(false);
    expect(validateSourceUrl('ftp://docs.example.com/file').ok).toBe(false);
    expect(validateSourceUrl('https://alice:pw@docs.example.com/guide').ok).toBe(false);
    expect(validateSourceUrl('https://docs.example.com/file?x-amz-signature=abc123').ok).toBe(false);
    expect(validateSourceUrl('https://docs.example.com/file?api_key=secret').ok).toBe(false);
    expect(validateSourceUrl('http://127.0.0.1:8080/internal').ok).toBe(false);
    expect(validateSourceUrl('http://localhost/admin').ok).toBe(false);
    expect(validateSourceUrl('https://' + ['10', '0', '0', '5'].join('.') + '/status').ok).toBe(false);
    expect(validateSourceUrl('https://' + ['192', '168', '1', '10'].join('.') + '/docs').ok).toBe(false);
    expect(validateSourceUrl('http://[::ffff:' + ['127', '0', '0', '1'].join('.') + ']/internal').ok).toBe(false);
    expect(validateSourceUrl('http://[::ffff:' + ['10', '0', '0', '1'].join('.') + ']/internal').ok).toBe(false);
    expect(validateSourceUrl('https://host.example.' + 'ts.net/docs').ok).toBe(false);

    const tokenSeg = ['ghp', '_'].join('') + 'a1b2c3d4e5'.repeat(4);
    expect(validateSourceUrl(`https://docs.example.com/p/${tokenSeg}`).ok).toBe(false);
    const redacted = redactUrlForError('https://alice:supersecret@docs.example.com/guide?token=abc');
    expect(redacted).not.toContain('supersecret');
    expect(redacted).not.toContain('token=abc');
    expect(redacted).toContain('docs.example.com');
  });

  test('enforces exact URL matching in Verified Primary Sources and rejects future dates', () => {
    const doc = sampleFullDoc().replace(
      'https://datatracker.ietf.org/doc/html/rfc3986)',
      'https://datatracker.ietf.org/doc/html/rfc3986-extra)',
    );
    const subRes = validateResearchDoc(doc, { expectedSkill: 'qr-code', nowDate: SAMPLE_DATE });
    expect(subRes.ok).toBe(false);
    expect(subRes.errors.some((e) => e.message.includes('exact link'))).toBe(true);

    const futureDoc = sampleFullDoc({ lastResearched: '2099-01-01' });
    const futRes = validateResearchDoc(futureDoc, { expectedSkill: 'qr-code', nowDate: SAMPLE_DATE });
    expect(futRes.ok).toBe(false);
    expect(futRes.errors.some((e) => e.message.includes('future'))).toBe(true);

    // Bidirectional: undeclared link appended to ## Verified Primary Sources must fail validation.
    const extraBodyLink = sampleFullDoc() + '- [Undeclared](https://example.org/undeclared) (official_docs)\n';
    const extraRes = validateResearchDoc(extraBodyLink, { expectedSkill: 'qr-code', nowDate: SAMPLE_DATE });
    expect(extraRes.ok).toBe(false);
    expect(extraRes.errors.some((e) => e.message.includes('not declared in frontmatter.sources'))).toBe(true);

    // Padded frontmatter URL must fail schema validation.
    const padded = sampleFullDoc().replace(
      '"https://datatracker.ietf.org/doc/html/rfc3986"',
      '"https://datatracker.ietf.org/doc/html/rfc3986 "',
    );
    const padRes = validateResearchDoc(padded, { expectedSkill: 'qr-code', nowDate: SAMPLE_DATE });
    expect(padRes.ok).toBe(false);
    expect(padRes.errors.some((e) => e.message.includes('leading or trailing whitespace'))).toBe(true);

    // Invalid tier value must never echo raw rejected value in validation messages.
    const secretTier = sampleFullDoc().replace('tier: full', 'tier: my-secret-marker-xyz');
    const secRes = validateResearchDoc(secretTier, { expectedSkill: 'qr-code', nowDate: SAMPLE_DATE });
    expect(secRes.ok).toBe(false);
    expect(JSON.stringify(secRes.errors)).not.toContain('my-secret-marker-xyz');
  });

  test('outbound scanner catches credentials, private contacts, private IPs, and sealed markers without echoing values', () => {
    const syntheticGhToken = ['ghp', '_'].join('') + 'a1b2c3d4e5'.repeat(4);
    const syntheticKeyHeader = ['-----BEGIN ', 'RSA ', 'PRIVATE KEY-----'].join('');
    const syntheticEmail = ['alice', 'corp-real-domain.io'].join('@');
    const syntheticHome = ['/Users/', 'jordan_real/docs'].join('');
    const syntheticPrivateIp = ['10', '42', '0', '9'].join('.');

    expect(scanOutboundText('Clean query for example.com and /home/user').ok).toBe(true);
    expect(scanOutboundText(`token ${syntheticGhToken}`).findings.map((f) => f.kind)).toContain('secret');
    expect(scanOutboundText(syntheticKeyHeader).findings.map((f) => f.kind)).toContain('secret');
    expect(scanOutboundText(`contact ${syntheticEmail}`).findings.map((f) => f.kind)).toContain('email');
    expect(scanOutboundText(`path ${syntheticHome}`).findings.map((f) => f.kind)).toContain('home-path');
    expect(scanOutboundText(`host ${syntheticPrivateIp}`).findings.map((f) => f.kind)).toContain('private-ip');
    expect(scanOutboundText('Inspect SEALED_HOLDOUT payload').findings.map((f) => f.kind)).toContain('sealed-data');
    // Embedded signed sharing URLs and private-host URLs in free-text queries must be caught.
    expect(
      scanOutboundText('Compare docs with https://storage.example.com/file?X-Amz-Signature=deadbeef').findings.map((f) => f.kind),
    ).toContain('signed-url');
    expect(
      scanOutboundText('Check https://share.example.com/doc?sig=opaque123').findings.map((f) => f.kind),
    ).toContain('signed-url');
  });

  test('buildExaSearchPayload omits publishedDate filters', () => {
    const payload = buildExaSearchPayload('browser automation guardrails', { maxResults: 5 });
    expect(payload.query).toBe('browser automation guardrails');
    expect(payload.numResults).toBe(5);
    expect('startPublishedDate' in payload).toBe(false);
    expect('endPublishedDate' in payload).toBe(false);
  });

  test('rejects broken frontmatter and duplicate keys cleanly', () => {
    expect(parseResearchFrontmatter('no frontmatter here').error).toBeTruthy();
    const dup = ['---', 'skill: a', 'skill: b', '---', ''].join('\n');
    expect(parseResearchFrontmatter(dup).error).toContain('duplicate');
  });
});
