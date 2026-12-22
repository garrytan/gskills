// In-process stand-in for restic: enough of backup, snapshots, restore and check for the archive and restore scripts.
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// restic reads --include as a pattern: * and ? stay inside one path segment, [...] is a character class.
const includes = (pattern, path) => new RegExp("^" + pattern.replace(/\[[^\]]*\]|[*?]|[^[*?]+/g, (t) => (t === "*" ? "[^/]*" : t === "?" ? "[^/]" : t[0] === "[" ? t : t.replace(/[.*+?^${}()|[\]\\]/g, (c) => "\\" + c))) + "(?:/.*)?$", "s").test(path);

export function fakeRestic({ corrupt = null, failBackup = false, keepModes = true } = {}) {
  const snaps = new Map();
  const calls = [];
  const collect = (p, out) => {
    const s = lstatSync(p);
    const mode = s.mode & 0o7777;
    if (s.isSymbolicLink()) out.set(p, { link: readlinkSync(p) });
    else if (s.isDirectory()) { out.set(p, { dir: true, mode }); for (const n of readdirSync(p)) collect(join(p, n), out); }
    else if (s.isFile()) out.set(p, { data: readFileSync(p), mode });
  };
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    const [sub, ...rest] = args;
    if (sub === "check") return { code: 0, stdout: "no errors were found", stderr: "" };
    if (sub === "backup") {
      if (failBackup) return { code: 1, stdout: "", stderr: "repository locked" };
      const paths = rest.filter((a, i) => !a.startsWith("--") && !["--tag", "--limit-upload"].includes(rest[i - 1]));
      const entries = new Map();
      for (const p of paths) collect(p, entries);
      const id = "c0ffee" + String(snaps.size + 1).padStart(2, "0");
      snaps.set(id, { paths, entries });
      return { code: 0, stdout: JSON.stringify({ message_type: "status" }) + "\n" + JSON.stringify({ message_type: "summary", snapshot_id: id }), stderr: "" };
    }
    if (sub === "snapshots") {
      const s = snaps.get(rest[0]);
      return s ? { code: 0, stdout: JSON.stringify([{ id: rest[0], short_id: rest[0], paths: s.paths }]), stderr: "" } : { code: 1, stdout: "", stderr: "Fatal: no matching ID found" };
    }
    if (sub === "restore") {
      if (!snaps.has(rest[0])) return { code: 1, stdout: "", stderr: "Fatal: no matching ID found" };
      const { entries } = snaps.get(rest[0]);
      const target = rest[rest.indexOf("--target") + 1];
      const dirs = [];
      const inc = rest.filter((a, i) => rest[i - 1] === "--include");
      for (const [p, e] of entries) {
        if (inc.length && !inc.some((x) => includes(x, p))) continue;
        const out = join(target, p);
        const bad = corrupt && p.endsWith(corrupt);
        if (e.dir) { mkdirSync(out, { recursive: true }); dirs.push([out, e.mode]); continue; }
        mkdirSync(dirname(out), { recursive: true });
        if (e.link !== undefined) symlinkSync(bad ? "elsewhere" : e.link, out);
        else { writeFileSync(out, bad ? Buffer.from("tampered") : e.data); if (keepModes) chmodSync(out, e.mode); }
      }
      if (keepModes) for (const [d, mode] of dirs.reverse()) chmodSync(d, mode);
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unknown" };
  };
  return { run, calls, snaps };
}
