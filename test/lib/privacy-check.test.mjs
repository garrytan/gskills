import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { checkBytes, checkFiles } from '../../lib/privacy-check.mjs';

const EMAIL = 'jane.doe' + '@' + 'mailbox.org';
const PHONE = '(415) ' + '867-5309';
const HOME = '/Users/' + 'jane/notes';
const KEY_SHAPE = 'sk-ant-' + 'api03-AbCdEfGhIjKlMnOpQrStUvWx';

test('the fast tier names the file, line and kind of each private-looking item, never the text', () => {
  const text = ['# Notes', 'Write to ' + EMAIL, 'Call ' + PHONE, 'Open ' + HOME, 'key ' + KEY_SHAPE, '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----', 'nothing here'].join('\n');
  const found = checkBytes('SKILL.md', text);
  expect(found).toEqual([
    { file: 'SKILL.md', line: 2, kind: 'email' },
    { file: 'SKILL.md', line: 3, kind: 'phone' },
    { file: 'SKILL.md', line: 4, kind: 'home-path' },
    { file: 'SKILL.md', line: 5, kind: 'secret' },
    { file: 'SKILL.md', line: 6, kind: 'secret' },
  ]);
  expect(JSON.stringify(found)).not.toContain('jane');
});

test('reserved example values pass', () => {
  const text = ['alice' + '@example.com', 'bob' + '@team.example.org', '(415) 555-' + '0123', '/home/' + 'user/notes', '/Users/' + 'you/notes', 'ghp_' + 'x'.repeat(36), 'version 1.2.3.4'].join('\n');
  expect(checkBytes('a.md', text)).toEqual([]);
});

test('8-bit text is checked against every rule, and files on disk or in memory are both read', () => {
  expect(checkBytes('a.md', Buffer.from('Caf\u00e9 \u201cnotes\u201d\nWrite to ' + EMAIL + '\nCall ' + PHONE, 'latin1'))).toEqual([{ file: 'a.md', line: 2, kind: 'email' }, { file: 'a.md', line: 3, kind: 'phone' }]);
  expect(checkFiles([{ path: 'a.md', data: Buffer.from('mail ' + EMAIL) }, { path: 'b.md', data: Buffer.from('fine') }])).toEqual([{ file: 'a.md', line: 1, kind: 'email' }]);
  expect(checkFiles([{ path: 'notes/' + EMAIL + '.md', data: Buffer.from('fine') }])).toEqual([{ file: null, line: 0, kind: 'email' }]);
  expect(checkFiles([{ path: 'notes/' + EMAIL + '.md', data: Buffer.from('mail ' + EMAIL) }])).toEqual([{ file: null, line: 0, kind: 'email' }, { file: null, line: 1, kind: 'email' }]);
});

test('a binary file is read byte by byte for secrets only, with NUL bytes both dropped and read as word breaks, and as UTF-16 against every rule', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  const digits = Buffer.from([0x00, 0x34, 0x00, 0x31, 0x00, 0x35, 0x00, 0x20, 0x00, 0x38, 0x00, 0x36, 0x00, 0x37, 0x00, 0x2d, 0x00, 0x35, 0x00, 0x33, 0x00, 0x30, 0x00, 0x39, 0xff, 0x80]);
  expect(checkBytes('icon.png', Buffer.concat([Buffer.from([0xff, 0xfe, 0x00]), Buffer.from(' ' + EMAIL + ' ' + HOME + ' ghp_' + 'Q'.repeat(36))]))).toEqual([{ file: 'icon.png', line: 1, kind: 'secret' }]);
  expect(checkBytes('icon.png', Buffer.concat([png, Buffer.from('tEXtComment\0' + KEY_SHAPE), Buffer.from([0x00, 0xff, 0x80])]))).toEqual([{ file: 'icon.png', line: 3, kind: 'secret' }]);
  expect(checkBytes('icon.png', Buffer.concat([png, digits]))).toEqual([{ file: 'icon.png', line: 1, kind: 'phone' }]);
  expect(checkBytes('icon.png', Buffer.concat([Buffer.from([0xff, 0x80, 0x20]), Buffer.from('gh' + '\0' + 'p_' + 'Q'.repeat(36)), Buffer.from([0x80])]))).toEqual([{ file: 'icon.png', line: 1, kind: 'secret' }]);
});

test('random bytes and ordinary binary files pass', () => {
  for (let n = 0; n < 24; n++) {
    const noise = Buffer.concat(Array.from({ length: 1 << 15 }, (_, i) => createHash('sha256').update(n + ':' + i).digest()));
    expect(checkBytes('noise.bin', noise)).toEqual([]);
  }
  expect(checkBytes('doc.pdf', Buffer.concat([Buffer.from('%PDF-1.7\n/FontBBox [' + ['415', '867', '5309'].join(' ') + ' -212]\n'), Buffer.from([0x00, 0xff, 0x80])]))).toEqual([]);
});

test('UTF-16 text is checked like UTF-8 text, with or without a byte order mark', () => {
  const text = 'Notes\nWrite to ' + EMAIL + '\n-----BEGIN ' + 'PRIVATE KEY-----\n';
  const want = [{ file: 'a.md', line: 2, kind: 'email' }, { file: 'a.md', line: 3, kind: 'secret' }];
  expect(checkBytes('a.md', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]))).toEqual(want);
  expect(checkBytes('a.md', Buffer.from(text, 'utf16le'))).toEqual(want);
  expect(checkBytes('a.md', Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]))).toEqual(want);
  expect(checkBytes('a.md', Buffer.from(text, 'utf16le').swap16())).toEqual(want);
  expect(checkBytes('a.md', Buffer.from('Caf\u00e9 \u00fcber\n' + text, 'utf16le'))).toEqual(want.map((f) => ({ ...f, line: f.line + 1 })));
  expect(checkBytes('a.md', Buffer.from('Notes \u00e9\u0100\n' + text, 'utf16le'))).toEqual(want.map((f) => ({ ...f, line: f.line + 1 })));
  expect(checkBytes('a.md', Buffer.from('Notes \u00e9\u0100\n' + text, 'utf16le').swap16())).toEqual(want.map((f) => ({ ...f, line: f.line + 1 })));
});

test('one very long line is checked in linear time', () => {
  const start = performance.now();
  expect(checkBytes('a.md', 'a.'.repeat(512 * 1024))).toEqual([]);
  expect(checkBytes('b.md', '1.2.3-'.repeat(160 * 1024) + ' ' + EMAIL)).toEqual([{ file: 'b.md', line: 1, kind: 'email' }]);
  expect(performance.now() - start).toBeLessThan(5000);
});
