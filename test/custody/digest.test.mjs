import { expect, test } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { familyKey, keyed, loadSalt, sealedManifest } from '../../tools/custody/digest.mjs';
import { canonical, sha256 } from '../../tools/custody/paths.mjs';
import { DEFAULT_CAPS } from '../../tools/custody/author.mjs';
import { canaryJob, caseOf, testDir } from './helpers.mjs';

const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};

test('a manifest names sealed jobs by opaque id and keyed digest; no plain sha256 of an input appears', () => {
  const salt = crypto.randomBytes(32);
  const cases = [canaryJob(1), canaryJob(2)].map((job, i) => caseOf(job, 'c_' + String(i).repeat(16)));
  const m = sealedManifest(salt, { skill: 'demo-skill', setId: 's_' + 'b'.repeat(16), cases, caps: DEFAULT_CAPS, claims: [], created: '2026-11-24' });
  const text = JSON.stringify(m);
  const plain = [canonical(cases), canonical(cases.map((c) => c.task)), ...cases.flatMap((c) => [canonical(c), canonical(c.task), c.task.prompt, c.task.must[0]])].map(sha256);
  for (const d of plain) expect(text).not.toContain(d);
  for (const c of cases) expect(text).not.toContain(c.task.prompt);
  expect(m.digest).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
  expect(Object.keys(m).sort()).toEqual(['case_ids', 'count', 'created', 'digest', 'set_id', 'skill', 'version']);
});

test('the digest depends on the salt and on the label', () => {
  const a = crypto.randomBytes(32);
  const b = crypto.randomBytes(32);
  expect(keyed(a, 'set', 'x')).not.toBe(keyed(b, 'set', 'x'));
  expect(keyed(a, 'set', 'x')).not.toBe(keyed(a, 'family', 'x'));
  expect(keyed(a, 'set', 'x')).toBe(keyed(a, 'set', 'x'));
  expect(familyKey(a, 'demo', 'fam')).toMatch(/^f_[0-9a-f]{16}$/);
});

test('the salt must exist and be 32 bytes; its file mode is not checked', () => {
  const root = testDir('digest');
  expect(code(() => loadSalt(root))).toBe('SALT_MISSING');
  fs.mkdirSync(path.join(root, 'keys'));
  fs.writeFileSync(path.join(root, 'keys', 'salt'), crypto.randomBytes(32), { mode: 0o644 });
  expect(loadSalt(root).length).toBe(32);
  fs.writeFileSync(path.join(root, 'keys', 'salt'), crypto.randomBytes(16));
  expect(code(() => loadSalt(root))).toBe('SALT_BAD');
  expect(code(() => keyed(Buffer.alloc(8), 'set', 'x'))).toBe('SALT_BAD');
});
