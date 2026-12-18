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
      const baseKeys = new Set([
        ...checkBytes(rel, buf).map((h) => h.line + ':' + h.kind),
        ...scanOutboundText(buf.toString('utf8')).findings.map((h) => h.line + ':' + h.kind),
      ]);
      const extra = scanProposalBytes(rel, buf).findings.filter((h) => !baseKeys.has(h.line + ':' + h.kind));
      if (extra.length) extraFps.push({ file: rel, findings: extra });
    }
    expect(checked).toBeGreaterThan(500);
    expect(extraFps).toEqual([]);

    const start = performance.now();
    const adv = [
      'a'.repeat(100_000),
      'https://example.com/' + ').'.repeat(25_000),
      'https://example.com/' + '%25'.repeat(5_000),
    ].join('\n');
    scanProposalText(adv);
    // gstack-timing-ok: verifies O(N) non-quadratic runtime bound on 100KB inputs
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
