#!/usr/bin/env node
// Installs a published release, updates it to the checked-out release candidate
// with the updater that release shipped, and fails on a refused update, a lost
// edit or a changed opt-out. It also kills an update part way and finishes it with a
// second gskills sync, then goes back to the old release with that release's own
// installer. Nothing is published: the install has its own temporary home and reads
// a local copy of this repository.
//   node tools/release/upgrade-check.mjs --from stable --tag vX.Y.Z --manifest FILE
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), "../..");
const ORIGIN = "https://github.com/garrytan/gskills.git";
const KILL_STEPS = ["runtime", "skills", "receipt"];
const KILL_STEP = "GSKILLS_UPGRADE_CHECK_KILL_STEP";
const KILLER = "GSKILLS_UPGRADE_CHECK_PID";
const OWN = "upgrade-check-own-skill";
const NOTE = "upgrade-check-notes.md";

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...opts });
  return { status: r.status, stdout: r.stdout ?? "", out: (r.stdout ?? "") + (r.stderr ?? "") + (r.error ? r.error.message : "") };
};
const must = (cmd, args, opts) => {
  const r = run(cmd, args, opts);
  if (r.status !== 0) throw new Error([path.basename(cmd), ...args].join(" ").slice(0, 200) + " exited " + r.status + "\n" + r.out.slice(-3000));
  return r.stdout.trim();
};
const git = (...args) => must("git", ["-C", ROOT, ...args]);
// The version tag of the release a commit was published as.
const oldTag = (commit) => git("tag", "--points-at", commit).split("\n").find((t) => /^v\d/.test(t)) ?? "stable";
const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));

function files(dir) {
  const out = {};
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) { const f = path.join(e.parentPath, e.name); out[path.relative(dir, f)] = fs.readFileSync(f, "base64"); }
  }
  return out;
}

// A local copy of the repository. stable names the old release until publish().
function makeOrigin(tmp, from) {
  const dir = path.join(tmp, "origin.git");
  must("git", ["clone", "-q", "--bare", "--shared", ROOT, dir]);
  const tag = (...args) => must("git", ["-C", dir, "-c", "user.name=upgrade-check", "-c", "user.email=upgrade-check@example.com", "tag", "-f", ...args]);
  tag("-a", "stable", "-m", "stable", from + "^{commit}");
  return {
    dir,
    publish({ tag: name, commit, manifest }) {
      tag("-a", name, "-m", name, commit);
      tag("manifest/" + name, must("git", ["-C", dir, "hash-object", "-w", manifest]));
      tag("-a", "stable", "-m", "Stable release " + name, commit);
    },
  };
}

function makeHome(tmp, origin) {
  const home = path.join(tmp, "home");
  const bin = path.join(tmp, "bin");
  for (const d of [bin, path.join(home, ".claude"), path.join(home, ".codex")]) fs.mkdirSync(d, { recursive: true });
  for (const tool of ["node", "bun", "git", "claude", "codex"]) {
    const found = run("sh", ["-c", "command -v " + tool]).stdout.trim();
    if (!found) throw new Error(tool + " is not on PATH");
    fs.symlinkSync(fs.realpathSync(found), path.join(bin, tool));
  }
  fs.writeFileSync(path.join(home, ".gitconfig"), '[url "file://' + origin.dir + '"]\n\tinsteadOf = ' + ORIGIN + "\n[user]\n\tname = upgrade-check\n\temail = upgrade-check@example.com\n");
  // A lasting machine outside Europe, where a first install turns usage counts on:
  // an update that took this install for a new one would turn them on too. They
  // could only reach a closed port here.
  const machine = path.join(tmp, "machine");
  fs.mkdirSync(path.join(machine, "proc"), { recursive: true });
  fs.writeFileSync(path.join(machine, "proc", "mounts"), "/dev/sda1 / ext4 rw 0 0\n");
  const lasting = { TZ: "America/Los_Angeles", GSKILLS_TELEMETRY_URL: "http://127.0.0.1:9/", GSKILLS_TELEMETRY_TEST_ROOT: machine };
  // CI=true keeps gskills from looking for a new version in a process of its own,
  // which would still write here while the next step replaces this home.
  const env = { CI: "true", ...lasting, HOME: home, USER: "upgrade-check", LOGNAME: "upgrade-check", SHELL: "/bin/sh", LANG: "C.UTF-8", TERM: "dumb", PATH: [path.join(home, ".bun", "bin"), bin, "/usr/local/bin", "/usr/bin", "/bin"].join(":") };
  return { home, env, skills: path.join(home, ".gskills", "skills"), gskills: (args, extra = {}) => run("gskills", args, { cwd: home, env: { ...env, ...extra } }) };
}

