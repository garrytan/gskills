#!/usr/bin/env node
// Test-only CLI restic shim for offline skills/brain-backup/scripts/drill.py unit tests.
// Persists snapshots under $RESTIC_REPOSITORY/snapshots/ and pack files under
// $RESTIC_REPOSITORY/data/<2-hex>/<64-hex> (mirroring real restic layout so missing-pack
// controls fail whenever any recorded pack file is absent).
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
const sub = args[0];

if (sub === 'version') {
  console.log('restic 0.20.0-shim (offline test shim)');
  process.exit(0);
}

const repo = process.env.RESTIC_REPOSITORY;
const pwFile = process.env.RESTIC_PASSWORD_FILE;
if (!repo || !pwFile || !existsSync(pwFile)) {
  console.error('Fatal: RESTIC_REPOSITORY and RESTIC_PASSWORD_FILE are required');
  process.exit(1);
}
const pwHash = createHash('sha256').update(readFileSync(pwFile, 'utf8').trim()).digest('hex');

function checkPw() {
  const cfgPath = join(repo, 'config');
  if (!existsSync(cfgPath)) {
    console.error('Fatal: repository does not exist');
    process.exit(1);
  }
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  if (cfg.pw_hash !== pwHash) {
    console.error('Fatal: wrong password or no key found');
    process.exit(1);
  }
}

function collect(p, entries) {
  const st = lstatSync(p);
  const mode = st.mode & 0o7777;
  if (st.isSymbolicLink()) {
    entries.push({ path: p, kind: 'symlink', target: readlinkSync(p) });
  } else if (st.isDirectory()) {
    entries.push({ path: p, kind: 'dir', mode });
    for (const n of readdirSync(p).sort()) collect(join(p, n), entries);
  } else if (st.isFile()) {
    entries.push({ path: p, kind: 'file', mode, b64: readFileSync(p).toString('base64') });
  }
}

function packPath(packId) {
  return join(repo, 'data', packId.slice(0, 2), packId);
}

if (sub === 'init') {
  mkdirSync(join(repo, 'data'), { recursive: true });
  mkdirSync(join(repo, 'snapshots'), { recursive: true });
  writeFileSync(join(repo, 'config'), JSON.stringify({ version: 2, pw_hash: pwHash }) + '\n', { mode: 0o600 });
  console.log('created restic repository at ' + repo);
  process.exit(0);
}

checkPw();

if (sub === 'check') {
  console.log('no errors were found');
  process.exit(0);
}

if (sub === 'backup') {
  const rest = args.slice(1);
  const paths = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--tag' || a === '--limit-upload') { i++; continue; }
    if (a.startsWith('-')) continue;
    paths.push(a);
  }
  const entries = [];
  for (const p of paths) collect(p, entries);
  const treePayload = JSON.stringify(entries.map(({ b64: _drop, ...meta }) => meta));
  const dataPayload = JSON.stringify(entries);
  const treePackId = createHash('sha256').update('tree:' + treePayload).digest('hex');
  const dataPackId = createHash('sha256').update('data:' + dataPayload).digest('hex');
  const snapId = createHash('sha256').update(treePackId + ':' + dataPackId + ':' + paths.join(',')).digest('hex');

  for (const [pid, content] of [[treePackId, treePayload], [dataPackId, dataPayload]]) {
    const pp = packPath(pid);
    mkdirSync(dirname(pp), { recursive: true });
    writeFileSync(pp, content, { mode: 0o600 });
  }
  writeFileSync(
    join(repo, 'snapshots', snapId + '.json'),
    JSON.stringify({ id: snapId, paths, packs: [treePackId, dataPackId], data_pack: dataPackId }),
    { mode: 0o600 },
  );
  console.log(JSON.stringify({ message_type: 'status' }));
  console.log(JSON.stringify({ message_type: 'summary', snapshot_id: snapId }));
  process.exit(0);
}

if (sub === 'snapshots') {
  const id = args[1];
  const sp = join(repo, 'snapshots', id + '.json');
  if (!existsSync(sp)) {
    console.error('Fatal: no matching ID found');
    process.exit(1);
  }
  const s = JSON.parse(readFileSync(sp, 'utf8'));
  console.log(JSON.stringify([{ id: s.id, short_id: s.id.slice(0, 8), paths: s.paths }]));
  process.exit(0);
}

if (sub === 'restore') {
  const id = args[1];
  const tIdx = args.indexOf('--target');
  const target = tIdx >= 0 ? args[tIdx + 1] : null;
  const sp = join(repo, 'snapshots', id + '.json');
  if (!existsSync(sp) || !target) {
    console.error('Fatal: no matching ID found');
    process.exit(1);
  }
  const s = JSON.parse(readFileSync(sp, 'utf8'));
  // Fail whenever ANY recorded pack file under data/<2-hex>/<64-hex> is missing
  for (const pid of s.packs) {
    if (!existsSync(packPath(pid))) {
      console.error('Fatal: unable to load pack ' + pid + ': file does not exist');
      process.exit(1);
    }
  }
  const entries = JSON.parse(readFileSync(packPath(s.data_pack), 'utf8'));
  const dirs = [];
  for (const e of entries) {
    const out = join(target, e.path);
    if (e.kind === 'dir') {
      mkdirSync(out, { recursive: true });
      dirs.push([out, e.mode]);
      continue;
    }
    mkdirSync(dirname(out), { recursive: true });
    if (e.kind === 'symlink') {
      symlinkSync(e.target, out);
    } else if (e.kind === 'file') {
      writeFileSync(out, Buffer.from(e.b64, 'base64'));
      chmodSync(out, e.mode);
    }
  }
  for (const [d, mode] of dirs.reverse()) chmodSync(d, mode);
  process.exit(0);
}

console.error('Fatal: unsupported restic shim command: ' + String(sub));
process.exit(1);
