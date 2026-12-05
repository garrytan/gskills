import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { AGE_VERSION, ageCheck, decryptToPipe, decryptToRam, encrypt, initKeys, readRecipient } from '../../tools/custody/age.mjs';
import { makeRunDir, removeRunDir } from '../../tools/custody/paths.mjs';
import { cli, describeAge, makeCustody, testDir } from './helpers.mjs';

const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};

test('the install check refuses a missing age', () => {
  const dir = testDir('age');
  expect(code(() => ageCheck({ PATH: dir }))).toBe('AGE_MISSING');
});

test('the install check refuses an age that is not the pinned version', () => {
  const dir = testDir('age');
  for (const bin of ['age', 'age-keygen']) fs.writeFileSync(path.join(dir, bin), '#!/bin/sh\necho v1.0.0\n', { mode: 0o755 });
  expect(code(() => ageCheck({ PATH: dir }))).toBe('AGE_VERSION');
});

describeAge('with the pinned age', () => {
  test('init makes a throwaway identity, backup, one recipient and a salt, and prints only the recipient', () => {
    const { root, env } = makeCustody({ keys: false });
    const r = cli('age', ['init'], env);
    expect(r.status).toBe(0);
    expect(Object.keys(r.out).sort()).toEqual(['ok', 'recipient']);
    expect(r.out.recipient).toBe(readRecipient(root));
    expect(r.stdout + r.stderr).not.toContain('AGE-SECRET-KEY');
    expect(fs.readFileSync(path.join(root, 'keys', 'salt')).length).toBe(32);
    expect(cli('age', ['check'], env).out).toEqual({ ok: true, age: AGE_VERSION });
  });

  test('init never replaces an existing identity', () => {
    const { env } = makeCustody();
    expect(cli('age', ['init'], env).error).toBe('KEYS_EXIST');
  });

  test('init waits for the private confirmation', () => {
    const { root, env } = makeCustody({ keys: false, confirmed: false });
    expect(code(() => initKeys(root, env))).toBe('PRIVATE_UNCONFIRMED');
    expect(fs.existsSync(path.join(root, 'keys', 'identity.txt'))).toBe(false);
  });

  test('encrypt from memory, decrypt to a pipe or to a RAM folder, never to disk', () => {
    const { dir, root, env } = makeCustody();
    const target = path.join(root, 'sets', 'x.age');
    encrypt(Buffer.from('synthetic body'), root, target, env);
    expect(fs.readFileSync(target).includes(Buffer.from('synthetic body'))).toBe(false);
    expect(decryptToPipe(target, root, env).toString()).toBe('synthetic body');
    expect(code(() => encrypt(Buffer.from('x'), root, path.join(dir, 'outside.age'), env))).toBe('WRITE_OUTSIDE_ROOT');
    const run = makeRunDir(env);
    try {
      expect(fs.readFileSync(decryptToRam(target, root, run, 'body.txt', env), 'utf8')).toBe('synthetic body');
      expect(code(() => decryptToRam(target, root, path.join(dir, 'home'), 'body.txt', env))).toBe('WRITE_OUTSIDE_RAM');
      expect(code(() => decryptToRam(target, root, run, '../escape.txt', env))).toBe('WRITE_OUTSIDE_RAM');
    } finally {
      removeRunDir(run, env);
    }
    expect(fs.existsSync(path.join(dir, 'home', 'body.txt'))).toBe(false);
  });

  test('a second recipient (a recovery key) is refused', () => {
    const { root, env } = makeCustody();
    const one = readRecipient(root);
    fs.appendFileSync(path.join(root, 'keys', 'recipient.txt'), one + '\n');
    expect(code(() => encrypt(Buffer.from('x'), root, path.join(root, 'sets', 'y.age'), env))).toBe('RECIPIENTS_NOT_ONE');
  });

  test('a wrong identity or a damaged file fails with a code only', () => {
    const { root, env } = makeCustody();
    const target = path.join(root, 'sets', 'x.age');
    encrypt(Buffer.from('synthetic body'), root, target, env);
    fs.chmodSync(path.join(root, 'keys', 'identity.txt'), 0o644);
    expect(decryptToPipe(target, root, env).toString()).toBe('synthetic body');
    const other = makeCustody();
    expect(code(() => decryptToPipe(target, other.root, other.env))).toBe('AGE_DECRYPT_FAILED');
    const bytes = fs.readFileSync(target);
    bytes[bytes.length - 5] ^= 0xff;
    fs.writeFileSync(target, bytes);
    expect(code(() => decryptToPipe(target, root, env))).toBe('AGE_DECRYPT_FAILED');
  });
});