// v1.1.1 removed daily_cap_attempts, daily_cap_usd and dispatch_cmd with the background merges they controlled, so an update may drop them.
export function readChoices(home) {
  const s = readJson(path.join(home, ".gskills", "state.json"));
  const sync = readJson(path.join(home, ".gskills", "sync", "state.json"));
  const counts = path.join(home, ".gskills", "telemetry", "choice.json");
  return {
    choices: JSON.parse(JSON.stringify({ counts: fs.existsSync(counts) ? fs.readFileSync(counts, "utf8") : null, off: s.disabled_skills, sets: s.sets, level: s.level, allow: s.guard?.allow, lock: s.guard?.lock, sync: { ...sync.config, track_channel_explicit: undefined, daily_cap_attempts: undefined, daily_cap_usd: undefined, dispatch_cmd: undefined }, files: ["mine.off", "follow/auto.off"].filter((f) => fs.existsSync(path.join(home, ".gskills", f))) })),
    schedule: sync.schedule ?? null,
  };
}

// The choices an update must leave behind. v1.2.0 brought gskills updates
// off|notify|auto, and an update from an older version records what that install
// did: off when its schedule was removed or never made, notify when it was
// check-only. Written out here instead of taken from the updater, so a mistake
// there fails the check. Everything else stays as it was, usage counts included:
// with no choice saved they are off, and an update must not save one.
export function expectedChoices({ choices, schedule }) {
  if (choices.sync.updates != null) return choices;
  const settled = (updates, updates_source) => ({ ...choices, sync: { ...choices.sync, mode: "check-only", updates, updates_source } });
  if (schedule?.removed_at) return settled("off", "kept");
  if (choices.sync.mode === "check-only") return settled("notify", "kept");
  return schedule ? choices : settled("off", "assumed");
}

export const choicesKept = (before, after) => isDeepStrictEqual(after.choices, expectedChoices(before));

