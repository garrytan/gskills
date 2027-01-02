#!/usr/bin/env node
// Runs test files side by side, each part in a process of its own, and the slow
// tests of one file apart from each other. tools/ci/test-times.json holds the
// measured seconds of each slow test; it only decides how the work is divided,
// and tools/ci/test-times.mjs renews it.
// Every other test of a file, a new or a renamed one too, is in that file's last
// part, which takes whatever the parts before it don't name. Tests that build on
// each other stay together, in order, when their file has a line such as
//   // run-tests keeps together: install for codex
// with the name of their describe block.
//
//   node tools/ci/run-tests.mjs test/skills                       every test under test/skills
//   node tools/ci/run-tests.mjs --shard 2/3 test/install          the second third of them
//   node tools/ci/run-tests.mjs --at-once 8 test/check test/lib   8 parts at a time
//   node tools/ci/run-tests.mjs --list test/skills                only show the parts
//   node tools/ci/run-tests.mjs --leave-out list.json test/install   without the tests the list names for each file
//   node tools/ci/run-tests.mjs test/standalone -- --no-env-file  options for bun itself
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const TIMES = path.join(ROOT, "tools", "ci", "test-times.json");
export const readTimes = (file = TIMES) => JSON.parse(fs.readFileSync(file, "utf8"));
export const TEST_FILE = /[._](test|spec)\.[cm]?[jt]sx?$/;
// A file nobody has timed yet, and the longest a part of several tests should take.
export const UNKNOWN_SECONDS = 20;
export const PART_SECONDS = 12;
// bun stops a test after 5 seconds unless its file says otherwise. A test that
// starts several programs can need longer next to others on a busy machine.
export const TEST_TIMEOUT_MS = 30_000;

export function discover(places, root = ROOT) {
  const out = new Set();
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const p = rel + "/" + e.name;
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && TEST_FILE.test(e.name)) out.add(p);
    }
  };
  for (const place of places) {
    const rel = path.posix.normalize(place).replace(/\/$/, "");
    const st = fs.statSync(path.join(root, rel));
    const before = out.size;
    if (st.isDirectory()) walk(rel);
    else out.add(rel);
    if (out.size === before && st.isDirectory()) throw new Error("no test files in " + place);
  }
  return [...out].sort();
}

const TOGETHER = /^\s*\/\/ run-tests keeps together: (.+?)\s*$/gm;
export const together = (file, root = ROOT) => [...fs.readFileSync(path.join(root, file), "utf8").matchAll(TOGETHER)].map((m) => m[1]);

// The parts of each file: the blocks that stay together, groups of its slow
// tests, then everything else in it. A part has only (the tests it runs) or
// except (the tests it leaves out); a name that ends in " > " is a whole block.
// leaveOut names the tests of each file that no part runs. Any other test runs.
export function parts(files, times, { size = PART_SECONDS, blocks = together, leaveOut = {} } = {}) {
  return files.flatMap((file) => {
    const known = times[file] ?? { rest: UNKNOWN_SECONDS };
    const left = leaveOut[file] ?? [];
    const slow = Object.entries(known.slow ?? {}).filter(([name]) => !left.includes(name)).sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1));
    const whole = blocks(file).map((name) => name + " > ");
    const groups = whole.map((name) => ({ file, only: [name], seconds: slow.reduce((sum, [n, s]) => sum + (n.startsWith(name) ? s : 0), 1) }));
    const singles = [];
    for (const [name, seconds] of slow.filter(([n]) => !whole.some((w) => n.startsWith(w)))) {
      const fits = singles.find((g) => g.seconds + seconds <= size);
      if (fits) { fits.only.push(name); fits.seconds += seconds; } else singles.push({ file, only: [name], seconds });
    }
    groups.push(...singles);
    return [...groups, { file, except: [...groups.flatMap((g) => g.only), ...left], seconds: known.rest ?? UNKNOWN_SECONDS }];
  });
}

