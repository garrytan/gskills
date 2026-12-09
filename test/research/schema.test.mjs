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

  test('rejects broken frontmatter and duplicate keys cleanly (top-level and source YAML mappings)', () => {
    expect(parseResearchFrontmatter('no frontmatter here').error).toBeTruthy();
    const dup = ['---', 'skill: a', 'skill: b', '---', ''].join('\n');
    expect(parseResearchFrontmatter(dup).error).toContain('duplicate');

    // Duplicate key in inline flow source mapping must be rejected.
    const dupInlineFlow = [
      '---',
      'skill: qr-code',
      'tier: pointer',
      'last_researched: 2026-12-07',
      'refresh_cadence_days: 180',
      'research_scope: "QR docs"',
      'sources:',
      '  - { url: "https://www.qrcode.com/en/about/standards.html", url: "https://docs.python.org/3/", title: "QR", checked_at: "2026-12-07", license_class: "official_docs" }',
      '---',
      '',
      '## Verified Primary Sources',
      '- [QR](https://docs.python.org/3/)',
      '',
    ].join('\n');
    const inlineParsed = parseResearchFrontmatter(dupInlineFlow);
    expect(inlineParsed.error).toContain('duplicate');
    const inlineValidated = validateResearchDoc(dupInlineFlow, { expectedSkill: 'qr-code', nowDate: SAMPLE_DATE });
    expect(inlineValidated.ok).toBe(false);
    expect(inlineValidated.errors[0].message).toContain('duplicate');

    // Duplicate key in multi-line block source mapping (both matching the - line key and sibling indented keys).
    const dupBlockFirst = [
      '---',
      'skill: qr-code',
      'tier: pointer',
      'last_researched: 2026-12-07',
      'refresh_cadence_days: 180',
      'research_scope: "QR docs"',
      'sources:',
      '  - url: "https://www.qrcode.com/en/about/standards.html"',
      '    url: "https://docs.python.org/3/"',
      '    title: "QR"',
      '    checked_at: "2026-12-07"',
      '    license_class: "official_docs"',
      '---',
      '',
      '## Verified Primary Sources',
      '- [QR](https://docs.python.org/3/)',
      '',
    ].join('\n');
    expect(parseResearchFrontmatter(dupBlockFirst).error).toContain('duplicate');

    const dupBlockSibling = [
      '---',
      'skill: qr-code',
      'tier: pointer',
      'last_researched: 2026-12-07',
      'refresh_cadence_days: 180',
      'research_scope: "QR docs"',
      'sources:',
      '  - url: "https://www.qrcode.com/en/about/standards.html"',
      '    title: "QR"',
      '    checked_at: "2026-12-07"',
      '    license_class: "non_permissive"',
      '    license_class: "official_docs"',
      '---',
      '',
      '## Verified Primary Sources',
      '- [QR](https://www.qrcode.com/en/about/standards.html)',
      '',
    ].join('\n');
    expect(parseResearchFrontmatter(dupBlockSibling).error).toContain('duplicate');
    expect(validateResearchDoc(dupBlockSibling, { expectedSkill: 'qr-code', nowDate: SAMPLE_DATE }).ok).toBe(false);
  });

  test('rejects credential-bearing URL fragments while preserving ordinary docs anchors', () => {
    // Ordinary documentation anchors must remain valid.
    for (const cleanUrl of [
      'https://docs.python.org/3/library/os.html#installation',
      'https://docs.python.org/3/library/token.html#token',
      'https://docs.github.com/en/authentication#api-key-rotation',
      'https://docs.example.com/guide#tab=python&lang=en',
      'https://docs.example.com/guide#:~:text=overview',
      'https://docs.example.com/guide#L10-L25',
    ]) {
      expect(validateSourceUrl(cleanUrl).ok).toBe(true);
      expect(scanOutboundText(`See ${cleanUrl}`).ok).toBe(true);
    }

    // Credential-bearing fragments (standard, hash-router, and percent-encoded) must be rejected.
    for (const badFragUrl of [
      'https://docs.example.com/callback#access_token=abc123def',
      'https://docs.example.com/callback#token=secretval',
      'https://docs.example.com/callback#api_key=key123',
      'https://docs.example.com/callback#id_token=opaque123',
      'https://docs.example.com/app#/callback?access_token=xyz123',
      'https://docs.example.com/callback#foo=1&secret=hidden',
      'https://docs.example.com/callback#access_token%3Dencoded123',
    ]) {
      expect(validateSourceUrl(badFragUrl).ok).toBe(false);
      expect(scanOutboundText(`Inspect ${badFragUrl}`).findings.map((f) => f.kind)).toContain('signed-url');
    }
  });

  test('scans percent-decoded URL path, query, and fragment values with safe malformed-escape fallback', () => {
    const encodedEmail = ['alice', 'corp-real.io'].join('%40');
    const doubleEncodedEmail = ['alice', 'corp-real.io'].join('%2540');
    const encodedHome = ['%2FUsers%2F', 'jordan_real%2Fnotes'].join('');
    const encodedPrivateNested = 'https%3A%2F%2F127.0.0.1%2Fadmin';

    // Query, double-encoded query, path, fragment, nested URL, and malformed-escape-adjacent secrets are all refused.
    const emailQueryUrl = `https://docs.python.org/3/search.html?q=${encodedEmail}`;
    expect(validateSourceUrl(emailQueryUrl).ok).toBe(false);
    expect(scanOutboundText(`search ${emailQueryUrl}`).findings.map((f) => f.kind)).toContain('email');

    const doubleEncodedUrl = `https://docs.python.org/3/search.html?q=${doubleEncodedEmail}`;
    expect(validateSourceUrl(doubleEncodedUrl).ok).toBe(false);
    expect(scanOutboundText(doubleEncodedUrl).findings.map((f) => f.kind)).toContain('email');

    const pathEncodedUrl = `https://docs.python.org/3/files/${encodedHome}`;
    expect(validateSourceUrl(pathEncodedUrl).ok).toBe(false);
    expect(scanOutboundText(pathEncodedUrl).findings.map((f) => f.kind)).toContain('home-path');

    const fragEncodedUrl = `https://docs.python.org/3/guide#contact=${encodedEmail}`;
    expect(validateSourceUrl(fragEncodedUrl).ok).toBe(false);
    expect(scanOutboundText(fragEncodedUrl).findings.map((f) => f.kind)).toContain('email');

    const nestedPrivateUrl = `https://docs.python.org/3/redirect?next=${encodedPrivateNested}`;
    expect(validateSourceUrl(nestedPrivateUrl).ok).toBe(false);
    expect(scanOutboundText(nestedPrivateUrl).findings.map((f) => f.kind)).toContain('private-host-url');

    // Malformed percent escape (%ZZ or truncated UTF-8 %E0%A4%A) must not crash or blind detection of adjacent secrets.
    const malformedWithSecret = `https://docs.python.org/3/search.html?bad=%ZZ&trunc=%E0%A4%A&q=${encodedEmail}`;
    expect(validateSourceUrl(malformedWithSecret).ok).toBe(false);
    expect(scanOutboundText(malformedWithSecret).findings.map((f) => f.kind)).toContain('email');

    // Clean percent-encoded URLs and benign malformed escapes without secrets still pass.
    expect(validateSourceUrl('https://docs.python.org/3/search.html?q=hello%20world').ok).toBe(true);
    expect(validateSourceUrl('https://docs.python.org/3/search.html?q=alice%40example.com').ok).toBe(true);
    expect(validateSourceUrl('https://docs.python.org/3/search.html?raw=%ZZ').ok).toBe(true);

    // redactUrlForError must redact percent-encoded sensitive path segments too.
    const redactedPath = redactUrlForError(`https://docs.python.org/users/${encodedEmail}`);
    expect(redactedPath).toBe('https://docs.python.org/[redacted]');
    expect(redactedPath).not.toContain('alice');
    expect(redactedPath).not.toContain('corp-real');
  });
});