function check(from, { tag, manifest, commit }) {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "gskills-upgrade-check-"));
  const problems = [];
  const expect = (ok, what, detail = "") => { console.log((ok ? "  ok    " : "  FAIL  ") + what); if (!ok) problems.push(what + (detail ? "\n" + String(detail).slice(-3000) : "")); };
  try {
    const origin = makeOrigin(tmp, from);
    const h = makeHome(tmp, origin);
    const checkout = path.join(h.home, "gskills");
    must("git", ["clone", "-q", ORIGIN, checkout], { env: h.env });
    must("git", ["-C", checkout, "checkout", "-q", from], { env: h.env });
    must(path.join(checkout, "install.mjs"), ["--yes", "--no-schedule"], { cwd: checkout, env: h.env });

    for (const args of [["skills", "off", "tool-loop-breaker"], ["remove", "legal", "--yes"], ["guard", "allow", "send_email"], ["guard", "lock", "my_tool"], ["level", "1"], ["mine", "autosave", "off"], ["follow", "auto", "off"], ["sync", "config", "--mode", "check-only"], ...(fs.existsSync(path.join(checkout, "lib", "install", "telemetry.mjs")) ? [["telemetry", "off"]] : [])]) {
      const r = h.gskills(args);
      if (r.status !== 0) throw new Error("gskills " + args.join(" ") + " exited " + r.status + "\n" + r.out.slice(-2000));
    }
    // Edit every installed skill the candidate changes, and one it leaves alone.
    const changed = new Set(git("diff", "--name-only", from + "^{commit}", commit, "--", "skills").split("\n").map((f) => f.split("/")[1]));
    const installed = fs.readdirSync(h.skills).filter((n) => fs.existsSync(path.join(h.skills, n, "SKILL.md"))).sort();
    const same = installed.find((n) => !changed.has(n));
    const edited = installed.filter((n) => changed.has(n) || n === same);
    for (const n of edited) {
      const f = path.join(h.skills, n, "SKILL.md");
      const text = fs.readFileSync(f, "utf8");
      // The description is the line a release is most likely to change too.
      fs.writeFileSync(f, text.replace(/^description:(.*)$/m, "# UPGRADE-CHECK-TOP " + n + "\n$&").trimEnd() + "\n\nUPGRADE-CHECK-END " + n + "\n");
      fs.writeFileSync(path.join(h.skills, n, NOTE), "UPGRADE-CHECK-NOTE " + n + "\n");
    }
    fs.mkdirSync(path.join(h.skills, OWN));
    fs.writeFileSync(path.join(h.skills, OWN, "SKILL.md"), '---\nname: ' + OWN + '\nversion: 1.0.0\ndescription: "A skill the user wrote."\n---\n# Mine\n');
    const before = files(h.skills);
    const choices = readChoices(h.home);
    console.log(from + " installed: " + installed.length + " skills, " + edited.length + " edited");

    const kept = (when) => {
      const now = files(h.skills);
      const lost = edited.filter((n) => {
        const text = Buffer.from(now[path.join(n, "SKILL.md")] ?? "", "base64").toString();
        return !text.includes("UPGRADE-CHECK-TOP " + n + "\n") || !text.includes("UPGRADE-CHECK-END " + n + "\n") || now[path.join(n, NOTE)] !== before[path.join(n, NOTE)];
      });
      expect(!lost.length, when + ": every edit is still in place", lost.join(", "));
      expect(now[path.join(OWN, "SKILL.md")] === before[path.join(OWN, "SKILL.md")], when + ": the user's own skill is untouched");
      const after = readChoices(h.home);
      expect(choicesKept(choices, after), when + ": every opt-out is unchanged, usage counts are " + (after.choices.counts ?? "off, with no choice saved").trim(), "expected " + JSON.stringify(expectedChoices(choices)) + "\nfound    " + JSON.stringify(after.choices));
    };
    const updated = (when, r) => {
      // 4 and 6 mean the update is in and some edits wait for the user.
      expect([0, 4, 6].includes(r.status), when + ": gskills sync finishes", "exit " + r.status + "\n" + r.out);
      const receipt = readJson(path.join(h.home, ".gskills", "install-receipt.json"));
      expect(JSON.stringify(receipt).includes(commit), when + ": the candidate is installed");
      const doctor = h.gskills(["doctor"]);
      expect(doctor.status === 0, when + ": gskills doctor passes", doctor.out);
      kept(when);
    };
    origin.publish({ tag, commit, manifest });
    const saved = path.join(tmp, "before-update");
    fs.cpSync(h.home, saved, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    for (const step of KILL_STEPS) {
      const killed = h.gskills(["sync"], { BUN_OPTIONS: "--preload=" + SELF, [KILL_STEP]: step, [KILLER]: String(process.pid) });
      const note = path.join(h.home, ".gskills", "install-unfinished.json");
      expect(killed.status === null && fs.existsSync(note) && readJson(note).step === step, "the update was killed in its " + step + " step", killed.out);
      updated("second sync after a kill in " + step, h.gskills(["sync"]));
      fs.rmSync(h.home, { recursive: true, force: true });
      fs.cpSync(saved, h.home, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    }
    // Once as on a person's own machine: with CI set, gskills never turns usage
    // counts on, so the updates above can't show it. A look for a new version that
    // seems to have just started keeps the next one away.
    fs.writeFileSync(path.join(h.home, ".gskills", "sync", "update-check.json"), JSON.stringify({ started_at: new Date().toISOString() }) + "\n");
    updated("update", h.gskills(["sync"], { CI: "" }));
    const old = git("rev-parse", from + "^{commit}");
    const back = run(path.join(checkout, "install.mjs"), ["--release", from === "stable" ? oldTag(old) : from, "--expect-commit", old, "--yes", "--no-schedule"], { cwd: checkout, env: h.env });
    expect(back.status === 0 && JSON.stringify(readJson(path.join(h.home, ".gskills", "install-receipt.json"))).includes(old), "going back: the old release installs over the candidate", back.out);
    const doctor = h.gskills(["doctor"]);
    expect(doctor.status === 0, "going back: gskills doctor passes", doctor.out);
    kept("going back");
  } catch (e) {
    expect(false, "the check ran to its end", e.stack);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return problems;
}

function main(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = { "--from": "from", "--tag": "tag", "--manifest": "manifest" }[argv[i]];
    if (!key || !argv[i + 1]) { o.tag = null; break; }
    o[key] = argv[i + 1];
  }
  if (!o.from || !o.tag || !o.manifest) { console.error("usage: node tools/release/upgrade-check.mjs --from TAG --tag vX.Y.Z --manifest FILE"); return 2; }
  const commit = git("rev-parse", "HEAD");
  const manifest = path.resolve(o.manifest);
  if (readJson(manifest).commit !== commit) { console.error("GSKILLS_UPGRADE_CHECK_FAILED: the manifest is not for " + commit); return 1; }
  const problems = check(o.from, { tag: o.tag, manifest, commit });
  for (const p of problems) console.error("GSKILLS_UPGRADE_CHECK_FAILED: " + p);
  return problems.length ? 1 : 0;
}

// Preloaded into the updater with BUN_OPTIONS: kills it and the installer it runs,
// as a crash or a power cut would, once the installer starts the named step. When
// only skills changed, the updater installs in its own process, under this check.
function killAt(step) {
  const rename = fs.renameSync;
  fs.renameSync = function renameSync(from, to, ...rest) {
    const result = rename.call(this, from, to, ...rest);
    if (String(to).endsWith("install-unfinished.json")) {
      const j = JSON.parse(fs.readFileSync(to, "utf8"));
      if (j.step === step) {
        if (process.ppid !== Number(process.env[KILLER])) process.kill(process.ppid, "SIGKILL");
        process.kill(process.pid, "SIGKILL");
      }
    }
    return result;
  };
}

if (process.env[KILL_STEP]) killAt(process.env[KILL_STEP]);
else if (process.argv[1] && path.resolve(process.argv[1]) === SELF) process.exit(main(process.argv.slice(2)));