// Longest part first, each to the machine with the least to do. Every machine
// computes the same split from the same files and times.
export function share(all, count) {
  if (!Number.isInteger(count) || count < 1) throw new Error("shard count must be a whole number of at least 1, got " + count);
  if (all.length < count) throw new Error("only " + all.length + " parts for " + count + " shards; every shard needs at least one");
  const key = (p) => p.file + "\0" + (p.only?.[0] ?? "");
  const shards = Array.from({ length: count }, () => ({ parts: [], seconds: 0 }));
  for (const part of [...all].sort((a, b) => b.seconds - a.seconds || (key(a) < key(b) ? -1 : 1))) {
    const target = shards.reduce((best, s) => (s.seconds < best.seconds ? s : best), shards[0]);
    target.parts.push(part);
    target.seconds += part.seconds;
  }
  return shards;
}

// bun prints "group > test" and matches its -t pattern against "group test".
const quote = (name) => name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&").replace(/ > /g, " (?:> )?") + (name.endsWith(" > ") ? "" : "$");
const named = (names) => "(?:" + names.map(quote).join("|") + ")";
export const pattern = (part) => (part.only ? "^" + named(part.only) : part.except.length ? "^(?!" + named(part.except) + ")" : null);

const count = (text, re) => Number(re.exec(text)?.[1] ?? 0);

// What one bun run says it did. A part whose tests were all renamed matches none
// of them; the file's last part has run them under their new names.
export function read(part, code, text) {
  const none = /error: regex [^]* matched 0 tests\. Searched 1 file \(skipping (\d+) tests?\)/.exec(text);
  const ran = count(text, /^Ran (\d+) tests? across 1 file\./m);
  if (none && pattern(part)) return { ok: true, ran: 0, total: Number(none[1]) };
  const left = /^ (\d+) filtered out$/m.exec(text);
  // bun doesn't say how many it left out when the ones it ran are all marked skip.
  const unsaid = !left && pattern(part) && (part.only || ran === count(text, /^ (\d+) skip$/m));
  return { ok: code === 0 && ran > 0, ran, total: unsaid ? null : ran + Number(left?.[1] ?? 0) };
}

const clean = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");
export const label = (part) => part.file + (part.only ? " (" + part.only[0] + (part.only.length > 1 ? " and " + (part.only.length - 1) + " more" : "") + ")" : part.except.length ? " (the rest)" : "");

function runPart(part, { bun, flags, log, env }) {
  return new Promise((resolve) => {
    const only = pattern(part);
    const out = fs.openSync(log, "w");
    const began = Date.now();
    const child = spawn(bun, [...flags, "test", "--timeout=" + TEST_TIMEOUT_MS, "./" + part.file, ...(only ? ["-t", only] : [])], { cwd: ROOT, env, stdio: ["ignore", out, out] });
    const end = (code, signal, error) => {
      fs.closeSync(out);
      const text = clean(fs.readFileSync(log, "utf8"));
      fs.rmSync(log, { force: true });
      resolve({ part, text: error ? text + "\n" + error.message + "\n" : text, signal, seconds: (Date.now() - began) / 1000, ...read(part, error ? 1 : code, text) });
    };
    child.on("error", (e) => end(1, null, e));
    child.on("close", (code, signal) => end(code ?? 1, signal));
  });
}

