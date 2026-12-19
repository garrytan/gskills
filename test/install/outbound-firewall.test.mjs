import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  checkParsedUrlSafety,
  hasOpaqueCapabilityUrl,
  isPrivateHostname,
  isPublicGskillsOrigin,
  isVerifiedPublicRelease,
  loadRedactionDenylist,
  MAX_URL_DECODE_PASSES,
  redactUrlForError,
  safeDecodeUrlComponent,
  scanOutboundText,
  scanProposalBytes,
  scanProposalFilename,
  scanProposalText,
  shannonEntropy,
  validateSourceUrl,
} from '../../lib/outbound-firewall.mjs';
import { checkBytes } from '../../lib/privacy-check.mjs';
import { testDir } from './helpers.mjs';

const mk = (...parts) => parts.join('');
const ip4 = (...octets) => octets.join('.');
const REPO_ROOT = path.resolve(import.meta.dir, '../..');

describe('outbound firewall: unmodified hoisted research/hygiene.mjs URL and SSRF checks', () => {
  test('classifies private, loopback, link-local, tailnet, and IPv6 hosts without DNS false positives', () => {
    for (const priv of [
      'localhost', 'foo.localhost', mk('printer', '.local'), mk('api', '.internal'), mk('box', '.ts.net'),
      ip4(0, 0, 0, 0), ip4(127, 0, 0, 1), ip4(10, 0, 0, 1), ip4(169, 254, 169, 254),
      ip4(192, 168, 1, 5), ip4(172, 16, 0, 1), ip4(100, 64, 0, 1),
      '::', '::1', '0:0:0:0:0:0:0:1', '::ffff:' + ip4(127, 0, 0, 1), '::ffff:7f00:1',
      '64:ff9b::' + ip4(10, 0, 0, 1), 'fc00::1', 'fd12:3456::1', 'fe80::1%eth0',
    ]) {
      expect(isPrivateHostname(priv), priv).toBe(true);
    }
    for (const pub of ['github.com', 'docs.github.com', 'fcc.gov', 'fda.gov', 'fed.us', ip4(8, 8, 8, 8), '2606:4700:4700::1111']) {
      expect(isPrivateHostname(pub), pub).toBe(false);
    }
  });

  test('enforces bounded percent-decoding, credential params, fragment params, nested URLs, and source URL validation', () => {
    let deep = '41';
    for (let i = 0; i < MAX_URL_DECODE_PASSES + 2; i += 1) deep = encodeURIComponent('%' + deep);
    expect(checkParsedUrlSafety(new URL('https://example.com/' + deep)).kind).toBe('excessive-url-encoding');
    expect(safeDecodeUrlComponent('%2541')).toBe('A');

    expect(checkParsedUrlSafety(new URL(mk('https://u', ':', 'p', '@example.com/x'))).kind).toBe('url-credentials');
    expect(checkParsedUrlSafety(new URL('https://example.com/dl?X-Amz-Signature=deadbeef')).kind).toBe('signed-url');
    expect(checkParsedUrlSafety(new URL('https://example.com/app#access_token=live9876543210')).kind).toBe('signed-url');
    expect(checkParsedUrlSafety(new URL('https://' + ip4(169, 254, 169, 254) + '/latest/meta-data')).kind).toBe('private-host-url');

    const nestedPrivate = scanOutboundText('See https://docs.example.com/go?next=' + encodeURIComponent('http://' + ip4(127, 0, 0, 1) + '/admin'));
    expect(nestedPrivate.ok).toBe(false);
    expect(nestedPrivate.findings.some((f) => f.kind === 'private-host-url')).toBe(true);

    expect(validateSourceUrl('https://docs.github.com/en/get-started').ok).toBe(true);
    expect(validateSourceUrl('ftp://docs.github.com/file').ok).toBe(false);
    expect(validateSourceUrl('https://' + ip4(127, 0, 0, 1) + '/internal').ok).toBe(false);
    expect(validateSourceUrl('https://example.com/a?token=abc1234567').ok).toBe(false);
  });

  test('redacts private hosts, queries, credentials, and opaque capability paths in error URLs', () => {
    expect(redactUrlForError('https://' + ip4(10, 0, 0, 5) + '/secret')).toBe('[redacted-url]');
    expect(redactUrlForError('not a url')).toBe('[malformed-url]');
    expect(redactUrlForError('https://github.com/garrytan/gskills?token=abc')).toBe('https://github.com/garrytan/gskills [redacted]');
    const opaque = mk('https://hooks.service.dev/t/', 'aB3dE6gH9jK2mN5pQ8rS1uV4wX7z');
    expect(redactUrlForError(opaque)).toBe('https://hooks.service.dev/[redacted]');
  });
});

