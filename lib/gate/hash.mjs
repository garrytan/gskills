// Content hashes of skill and world folders, the same way the E5 fixture pack
// computes them: sorted relative paths, each with its file's sha256.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

// The relative paths of every entry under dir that is not a folder, sorted the
// way treeHash walks. Symbolic links and special files are listed as entries
// and never followed. exclude lists relative folder paths (with a trailing
// slash) to leave out.
export function listTree(dir, { exclude = [] } = {}) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const f = path.join(d, e.name);
      const rel = path.relative(dir, f).split(path.sep).join("/");
      if (e.isDirectory()) { if (!exclude.includes(rel + "/")) walk(f); } else out.push(rel);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

// The bytes that stand for one entry: a file's content, or a marker for a
// link (with its target) or a special file, so neither is ever followed.
export function entryBytes(full) {
  const st = fs.lstatSync(full);
  if (st.isFile()) return fs.readFileSync(full);
  return Buffer.from(st.isSymbolicLink() ? "\0link:" + fs.readlinkSync(full) : "\0special");
}

// Entries under dir that are links or special files rather than plain files.
export const oddEntries = (dir) => listTree(dir).filter((rel) => !fs.lstatSync(path.join(dir, rel)).isFile());

export function treeHash(dir, options) {
  return sha256(listTree(dir, options).map((rel) => rel + "\0" + sha256(entryBytes(path.join(dir, rel)))).join("\n"));
}

// Files that differ between two folders: added, removed or changed.
export function treeDiff(before, after, options) {
  const b = new Set(listTree(before, options));
  const a = new Set(listTree(after, options));
  const same = (rel) => entryBytes(path.join(before, rel)).equals(entryBytes(path.join(after, rel)));
  return [...new Set([...b, ...a])].filter((rel) => !b.has(rel) || !a.has(rel) || !same(rel)).sort();
}
