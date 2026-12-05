// Keyed digests (HMAC-SHA256 with the custody salt) for anything that names
// sealed material outside custody. A plain sha256 of a sealed input never
// leaves: anyone who guesses the text could confirm it against one.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { canonical, fail, layout } from './paths.mjs';

export function loadSalt(root) {
  let salt;
  try {
    salt = fs.readFileSync(layout(root).salt);
  } catch {
    fail('SALT_MISSING');
  }
  if (salt.length !== 32) fail('SALT_BAD');
  return salt;
}

// Labels keep one salt's uses apart: a family key never equals a set digest.
export function keyedHex(salt, label, data) {
  if (!Buffer.isBuffer(salt) || salt.length !== 32) fail('SALT_BAD');
  return crypto.createHmac('sha256', salt).update('gskills-custody-v1\0' + label + '\0').update(data).digest('hex');
}

export const keyed = (salt, label, data) => 'hmac-sha256:' + keyedHex(salt, label, data);

export const familyKey = (salt, skill, family) => 'f_' + keyedHex(salt, 'family', skill + '\0' + family).slice(0, 16);

// Covers the cases, the fixture caps and the coverage claims, so a set whose
// claims or caps were changed after sealing no longer matches its SEAL line.
export function setDigest(salt, { cases, caps, claims }) {
  const sorted = [...cases].sort((a, b) => (a.id < b.id ? -1 : 1));
  return keyed(salt, 'set-v2', canonical({ cases: sorted, caps, claims }));
}

// The public manifest of a sealed set: opaque ids, a count and one keyed
// digest. Nothing in it can be checked against a guessed body without the salt.
// A set of a skill with scripts also records the script share it was held to,
// how many of its scored jobs feed the script, and the sha256 of the skill's
// public script-input.json: counts and a public digest, no job text.
export function sealedManifest(salt, { skill, setId, cases, caps, claims, created, scriptInput }) {
  return {
    version: 1,
    skill,
    set_id: setId,
    count: cases.length,
    case_ids: cases.map((c) => c.id).sort(),
    digest: setDigest(salt, { cases, caps, claims }),
    created,
    ...(scriptInput ? { script_input: scriptInput } : {}),
  };
}
