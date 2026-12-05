import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { custodyRoot, guardCustodyWrite, guardPlaintextWrite, makeRunDir, ramBase, removeRunDir, requirePrivate, writeCustodyFile } from '../../tools/custody/paths.mjs';
import { cli, confirmPrivate, testDir } from './helpers.mjs';

const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};

test('the custody root must be set, absolute and present; its mode is not checked', () => {
  const dir = testDir('paths');
  expect(code(() => custodyRoot({}))).toBe('ROOT_UNSET');
  expect(code(() => custodyRoot({ GSKILLS_CUSTODY_ROOT: 'relative/root' }))).toBe('ROOT_NOT_ABSOLUTE');
  expect(code(() => custodyRoot({ GSKILLS_CUSTODY_ROOT: path.join(dir, 'nope') }))).toBe('ROOT_MISSING');
  fs.chmodSync(dir, 0o755);
  expect(custodyRoot({ GSKILLS_CUSTODY_ROOT: dir })).toBe(fs.realpathSync(dir));
});

test('RAM folders must be on tmpfs; a disk folder is refused', () => {
  const dir = testDir('paths');
  expect(code(() => ramBase({ GSKILLS_CUSTODY_RAM: dir }))).toBe('RAM_NOT_TMPFS');
  expect(ramBase({})).toBe(fs.realpathSync('/dev/shm'));
});

test('plaintext may be written only inside a RAM run folder', () => {
  const dir = testDir('paths');
  const run = makeRunDir({});
  try {
    expect((fs.statSync(run).mode & 0o777).toString(8)).toBe('700');
    expect(guardPlaintextWrite(path.join(run, 'set.json'), run, {})).toBe(path.join(run, 'set.json'));
    expect(code(() => guardPlaintextWrite(path.join(dir, 'set.json'), run, {}))).toBe('WRITE_OUTSIDE_RAM');
    expect(code(() => guardPlaintextWrite(path.join(run, '..', 'escape.json'), run, {}))).toBe('WRITE_OUTSIDE_RAM');
    expect(code(() => guardPlaintextWrite(path.join(dir, 'x'), dir, {}))).toBe('WRITE_OUTSIDE_RAM');
    fs.symlinkSync(path.join(dir, 'outside.json'), path.join(run, 'link.json'));
    expect(code(() => guardPlaintextWrite(path.join(run, 'link.json'), run, {}))).toBe('WRITE_SYMLINK');
    fs.mkdirSync(path.join(dir, 'away'));
    fs.symlinkSync(path.join(dir, 'away'), path.join(run, 'linkdir'));
    expect(code(() => guardPlaintextWrite(path.join(run, 'linkdir', 'x.json'), run, {}))).toBe('WRITE_OUTSIDE_RAM');
  } finally {
    removeRunDir(run, {});
  }
  expect(fs.existsSync(run)).toBe(false);
});

test('custody files may be written only inside the custody root', () => {
  const dir = testDir('paths');
  const root = path.join(dir, 'root');
  fs.mkdirSync(root, { mode: 0o700 });
  expect(code(() => guardCustodyWrite(path.join(dir, 'out.json'), root))).toBe('WRITE_OUTSIDE_ROOT');
  expect(code(() => writeCustodyFile('/dev/shm/gskills-custody-escape', root, 'x'))).toBe('WRITE_OUTSIDE_ROOT');
  const f = writeCustodyFile(path.join(root, 'ok.json'), root, '{}');
  expect(fs.readFileSync(f, 'utf8')).toBe('{}');
});

test('a custody file with a second hard link is refused before either file changes', () => {
  const dir = testDir('paths');
  const root = path.join(dir, 'root');
  fs.mkdirSync(root, { mode: 0o700 });
  const outside = path.join(dir, 'outside.txt');
  fs.writeFileSync(outside, 'keep me');
  fs.linkSync(outside, path.join(root, 'linked.json'));
  expect(code(() => writeCustodyFile(path.join(root, 'linked.json'), root, '{}'))).toBe('WRITE_HARDLINK');
  expect(fs.readFileSync(outside, 'utf8')).toBe('keep me');
});

test('removeRunDir refuses anything that is not a custody run folder', () => {
  const dir = testDir('paths');
  expect(code(() => removeRunDir(dir, {}))).toBe('NOT_A_RUN_DIR');
  expect(fs.existsSync(dir)).toBe(true);
});

test('work needs a fresh confirmation that the custody host is private', () => {
  const dir = testDir('paths');
  expect(code(() => requirePrivate(dir))).toBe('PRIVATE_UNCONFIRMED');
  confirmPrivate(dir, new Date(Date.now() - 25 * 3600 * 1000));
  expect(code(() => requirePrivate(dir))).toBe('PRIVATE_STALE');
  confirmPrivate(dir);
  expect(code(() => requirePrivate(dir))).toBe(null);
});

test('a custody file a dying write cut short is refused with its own code until it is written again', () => {
  const dir = testDir('paths');
  confirmPrivate(dir);
  const f = path.join(dir, 'state', 'private-confirmed.json');
  fs.truncateSync(f, Math.floor(fs.statSync(f).size / 2));
  expect(code(() => requirePrivate(dir))).toBe('PRIVATE_UNCONFIRMED');
  confirmPrivate(dir);
  expect(code(() => requirePrivate(dir))).toBe(null);
});

test('confirm-private refuses anything but private, and unknown flags', () => {
  const dir = testDir('paths');
  fs.chmodSync(dir, 0o700);
  const env = { PATH: process.env.PATH, GSKILLS_CUSTODY_ROOT: dir, HOME: dir };
  expect(cli('paths', ['confirm-private', '--visibility', 'shared'], env).error).toBe('NOT_PRIVATE');
  expect(cli('paths', ['confirm-private', '--verbose'], env).status).toBe(2);
  expect(cli('paths', ['confirm-private', '--visibility', 'private'], env).out).toEqual({ ok: true, visibility: 'private' });
});
