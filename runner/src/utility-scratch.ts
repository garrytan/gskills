import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync, type BigIntStats,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const prefix = "gskills-utility-";
const marker = ".owner";
const directory = constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY;
const anchored = (fd: number) => `/proc/self/fd/${fd}`;
const identity = (st: BigIntStats) => `${st.dev}:${st.ino}`;
const stat = (fd: number) => fstatSync(fd, { bigint: true });
const inspect = (path: string) => lstatSync(path, { bigint: true });

function requireIdentity(condition: unknown): asserts condition {
  if (!condition) throw new Error("unverified utility scratch");
}

function withRoot<T>(action: (root: string) => T): T {
  const path = resolve(tmpdir());
  requireIdentity(process.platform === "linux" && realpathSync(path) === path);
  const fd = openSync(path, directory);
  try {
    const st = stat(fd);
    requireIdentity(st.uid === BigInt(process.getuid!()) || st.uid === 0n);
    requireIdentity(!(st.mode & 0o022n) || (st.mode & 0o1000n));
    return action(anchored(fd));
  } finally {
    closeSync(fd);
  }
}

function ownedFolder(st: BigIntStats) {
  return st.isDirectory() && st.uid === BigInt(process.getuid!()) && (st.mode & 0o777n) === 0o700n;
}

function receipt(root: string, child: string, id: string, pid: number) {
  return { schema: 1, id, pid, uid: process.getuid!(), root: identity(inspectRoot(root)),
    directory: identity(inspect(child)), state: identity(inspect(join(child, "state"))), marker: identity(inspect(join(child, marker))) };
}

function inspectRoot(root: string) {
  return statSync(root, { bigint: true });
}

function handleFor(record: ReturnType<typeof receipt>) {
  return record.id + "." + createHash("sha256").update(JSON.stringify(record)).digest("hex");
}

export class IncompleteAllocation extends Error {}

export function createScratch() {
  return withRoot(root => {
    const id = randomBytes(16).toString("hex");
    const child = join(root, prefix + id);
    const created: { path: string; inode: string; directory: boolean }[] = [];
    let pending = false;
    try {
      for (const path of [child, join(child, "state")]) {
        mkdirSync(path, { mode: 0o700 });
        pending = true;
        const st = inspect(path);
        requireIdentity(ownedFolder(st));
        created.push({ path, inode: identity(st), directory: true });
        pending = false;
      }
      const path = join(child, marker);
      const fd = openSync(path, "wx", 0o600);
      try {
        pending = true;
        created.push({ path, inode: identity(stat(fd)), directory: false });
        pending = false;
        const record = receipt(root, child, id, process.pid);
        writeFileSync(fd, JSON.stringify(record));
        fsyncSync(fd);
        return { handle: handleFor(record), path: realpathSync(child), record };
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (pending) throw new IncompleteAllocation();
      try {
        for (const entry of created) {
          const st = inspect(entry.path);
          requireIdentity(identity(st) === entry.inode && st.uid === BigInt(process.getuid!()));
        }
        for (const entry of created.reverse()) {
          requireIdentity(identity(inspect(entry.path)) === entry.inode);
          if (entry.directory) rmdirSync(entry.path);
          else unlinkSync(entry.path);
        }
      } catch {
        throw new IncompleteAllocation();
      }
      throw error;
    }
  });
}

function inactive(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function checked(root: string, id: string, local = false) {
  requireIdentity(/^[a-f0-9]{32}$/.test(id));
  const child = join(root, prefix + id);
  const dir = inspect(child);
  requireIdentity(ownedFolder(dir) && dir.dev === inspectRoot(root).dev);
  const file = join(child, marker);
  const st = inspect(file);
  requireIdentity(st.isFile() && st.uid === dir.uid && st.nlink === 1n && st.size < 1024n && !(st.mode & 0o077n));
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireIdentity(identity(stat(fd)) === identity(st));
    const raw = readFileSync(fd, "utf8");
    const { pid } = JSON.parse(raw);
    requireIdentity(Number.isSafeInteger(pid) && pid > 0 && pid <= 2147483647);
    const record = receipt(root, child, id, pid);
    requireIdentity(raw === JSON.stringify(record) && ownedFolder(inspect(join(child, "state"))) && (local ? pid === process.pid : inactive(pid)));
    return { child, handle: handleFor(record), record };
  } finally {
    closeSync(fd);
  }
}

export function interruptedScratch() {
  return withRoot(root => {
    const handles: string[] = [];
    for (const name of readdirSync(root)) {
      if (!name.startsWith(prefix)) continue;
      try {
        handles.push(checked(root, name.slice(prefix.length)).handle);
      } catch {
        continue;
      }
    }
    return handles.sort();
  });
}

function visitState(path: string, expected: BigIntStats, remove: boolean, keepRoot = false) {
  requireIdentity(expected.isDirectory() && !(expected.mode & 0o022n));
  const fd = openSync(path, directory);
  try {
    requireIdentity(identity(stat(fd)) === identity(expected));
    for (const name of readdirSync(anchored(fd))) {
      const entry = join(anchored(fd), name);
      const st = inspect(entry);
      requireIdentity(st.uid === expected.uid && st.dev === expected.dev);
      if (st.isDirectory()) visitState(entry, st, remove);
      else {
        requireIdentity(st.isFile() && st.nlink === 1n);
        if (remove) unlinkSync(entry);
      }
    }
    if (remove && !keepRoot) {
      requireIdentity(identity(inspect(path)) === identity(expected));
      rmdirSync(path);
    }
  } finally {
    closeSync(fd);
  }
}

export function reclaim(handle: string, local = false) {
  requireIdentity(/^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(handle));
  withRoot(root => {
    const { child, handle: actual, record } = checked(root, handle.slice(0, 32), local);
    requireIdentity(handle === actual);
    const fd = openSync(child, directory);
    try {
      requireIdentity(identity(stat(fd)) === record.directory);
      const base = anchored(fd);
      const entries = readdirSync(base);
      requireIdentity(entries.every(name => name === marker || name === "state"));
      const state = join(base, "state");
      const st = inspect(state);
      requireIdentity(st.uid === stat(fd).uid && st.dev === stat(fd).dev && identity(st) === record.state);
      visitState(state, st, false);
      visitState(state, st, true, true);
      requireIdentity(checked(root, record.id, local).handle === handle);
      rmdirSync(state);
      unlinkSync(join(base, marker));
      requireIdentity(identity(inspect(child)) === record.directory);
      rmdirSync(child);
    } finally {
      closeSync(fd);
    }
  });
}
