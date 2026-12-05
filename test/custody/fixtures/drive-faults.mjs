// Preloaded into a custody child by one test: file calls inside the custody
// folder fail the way they did on a Capy Drive mount after the age child
// exited. Every rename fails with ENOENT, rmSync of a file fails with no
// error code, and the first write of each append to the log returns EIO.
import fs from 'node:fs';
import path from 'node:path';

const roots = [process.env.GSKILLS_CUSTODY_ROOT, fs.realpathSync(process.env.GSKILLS_CUSTODY_ROOT)].map((r) => r + path.sep);
const inRoot = (p) => roots.some((r) => String(p).startsWith(r));
const { renameSync, rmSync, openSync, writeSync } = fs;
const logFds = new Map();

fs.renameSync = (from, ...rest) => {
  if (inRoot(from)) throw Object.assign(new Error('no such file or directory'), { code: 'ENOENT' });
  return renameSync(from, ...rest);
};
fs.rmSync = (p, ...rest) => {
  if (inRoot(p) && fs.lstatSync(p, { throwIfNoEntry: false })?.isFile()) throw Object.assign(new Error('Unknown error: Interrupted system call'), { errno: -4094 });
  return rmSync(p, ...rest);
};
fs.openSync = (p, ...rest) => {
  const fd = openSync(p, ...rest);
  if (inRoot(p) && String(p).endsWith(path.join('log', 'decryptions.jsonl'))) logFds.set(fd, false);
  return fd;
};
fs.writeSync = (fd, ...rest) => {
  if (logFds.get(fd) === false) {
    logFds.set(fd, true);
    throw Object.assign(new Error('input/output error'), { code: 'EIO' });
  }
  return writeSync(fd, ...rest);
};
