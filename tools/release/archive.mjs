#!/usr/bin/env node
// Packs what an install needs from a release into gskills-install-<tag>.tar.gz,
// with its SHA-256 beside it. Another program that installs gskills, such as
// GBrain, downloads this instead of the whole repository.
//   node tools/release/archive.mjs --manifest <gskills-manifest.json> --out DIR [--root DIR]
// The same release always gives the same tar file. Needs GNU tar.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { installFiles, MANIFEST_NAME } from "../../lib/install/manifest.mjs";
import { sha256 } from "../../lib/install/util.mjs";

const o = { root: process.cwd() };
for (let i = 2; i < process.argv.length; i += 2) o[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];
if (!o.manifest || !o.out) { console.error("usage: node tools/release/archive.mjs --manifest <gskills-manifest.json> --out DIR [--root DIR]"); process.exit(2); }

const manifest = JSON.parse(readFileSync(o.manifest, "utf8"));
if (!manifest.tag || !manifest.commit) { console.error("The manifest names no tag or no commit, so this is not a release."); process.exit(1); }
const name = "gskills-install-" + manifest.tag;
const stage = mkdtempSync(join(tmpdir(), "gskills-archive-"));
try {
  const put = (rel, executable, write) => {
    const to = join(stage, name, rel);
    mkdirSync(dirname(to), { recursive: true });
    write(to);
    chmodSync(to, executable ? 0o755 : 0o644);
  };
  for (const f of installFiles(manifest)) {
    const from = join(resolve(o.root), f.path);
    if (sha256(readFileSync(from)) !== f.sha256) throw new Error(f.path + " is not the file the manifest lists.");
    put(f.path, f.executable, (to) => copyFileSync(from, to));
  }
  put(MANIFEST_NAME, false, (to) => copyFileSync(o.manifest, to));
  const tar = spawnSync("tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "--mode=u=rwX,go=rX", "--format=ustar", "-cf", "-", name], { cwd: stage, maxBuffer: 512 * 1024 * 1024 });
  if (tar.status !== 0) throw new Error("tar failed: " + (tar.error?.message ?? tar.stderr));
  const packed = gzipSync(tar.stdout, { level: 9 });
  mkdirSync(o.out, { recursive: true });
  writeFileSync(join(o.out, name + ".tar.gz"), packed);
  writeFileSync(join(o.out, name + ".tar.gz.sha256"), sha256(packed) + "  " + name + ".tar.gz\n");
  console.error("ARCHIVE: " + join(o.out, name + ".tar.gz") + " sha256=" + sha256(packed) + " bytes=" + packed.length);
} catch (e) {
  console.error("No archive was written. " + e.message);
  process.exitCode = 1;
} finally {
  rmSync(stage, { recursive: true, force: true });
}