describe('outbound firewall: shipped privacy-check composition and 5 grammar-free propose checks', () => {
  test('composes privacy-check.mjs secrets/PEM/paths/private-IPs with opaque capability URLs, hidden Unicode, and digest spoofs', () => {
    const tok = mk('gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8');
    expect(scanProposalText('Use ' + tok).ok).toBe(false);

    const pem = mk('-----BEGIN ', 'RSA PRIVATE KEY', '-----');
    expect(scanProposalText(pem).ok).toBe(false);

    const quotedSecret = mk('api_', 'key = "', 'live_9876543210abcdef', '"');
    expect(scanProposalText(quotedSecret).ok).toBe(false);
    expect(scanProposalBytes('SKILL.md', Buffer.from(quotedSecret, 'utf8')).ok).toBe(false);

    expect(scanProposalText('Visit https://' + mk('box.tail1234', '.ts.net') + '/api').findings.some((f) => f.kind === 'private-host-url')).toBe(true);
    expect(scanProposalText('See ' + ip4(10, 1, 2, 3)).findings.some((f) => f.kind === 'private-ip')).toBe(true);

    const capUrl = mk('https://files.vendor.dev/share/', 'k9P2mN7qR4tV8wX1yZ6bC3dF5gH0');
    expect(shannonEntropy('k9P2mN7qR4tV8wX1yZ6bC3dF5gH0')).toBeGreaterThanOrEqual(3.8);
    expect(hasOpaqueCapabilityUrl(new URL(capUrl))).toBe(true);
    expect(scanProposalText('Download ' + capUrl).findings.some((f) => f.kind === 'capability-url')).toBe(true);
    const nestedCap = 'https://proxy.vendor.dev/go?next=' + encodeURIComponent(capUrl);
    expect(scanProposalText(nestedCap).findings.some((f) => f.kind === 'capability-url')).toBe(true);
    expect(hasOpaqueCapabilityUrl(new URL('https://docs.vendor.dev/guides/how-to-configure-retry-backoff'))).toBe(false);

    expect(scanProposalText('Hidden\u202eoverride').findings.some((f) => f.kind === 'hidden-unicode')).toBe(true);
    expect(scanProposalText('<!-- gskills-proposal-digest: deadbeef -->').findings.some((f) => f.kind === 'digest-marker-spoof')).toBe(true);
    expect(scanProposalText('<!-- gskills-proposal-digest: deadbeef -->', { allowDigestMarker: true }).ok).toBe(true);
    expect(scanProposalFilename('refs/leak-' + tok + '.md').ok).toBe(false);
  });

  test('enforces strict 0600 denylist file permissions, symlink/UTF-8/NUL/size checks, NFKC normalization, and URL-decoded matches', () => {
    const dir = testDir('fw-denylist');
    const privDir = path.join(dir, 'private');
    expect(loadRedactionDenylist(dir)).toEqual({ ok: true, present: false, path: path.join(privDir, 'redaction-terms.txt'), terms: [] });

    fs.mkdirSync(privDir, { recursive: true, mode: 0o700 });
    const file = path.join(privDir, 'redaction-terms.txt');
    fs.writeFileSync(file, '# comment\nProject-Aurora\nAurora Team\n', { mode: 0o600 });
    const loaded = loadRedactionDenylist(dir);
    expect(loaded.ok).toBe(true);
    expect(loaded.terms).toEqual(['Project-Aurora', 'Aurora Team']);
    expect(scanProposalText('Mentioned project\u2010au\u00adrora in notes', { denylist: loaded.terms }).findings.some((f) => f.kind === 'user-denylist')).toBe(true);
    expect(scanProposalText('https://docs.vendor.dev/search?q=Aurora%20Team', { denylist: loaded.terms }).findings.some((f) => f.kind === 'user-denylist')).toBe(true);
    expect(scanProposalText('https://docs.vendor.dev/search?q=Aurora+Team', { denylist: loaded.terms }).findings.some((f) => f.kind === 'user-denylist')).toBe(true);

    fs.chmodSync(file, 0o644);
    expect(loadRedactionDenylist(dir).reason).toBe('denylist_permissions');

    fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, Buffer.from([0x61, 0x00, 0x62]), { mode: 0o600 });
    expect(loadRedactionDenylist(dir).reason).toBe('denylist_unreadable');

    fs.writeFileSync(file, Buffer.from([0xff, 0xfe]), { mode: 0o600 });
    expect(loadRedactionDenylist(dir).reason).toBe('denylist_unreadable');

    fs.writeFileSync(file, 'a'.repeat(260 * 1024), { mode: 0o600 });
    expect(loadRedactionDenylist(dir).reason).toBe('denylist_too_large');

    fs.unlinkSync(file);
    const target = path.join(dir, 'real.txt');
    fs.writeFileSync(target, 'secret\n', { mode: 0o600 });
    fs.symlinkSync(target, file);
    expect(loadRedactionDenylist(dir).reason).toBe('denylist_symlink');

    fs.unlinkSync(file);
    fs.mkdirSync(file, { mode: 0o700 });
    expect(loadRedactionDenylist(dir).reason).toBe('denylist_not_regular_file');
  });

  test('validates public garrytan/gskills origin and verified release receipts', () => {
    expect(isPublicGskillsOrigin('https://github.com/garrytan/gskills.git')).toBe(true);
    expect(isPublicGskillsOrigin(mk('git', '@github.com:garrytan/gskills.git'))).toBe(true);
    expect(isPublicGskillsOrigin(mk('ssh://git', '@github.com/garrytan/gskills.git'))).toBe(true);
    expect(isPublicGskillsOrigin('https://github.com/garrytan/gskills-dev.git')).toBe(false);
    expect(isPublicGskillsOrigin(mk('https://user', '@github.com/garrytan/gskills.git'))).toBe(false);
    expect(isPublicGskillsOrigin(mk('ssh://bob', '@github.com/garrytan/gskills.git'))).toBe(false);
    expect(isPublicGskillsOrigin('https://github.com/garrytan/gskills.git?x=1')).toBe(false);
    expect(isPublicGskillsOrigin('https://github.com:8443/garrytan/gskills.git')).toBe(false);
    expect(isVerifiedPublicRelease({ source: { origin: 'https://github.com/garrytan/gskills', manifest_origin: 'release', dirty: false } })).toBe(true);
    expect(isVerifiedPublicRelease({ source: { origin: 'https://github.com/garrytan/gskills', manifest_origin: 'release', dirty: true } })).toBe(false);
    expect(isVerifiedPublicRelease({ source: { origin: 'https://github.com/garrytan/gskills', manifest_origin: 'working-tree', dirty: false } })).toBe(false);
  });

  test('adds zero extra false positives beyond shipped privacy-check/hygiene across all shipped non-eval text files in skills/ and stays O(N) on 100KB inputs', () => {
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    const files = walk(path.join(REPO_ROOT, 'skills')).filter((f) => !f.includes(path.sep + 'evals' + path.sep));
    const extraFps = [];
    let checked = 0;
    for (const f of files) {
      const buf = fs.readFileSync(f);
      if (buf.includes(0)) continue;
      checked += 1;
      const rel = path.relative(REPO_ROOT, f);
      const baseKeys = new Set(checkBytes(rel, buf).map((h) => h.line + ':' + h.kind));
      buf.toString('utf8').split('\n').forEach((ln, idx) => {
        for (const m of ln.matchAll(/https?:\/\/[^\s<>"'\x60)}\]\[,;]+/gi)) {
          try { const r = checkParsedUrlSafety(new URL(m[0].replace(/^((?:https?|wss?):\/\/[^/?#:@]+):\$\{[^/?#]+/i, '$1'))); if (!r.ok) baseKeys.add((idx + 1) + ':' + r.kind); } catch {}
        }
      });
      const extra = scanProposalBytes(rel, buf).findings.filter((h) => !baseKeys.has(h.line + ':' + h.kind));
      if (extra.length) extraFps.push({ file: rel, findings: extra });
    }
    expect(checked).toBeGreaterThan(500);
    expect(extraFps).toEqual([]);

    const start = performance.now();
    const adv = [
      'a'.repeat(100_000),
      'a.b.'.repeat(25_000) + 'local',
      'postgres://' + ':'.repeat(25_000),
      'https://example.com/' + ').'.repeat(25_000),
      'https://example.com/' + '%25'.repeat(5_000),
    ].join('\n');
    scanProposalText(adv);
    // gstack-timing-ok: verifies O(N) non-quadratic runtime bound on 100KB inputs
    expect(performance.now() - start).toBeLessThan(1000);
  });

  test('Pass 1 regressions: IPv6 URLs, trailing FQDN dots, public ::ffff:, non-HTTP DSNs, ws(s), delimiters, 2-hop URLs, fragment keys, C1/bidi parity, and leading BOM filenames', () => {
    const pubV6 = '[2606:4700:4700::1111]';
    const liveSecret = mk('Live', 'Pass987654321!');
    const capTok = mk('k9P2mN7qR4tV8wX1yZ6bC3dF5gH0');

    // Public vs private ::ffff: IPv4-mapped IPv6
    expect(isPrivateHostname('::ffff:' + ip4(8, 8, 8, 8))).toBe(false);
    expect(isPrivateHostname('::ffff:0808:0808')).toBe(false);
    expect(validateSourceUrl('https://[::ffff:' + ip4(8, 8, 8, 8) + ']/doc').ok).toBe(true);
    expect(isPrivateHostname('::ffff:' + ip4(127, 0, 0, 1))).toBe(true);
    expect(isPrivateHostname('::ffff:7f00:1')).toBe(true);

    // Trailing FQDN dots
    for (const u of [
      'https://localhost./admin',
      'https://' + mk('api', '.internal.') + '/v1',
      'https://' + mk('box.tail99b', '.ts.net.') + '/api',
      'https://' + mk('printer', '.local.') + '/jobs',
    ]) {
      expect(isPrivateHostname(new URL(u).hostname), u).toBe(true);
      expect(validateSourceUrl(u).ok, u).toBe(false);
      expect(scanProposalText(u).ok, u).toBe(false);
    }

    // IPv6 literal URLs, bracketed REST queries, pipes, braces, adjacent links, comma/semicolon lists, ws(s)://, 2-hop nested URLs, semicolon queries, non-HTTP DSNs, Bearer, bare tailnet/internal, fragment capability keys
    for (const bad of [
      'Visit http://[::1]/admin',
      'Visit https://[fd00::1]/internal',
      'Visit https://[::ffff:' + ip4(169, 254, 169, 254) + ']/latest/meta-data',
      'Visit https://alice:' + liveSecret + '@' + pubV6 + '/api',
      'Visit https://' + pubV6 + '/dl?X-Amz-Signature=deadbeef',
      'Visit https://' + pubV6 + '/share/' + capTok,
      '|https://' + mk('api', '.internal') + '|',
      '{url: https://' + mk('api', '.internal') + '}',
      '[a](https://' + mk('api', '.internal') + ')[b](https://example.com)',
      'https://example.com,https://' + mk('api', '.internal') + '/v1',
      'https://example.com;https://' + mk('api', '.internal') + '/v1',
      'https://api.acme-corp.org/v1/items?filter[status]=open&X-Amz-Signature=deadbeef',
      'https://api.acme-corp.org/v1/items?filter[user]=alice%40corp-example.io',
      'ws://' + ip4(127, 0, 0, 1) + ':18789/gateway',
      'wss://' + mk('box.tail99b', '.ts.net') + '/gateway',
      'wss://gateway.acme-corp.org/ws?token=shortsecret',
      'https://example.com/go?u=https://docs.acme-corp.org/auth?next=http://localhost/admin',
      'https://example.com/go?u=' + encodeURIComponent('https://docs.acme-corp.org/auth?next=' + encodeURIComponent('https://cdn.acme-corp.org/dl?X-Amz-Signature=deadbeef')),
      'https://api.vendor.dev/v1?a=1;token=shortsecret',
      'https://api.vendor.dev/v1?auth_token=' + liveSecret,
      mk('postgresql+asyncpg://admin:', liveSecret, '@', ip4(203, 0, 113, 10), ':5432/prod'),
      mk('redis://:', liveSecret, '@', ip4(198, 51, 100, 5), ':6379/0'),
      'Authorization: Bearer ' + capTok,
      'Host ' + mk('box.tail1234', '.ts.net') + ' online',
      'https://app.acme-corp.io/share#' + capTok,
      'Arabic mark \u061C here',
      'C1 CSI \u009B here',
    ]) {
      expect(scanProposalText(bad).ok, bad).toBe(false);
    }

    // Allowed benign controls
    expect(validateSourceUrl('https://' + pubV6 + '/users/alice%40corp-example.io').ok).toBe(false);
    expect(scanProposalText(mk('ssh://git', '@example.com/repo.git')).ok).toBe(true);
    expect(scanProposalText('postgres://user:<password>@docs.example.com/db').ok).toBe(true);
    expect(scanProposalText('See (https://en.wikipedia.org/wiki/Foo_(bar)).').ok).toBe(true);
    expect(scanProposalFilename('\uFEFFnotes.md').ok).toBe(false);
    // >64 benign URLs on one line never disable scanning of URL #71
    const manyUrls = Array.from({ length: 70 }, (_, i) => 'https://example.com/p/' + i).join(' ') + ' http://localhost/admin';
    expect(scanProposalText(manyUrls).ok).toBe(false);

    // Pass 2 regressions: Markdown reference links, bold/strikethrough URLs, glued secondary URLs, case-insensitive/padded Bearer, and semicolon query capability tokens
    for (const s of [
      '[http://localhost][1]',
      '[http://' + ip4(127, 0, 0, 1) + ':8080][local]',
      '[http://' + ip4(169, 254, 169, 254) + '][imds]',
      '[http://[::1]:8080][dev]',
      '[http://[::1]][dev]',
      '**http://' + ip4(127, 0, 0, 1) + ':8080**',
      '~~http://localhost~~',
      '[https://example.com:443][https://api.vendor.dev/dl?X-Amz-Signature=deadbeef]',
      '(https://example.com),(http://localhost/admin)',
      'a=https://example.com&b=http://' + ip4(127, 0, 0, 1) + '/admin',
      'a=http://' + ip4(127, 0, 0, 1) + '&b=https://example.com',
      'a=http://[::1]&b=https://example.com',
      'a=http://[::1]:8080&b=https://example.com',
      'Authorization: bearer ' + capTok,
      'Authorization: BEARER ' + capTok,
      'Authorization: Bearer ' + mk('dXNlcjpwYXNz', 'MTIzNDU='),
      'https://proxy.vendor.dev/go?a=foo+bar;k=' + capTok,
    ]) {
      expect(scanProposalText(s).ok, s).toBe(false);
    }

    // Adversarial repeated glued schemes stay strictly O(N)
    const t0 = performance.now();
    scanProposalText('https://example.com/a/'.repeat(5_000));
    // gstack-timing-ok: verifies O(N) non-quadratic bound on 5000 glued schemes
    expect(performance.now() - t0).toBeLessThan(1000);

    // Pass 3 regressions: underscore hostnames, pipe/brace URLs, glued (/[ / = host suffixes, RFC 6874 IPv6 zone-IDs,
    // valueless/key query capability tokens, SIIT/6to4/deprecated IPv6, and dotted .internal.* false-positive guard
    const privImds = ip4(169, 254, 169, 254);
    const privLoop = ip4(127, 0, 0, 1);
    const fakeMail = ['alice', 'corp-example.io'].join('@');
    for (const s of [
      'https://' + 'my_service' + '.' + 'local/admin',
      'https://dev_box.localhost:8080/secret',
      'https://my_bucket.s3.amazonaws.com/private.pdf?X-Amz-Signature=deadbeef1234567890&X-Amz-Credential=AKIA',
      'https://team_docs.vendor.dev/s/' + capTok,
      'wss://rt_prod.vendor.dev/s/' + capTok,
      'https://alice_admin@my_host.vendor.dev/secret',
      'https://alice_bob@' + privLoop + ',foo',
      'http://dev.' + 'local[1]',
      'http://localhost[1]',
      'http://' + privLoop + '(local)',
      'http://' + privImds + '(imds)',
      'http://localhost:8080(dev)',
      'http://[::1](local)',
      'http://[::1][1]',
      'http://[::1]:8080(dev)',
      'http://' + privLoop + '=foo',
      'http://[::1]=foo',
      'http://[fe80::1%25eth0]/',
      'https://api.vendor.dev/v1?fields=id|name&X-Amz-Signature=deadbeef',
      'https://api.vendor.dev/v1?query={job=api}&api_key=live9876543210',
      'https://api.vendor.dev/share/a|b/' + capTok,
      '|https://api.vendor.dev/s/' + capTok + '|next|',
      '[a](https://api.vendor.dev/path?q=' + capTok + ')(https://example.com)',
      'https://api.vendor.dev/v1?fields=id|name&email=' + encodeURIComponent(fakeMail),
      'https://api.vendor.dev/v1?fields=id|name&next=' + encodeURIComponent('http://' + privLoop + '/admin'),
      'https://hooks.vendor.dev/run?' + capTok,
      'https://hooks.vendor.dev/run?' + capTok + '=1',
      'http://[::ffff:0:' + privLoop + ']/',
      'http://[::ffff:0:' + privImds + ']/',
      'http://[::' + privLoop + ']/',
      'http://[2002:7f00:0001::1]/',
      'http://[fec0::1]/',
      'http://[ff02::1]/',
    ]) {
      expect(scanProposalText(s).ok, s).toBe(false);
    }
    expect(scanProposalText('https://app_v2.vendor.dev/doc?q=%61%63%6d%65%2d%73%65%63%72%65%74', { denylist: ['acme-secret'] }).ok).toBe(false);
    expect(validateSourceUrl('https://proxy_1.vendor.dev/r?u=' + encodeURIComponent('https://' + privImds + '/latest')).ok).toBe(false);
    expect(validateSourceUrl('https://api.vendor.dev/v1?fields=id|name&next=' + encodeURIComponent('http://' + privLoop + '/admin')).ok).toBe(false);
    expect(validateSourceUrl('https://api.vendor.dev/v1?fields=id|name&email=' + encodeURIComponent(fakeMail)).ok).toBe(false);
    expect(isPrivateHostname('0:0:0:0:0:ffff:' + privLoop)).toBe(true);
    expect(isPrivateHostname('0:0:0:0:0:ffff:7f00:1')).toBe(true);
    expect(isPrivateHostname('2002:0808:0808::1')).toBe(false);
    expect(isPrivateHostname('::ffff:0:' + ip4(8, 8, 8, 8))).toBe(false);
    expect(scanProposalText('https://localhost_guide.example.com/page').ok).toBe(true);
    expect(scanProposalText('See pkg.' + 'internal.js and sun.misc.' + 'internal.Unsafe for details.').ok).toBe(true);
    expect(scanProposalText('Connect to app.' + 'corp.' + 'internal.').ok).toBe(false);

    // Pass 4 regressions: RFC 5952 compressed 6to4, ::0.0.0.x, numeric IPv6 normalization, base64 +/== query/fragment capability tokens,
    // percent-encoded hostnames, .internal_* identifiers, seenRaw dedup on comma-joined URLs, and whitespace-padded query keys
    const b64Plus = mk('aB3cD4eF5gH6', '+iJ7kL8mN9oP0qR1sT2u');
    const b64Pad = mk('k9X2mPq7R4vN', '8wL3zB6cFw==');
    for (const u of [
      'http://[2002:7f00::1]/',
      'http://[2002:a00::1]/',
      'http://[2002:c0a8::1]/',
      'http://[2002:a9fe::1]/',
      'http://[2002:ac10::1]/',
      'http://[2002:6440::1]/',
      'http://[2002::1]/',
      'http://[::' + ip4(0, 0, 0, 2) + ']/',
      'http://[::' + ip4(0, 0, 127, 1) + ']/',
      'http://[::ffff:' + privLoop + ']/',
      'http://[fe80::1%25eth0]/',
      'https://hooks.vendor.dev/trigger?invite=' + b64Plus,
      'https://hooks.vendor.dev/trigger?invite=' + b64Pad,
      'https://hooks.vendor.dev/trigger?' + b64Pad,
      'https://hooks.vendor.dev/trigger#' + b64Pad,
      'https://hooks.vendor.dev/trigger#invite=' + b64Pad,
      'https://hooks.vendor.dev/trigger?%20token=live9876543210',
      'https://hooks.vendor.dev/trigger?+token=live9876543210',
      Array.from({ length: 22 }, (_, i) => 'https://example.com/p' + i).join(',') + ',http://' + privLoop + ':8080/admin',
    ]) {
      expect(scanProposalText(u).ok, u).toBe(false);
    }
    for (const u of ['http://[2002:7f00::1]/', 'http://[2002::1]/', 'http://[::' + ip4(0, 0, 0, 2) + ']/', 'http://[::' + ip4(0, 0, 127, 1) + ']/']) {
      expect(validateSourceUrl(u).ok, u).toBe(false);
      expect(redactUrlForError(u), u).toBe('[redacted-url]');
    }
    expect(isPrivateHostname('2002:0808::1')).toBe(false);
    expect(isPrivateHostname('2002:' + privLoop + '::1')).toBe(false);
    expect(isPrivateHostname('not:an:ipv6')).toBe(false);
    expect(isPrivateHostname('fe80::1%25eth0')).toBe(true);
    expect(scanProposalText('https://%61%63%6d%65-corp.com/docs', { denylist: ['acme-corp'] }).ok).toBe(false);
    expect(scanOutboundText('https://' + ['%67%68%70', 'abcdefghijklmnopqrstuvwxyz123456'].join('_') + '.com/').ok).toBe(false);
    expect(scanProposalText('Check self.' + 'internal_id and egress.' + 'internal_network.').ok).toBe(true);

    // Pass 5 regressions: secret dotfiles/filenames, unquoted .env secrets, Stripe/AWS/GCP shapes, Basic auth, and fragment base64 slashes
    for (const badFile of [
      '.env', '.env.local', 'sub/.env.production', 'server.pem', 'tls.key', 'cert.p12', 'client.pfx',
      'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'credentials.json', 'gcp-credentials.json', '.netrc', '.npmrc', '.pypirc',
    ]) {
      expect(scanProposalFilename(badFile).ok, badFile).toBe(false);
    }
    for (const okFile of ['SKILL.md', 'references/credentials-guide.md', 'references/environment.md']) {
      expect(scanProposalFilename(okFile).ok, okFile).toBe(true);
    }
    const synStripe = mk('sk', '_live_') + mk('AbCdEfGhIj', 'KlMnOpQrStUvWx');
    const synRk = mk('rk', '_live_') + mk('AbCdEf1234', 'GhIjKlMnOpQrSt');
    const synEnvPass = mk('Xy7p9kLm', '2nQr4sTv');
    const synAwsSec = mk('wJalrXUtnFEMI/K7MDENG/', 'bPxRfiCYz9AbCdEfGh');
    const synGcpId = mk('a1b2c3d4e5f60718', '293a4b5c6d7e8f90');
    const synBasic = Buffer.from(mk('alice', ':') + mk('S3cretP@ss', '99')).toString('base64');
    const b64Slash = mk('aB3cD4eF5gH6/', 'iJ7kL8mN9oP0qR1sT2u');
    for (const badLine of [
      'DATABASE_PASSWORD=' + synEnvPass,
      'STRIPE_KEY=' + synStripe,
      'key=' + synRk,
      'AWS_SECRET_ACCESS_KEY=' + synAwsSec,
      '"private_key_id": "' + synGcpId + '"',
      'Authorization: Basic ' + synBasic,
      'https://hooks.vendor.dev/trigger#' + b64Slash,
      'https://hooks.vendor.dev/trigger#invite=' + encodeURIComponent(b64Slash),
    ]) {
      expect(scanProposalText(badLine).ok, badLine).toBe(false);
    }
    for (const okLine of [
      'DATABASE_PASSWORD=<your-password>',
      'API_KEY=$MY_API_KEY',
      'const token = crypto.randomBytes(24).toString("hex");',
      'Authorization: Basic ' + Buffer.from('user:pass').toString('base64'),
      'Authorization: Basic ' + Buffer.from('your_api_key:').toString('base64'),
      'Authorization: Token your_example_token',
      'https://example.com/search?q=foo%26bar&page=2',
      'https://example.com:' + '$' + '{PORT}/docs',
      mk('Set-', 'Cookie: ') + 'pref=dark; Expires=Thu, 01 Jan 2026 00:00:00 GMT; Path=/',
    ]) {
      expect(scanProposalText(okLine).ok, okLine).toBe(true);
    }

    // Pass 6 regressions: RFC 7617 single-sided/JSON/newline/base64url Basic auth, Token|ApiKey headers, SECRET_KEY/AUTH_KEY, hyphenated headers/CLI flags, encoded query delimiters, and encoded fragment/query capability delimiters
    const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
    const synHdrTok = mk('AbCdEf', '12a34b56c78d90');
    const synWh = mk('whsec', '_') + mk('AbCdEf1234', '567890GhIj');
    for (const badLine of [
      'Authorization: Basic ' + b64(synStripe + ':'),
      'Authorization: Basic ' + b64(':' + mk('pat_', 'AbCdEf1234567890')),
      '{"Authorization": "Basic ' + synBasic + '"}',
      'headers["Authorization"] = "Basic ' + synBasic + '"',
      'Authorization: Basic ' + b64(mk('alice', ':') + mk('S3cretP@ss', '99') + '\n'),
      'Authorization: Basic ' + b64(mk('prod_user', ':') + mk('password_live_', '9876')),
      'Authorization: Basic ' + b64(mk('alice', ':') + mk('S3cret+P/ss', '99')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
      'Authorization: Token ' + synHdrTok,
      '{"Authorization": "ApiKey ' + synHdrTok + '"}',
      'curl -H "X-API-Key: ' + synHdrTok + '" https://api.example.com',
      'PRIVATE-TOKEN: ' + synHdrTok,
      'X-Auth-Token: ' + synHdrTok,
      'mytool --api-key=' + synHdrTok,
      'mytool --token=' + synHdrTok,
      'access-token: ' + synHdrTok,
      'prod-db-password: ' + synHdrTok,
      'SECRET_KEY=' + synHdrTok,
      'STRIPE_SECRET_KEY=' + synWh,
      'AWS_SECRET_KEY=' + synHdrTok,
      'JWT_SECRET_KEY=' + synHdrTok,
      'AUTH_KEY=' + synHdrTok,
      'https://api.vendor.dev/cb?access_token%3D' + mk('secret', '123'),
      'https://api.vendor.dev/cb?a=1%26x-amz-signature=deadbeef',
      'https://app.vendor.dev/p#example%2F' + capTok,
      'https://app.vendor.dev/p#k%3Dexample%26s%3D' + capTok,
      'https://app.vendor.dev/p?k%3Dexample%26s%3D' + capTok,
      'https://app.vendor.dev/p?next=example%2F' + capTok,
    ]) {
      expect(scanProposalText(badLine).ok, badLine).toBe(false);
    }
    expect(validateSourceUrl('https://api.vendor.dev/cb?access_token%3D' + mk('secret', '123')).ok).toBe(false);
    expect(validateSourceUrl('https://api.vendor.dev/cb?a=1%26x-amz-signature=deadbeef').ok).toBe(false);

    // Pass 7 regressions: case-sensitive Token/ApiKey allowlist, Authorization: Bearer precedence, decoded pathname capability splits, and relative redirect ?-split
    for (const badLine of [
      'Authorization: Token ' + mk('Live_', 'AbCdEfGhIjKlMnOpQr'),
      'Authorization: ApiKey ' + mk('Prod-', 'AbCdEfGhIjKlMnOpQr'),
      'Authorization: ApiKey ' + mk('PROD_', 'SECRET_TOKEN'),
      'Authorization: Bearer ' + mk('AbCd1234', 'EfGh5678'),
      'https://firebasestorage.googleapis.com/v0/b/myproj/o/' + capTok + '%2Fmy%20report.pdf',
      'https://hooks.vendor.dev/share/example%2F' + capTok,
      'https://files.vendor.dev/open/Shared%20Folder%2F' + capTok,
      'https://app.vendor.dev/login?next=/cb?k=' + capTok,
      'https://app.vendor.dev/login?next=%2Fdl%3Fx-amz-signature%3Ddeadbeef',
    ]) {
      expect(scanProposalText(badLine).ok, badLine).toBe(false);
    }
    expect(validateSourceUrl('https://app.vendor.dev/login?next=%2Fdl%3Fx-amz-signature%3Ddeadbeef').ok).toBe(false);
    expect(validateSourceUrl('https://app.vendor.dev/login?next=/cb?token=live12345').ok).toBe(false);
    expect(validateSourceUrl('https://docs.vendor.dev/search?q=why%3Ftoken').ok).toBe(true);
    expect(redactUrlForError('https://firebasestorage.googleapis.com/v0/b/myproj/o/' + capTok + '%2Fmy%20report.pdf')).toBe('https://firebasestorage.googleapis.com/[redacted]');

    // Pass 8 regressions: fail-closed URL budget/nesting cap, quoted #/;/, & backtick secrets, and multi-pair Cookie/Set-Cookie headers
    const q33 = 'https://example.com/r?' + Array.from({ length: 33 }, (_, i) => 'u' + i + '=https://example.org/' + i).join('&') + '&real=http://' + privLoop + '/admin';
    const d5 = 'https://a.example.com?u=https://b.example.com?u=https://c.example.com?u=https://d.example.com?u=https://e.example.com?u=http://' + privLoop + '/admin';
    for (const badLine of [
      Array.from({ length: 35 }, (_, i) => 'https://example.com/p' + i).join(',') + ',http://' + privLoop + '/admin',
      q33,
      d5,
      'DB_PASSWORD="' + mk('my#Secret', 'Pass99') + '"',
      'API_KEY="' + mk('ab;cd', '12a34b56c78dEF') + '"',
      'WEBHOOK_SECRET="' + mk('v1,', synHdrTok) + '"',
      "WEBHOOK_SECRET='" + mk('v1,', synHdrTok) + "'",
      'const API_KEY = `' + synHdrTok + '`;',
      'Authorization: `Basic ' + synBasic + '`',
      'Authorization: Basic ' + b64(mk('alice', ':') + mk('p\u00e4ssw\u00f6rd', '987')),
      'Authorization: Basic ' + b64(mk('\u65e5\u672c\u8a9e', ':') + mk('\u30d1\u30b9\u30ef\u30fc\u30c9', '123')),
      'Authorization: Basic ' + Buffer.from(mk('alice', ':') + mk('p\xe4ss', '987'), 'latin1').toString('base64'),
      'Authorization: Basic ' + b64(mk('alice', ':') + mk('pa\tss', '987')),
      'Authorization: Basic ' + Buffer.from(mk('alice', ':') + mk('pa\x93ss', '987'), 'latin1').toString('base64'),
      'Authorization: `Bearer ' + mk('AbCd1234', 'EfGh5678') + '`',
      'Cookie: session_id=' + synHdrTok,
      'Cookie: id=42; connect.sid=s%3A' + synHdrTok,
      'curl -H "Cookie: a=1" -H "Cookie: sid=' + synHdrTok + '" https://api.example.com',
      'Cookie: a=1; session="' + synHdrTok + '"',
      mk('Set-', 'Cookie: ') + 'theme=dark; Path=/, sid=' + synHdrTok + '; Path=/; HttpOnly',
      mk('Set-', 'Cookie: ') + 'theme=dark; Path=/, ' + mk('Set-', 'Cookie: ') + 'sid=' + synHdrTok + '; Path=/',
      'const cookie = req.headers.cookie; headers.' + mk('Coo', 'kie') + ' = "sid=' + synHdrTok + '";',
      'curl -H ' + mk('Coo', 'kie:') + 'a=1 -H ' + mk('Coo', 'kie:') + 'sid=' + synHdrTok + ' https://api.example.com',
      mk('Coo', 'kie: ') + 'cookie=' + synHdrTok,
      mk('Coo', 'kie: ') + 'session-cookie=' + synHdrTok,
      mk('Coo', 'kie: ') + 'cookie="' + synHdrTok + '"',
      mk('Coo', 'kie: ') + 'cookie="' + synHdrTok + '=="',
      'http://' + mk('my-nas', '.local') + ':' + '$' + '{PORT}/dashboard',
      'https://[fd00::1]:' + '$' + '{PORT}/api',
      'https://[fe80::1%25eth0]:' + '$' + '{PORT}/api',
      'https://api.mycorp.com:' + '$' + '{PORT}/dl?X-Amz-Signature=' + synHdrTok,
      'https://api.mycorp.com:{port}/files/' + mk('AbCdEfGhIjKl', 'MnOpQrStUvWx1234'),
      'https://api.mycorp.com:99999/cb#access_token=' + synHdrTok,
      'https://' + ip4(127, 0, 0, 1) + ':8080:ECONNREFUSED',
      'Set-Cookie: sid=' + synHdrTok + '; Path=/; HttpOnly; Secure',
    ]) {
      expect(scanProposalText(badLine).ok, badLine).toBe(false);
    }
    expect(validateSourceUrl(q33).ok).toBe(false);
    expect(validateSourceUrl(d5).ok).toBe(false);
    for (const okLine of [
      mk('Set-Cook', 'ie: theme=dark; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Domain=docs.example.com; SameSite=Strict'),
      mk('Cookie: id=42; session_', 'id=example_session_123'),
      'const API_KEY = `${process.env.API_KEY}`;',
      'const API_KEY = "Enter your API key here";',
    ]) {
      expect(scanProposalText(okLine).ok, okLine).toBe(true);
    }

    // Symlinked private/ directory fails closed
    const dir = testDir('fw-priv-sym');
    const target = testDir('fw-priv-tgt');
    fs.symlinkSync(target, path.join(dir, 'private'));
    expect(loadRedactionDenylist(dir).reason).toBe('denylist_symlink');
  });
});
