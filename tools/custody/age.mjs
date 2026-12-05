// The pinned age binary: an install check, the custody identity, encryption
// from memory and decryption to a pipe or a RAM run folder only. age's own
// output is never relayed; failures are codes.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { args, cli, custodyRoot, emit, ensureDir, fail, guardCustodyWrite, guardPlaintextWrite, isMain, layout, requirePrivate, writeCustodyFile } from './paths.mjs';

export const AGE_VERSION = 'v1.3.2';
const RECIPIENT = /^age1[02-9ac-hj-np-z]{58}$/;
const MAX_PLAINTEXT = 512 * 1024 * 1024;

function version(bin, env) {
  const r = spawnSync(bin, ['--version'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (r.error || r.status !== 0) fail('AGE_MISSING');
  return r.stdout.trim();
}

export function ageCheck(env = process.env) {
  for (const bin of ['age', 'age-keygen']) if (version(bin, env) !== AGE_VERSION) fail('AGE_VERSION');
  return AGE_VERSION;
}

export function readRecipient(root) {
  let text;
  try {
    text = fs.readFileSync(layout(root).recipient, 'utf8');
  } catch {
    fail('RECIPIENT_MISSING');
  }
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (lines.length !== 1 || !RECIPIENT.test(lines[0])) fail('RECIPIENTS_NOT_ONE');
  return lines[0];
}

function identityPath(root) {
  const id = layout(root).identity;
  if (!fs.existsSync(id)) fail('IDENTITY_MISSING');
  return id;
}

// Encrypts bytes held in memory to the one custody recipient. age hands the
// ciphertext back through a pipe and custody writes and checks the file.
export function encrypt(plaintext, root, target, env = process.env) {
  ageCheck(env);
  const recipient = readRecipient(root);
  const real = guardCustodyWrite(target, root);
  const r = spawnSync('age', ['-r', recipient], { env, input: plaintext, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: MAX_PLAINTEXT + (1 << 20) });
  if (r.error || r.status !== 0) fail('AGE_ENCRYPT_FAILED');
  return writeCustodyFile(real, root, r.stdout);
}

// Decrypts into this process's memory through a pipe. Nothing touches disk.
export function decryptToPipe(cipherPath, root, env = process.env) {
  ageCheck(env);
  const r = spawnSync('age', ['-d', '-i', identityPath(root), cipherPath], { env, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: MAX_PLAINTEXT });
  if (r.error || r.status !== 0) fail('AGE_DECRYPT_FAILED');
  return r.stdout;
}

// Decrypts into a file inside a RAM run folder, and nowhere else.
export function decryptToRam(cipher, root, runDir, name, env = process.env) {
  ageCheck(env);
  const target = guardPlaintextWrite(runDir + '/' + name, runDir, env);
  const args = ['-d', '-i', identityPath(root), '-o', target];
  const r = Buffer.isBuffer(cipher)
    ? spawnSync('age', args, { env, input: cipher, stdio: ['pipe', 'ignore', 'ignore'] })
    : spawnSync('age', [...args, cipher], { env, stdio: 'ignore' });
  if (r.error || r.status !== 0) {
    fs.rmSync(target, { force: true });
    fail('AGE_DECRYPT_FAILED');
  }
  return target;
}

// Makes the identity, its backup copy, the recipient and the salt. Refuses
// if any key file exists: replacing the identity is a deliberate manual step.
export function initKeys(root, env = process.env) {
  ageCheck(env);
  requirePrivate(root);
  const L = layout(root);
  for (const f of [L.identity, L.backup, L.recipient, L.salt]) if (fs.existsSync(f)) fail('KEYS_EXIST');
  ensureDir(L.keys, root);
  guardCustodyWrite(L.identity, root);
  const made = spawnSync('age-keygen', ['-o', L.identity], { env, stdio: 'ignore' });
  if (made.error || made.status !== 0) fail('AGE_KEYGEN_FAILED');
  guardCustodyWrite(L.backup, root);
  fs.copyFileSync(L.identity, L.backup, fs.constants.COPYFILE_EXCL);
  const pub = spawnSync('age-keygen', ['-y', L.identity], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const recipient = (pub.stdout ?? '').trim();
  if (pub.status !== 0 || !RECIPIENT.test(recipient)) fail('AGE_KEYGEN_FAILED');
  writeCustodyFile(L.recipient, root, recipient + '\n');
  guardCustodyWrite(L.salt, root);
  fs.writeFileSync(L.salt, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' });
  for (const d of [L.sets, L.runs, L.logDir, L.state, L.outbox]) ensureDir(d, root);
  return recipient;
}

async function main(argv) {
  const { command } = args(argv, { check: {}, init: {} });
  if (command === 'check') return emit({ age: ageCheck() });
  emit({ recipient: initKeys(custodyRoot()) });
}

if (isMain(import.meta.url)) cli(main);