export async function runAll(list, { atOnce, bun = "bun", flags = [], env = process.env, print = (s) => process.stdout.write(s + "\n") }) {
  const queue = [...list].sort((a, b) => b.seconds - a.seconds);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-tests-"));
  const done = [];
  const began = Date.now();
  let n = 0;
  await Promise.all(Array.from({ length: Math.min(atOnce, queue.length) }, async () => {
    while (queue.length) {
      const r = await runPart(queue.shift(), { bun, flags, env, log: path.join(dir, String(n++)) });
      done.push(r);
      const note = label(r.part) + ": " + (r.ok ? "" : "FAILED, ") + r.ran + (r.total === null ? "" : " of " + r.total) + " tests in " + r.seconds.toFixed(1) + "s" + (r.signal ? ", ended by " + r.signal : "") + ", done at " + ((Date.now() - began) / 1000).toFixed(0) + "s";
      print("::group::" + note + "\n" + r.text.trimEnd() + "\n::endgroup::");
    }
  }));
  fs.rmSync(dir, { recursive: true, force: true });
  const problems = [];
  const totals = new Map();
  for (const r of done) {
    if (!r.ok) problems.push(label(r.part));
    else if (r.total === null) continue;
    else if (totals.has(r.part.file) && totals.get(r.part.file) !== r.total) problems.push(r.part.file + " has " + r.total + " tests in one part and " + totals.get(r.part.file) + " in another");
    else totals.set(r.part.file, r.total);
  }
  return { done, problems, tests: done.reduce((sum, r) => sum + r.ran, 0), seconds: (Date.now() - began) / 1000 };
}

async function main(args) {
  const end = args.indexOf("--");
  const [argv, flags] = end < 0 ? [args, []] : [args.slice(0, end), args.slice(end + 1)];
  const opts = { "--at-once": String(os.availableParallelism()), "--shard": "1/1", "--times": TIMES, "--leave-out": "" };
  const places = [];
  let list = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--list") list = true;
    else if (argv[i] in opts) opts[argv[i]] = argv[++i];
    else if (argv[i].startsWith("--")) throw new Error("unknown option " + argv[i]);
    else places.push(argv[i]);
  }
  const [, shard, of] = /^(\d+)\/(\d+)$/.exec(opts["--shard"]) ?? [];
  if (!shard || Number(shard) < 1 || Number(shard) > Number(of)) throw new Error("--shard must look like 2/3, got " + opts["--shard"]);
  const atOnce = Number(opts["--at-once"]);
  if (!Number.isInteger(atOnce) || atOnce < 1) throw new Error("--at-once must be a whole number of at least 1");
  if (!places.length) throw new Error("name the test files or folders to run");
  const times = readTimes(opts["--times"]);
  const leaveOut = opts["--leave-out"] ? JSON.parse(fs.readFileSync(opts["--leave-out"], "utf8")) : {};
  const shards = share(parts(discover(places), times, { leaveOut }), Number(of));
  const mine = shards[Number(shard) - 1];
  console.log("shard " + shard + "/" + of + ": " + mine.parts.length + " parts, about " + Math.round(mine.seconds) + "s of tests, " + atOnce + " at once");
  if (list) return mine.parts.forEach((p) => console.log("  " + p.seconds.toFixed(1) + "s " + label(p)));
  const bun = process.versions.bun ? process.execPath : "bun";
  const { done, problems, tests, seconds } = await runAll(mine.parts, { atOnce, bun, flags });
  for (const r of done.filter((x) => !x.ok)) {
    const failed = [...new Set([...r.text.matchAll(/^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$/gm)].map((m) => m[1]))];
    console.log("\n" + label(r.part) + (failed.length ? "\n" : " failed without naming a test:\n" + r.text.trimEnd().split("\n").slice(-40).join("\n")));
    for (const name of failed) console.log("::error file=" + r.part.file + "::" + name);
  }
  for (const p of problems) console.log("::error::" + p);
  const late = done.filter((r) => r.seconds > 2 * r.part.seconds + 10).map((r) => label(r.part) + " took " + r.seconds.toFixed(0) + "s, the table says " + r.part.seconds.toFixed(0) + "s");
  if (late.length) console.log("::notice::The tests are divided unevenly; tools/ci/test-times.mjs renews the table. " + late.join("; "));
  const longest = [...done].sort((a, b) => b.seconds - a.seconds).slice(0, 5).map((r) => r.seconds.toFixed(0) + "s " + label(r.part));
  console.log("\n" + tests + " tests in " + done.length + " parts, " + seconds.toFixed(1) + "s; longest: " + longest.join("; "));
  if (problems.length) process.exitCode = 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch((e) => { console.error("run-tests: " + e.message); process.exitCode = 1; });
}
