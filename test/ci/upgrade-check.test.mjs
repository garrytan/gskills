import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { settleUpdateMode } from "../../lib/install/schedule.mjs";
import { gskillsPaths } from "../../lib/install/util.mjs";
import { choicesKept, expectedChoices, readChoices } from "../../tools/release/upgrade-check.mjs";
import { testDir } from "../install/helpers.mjs";

const OLD = { origin: null, channel: null, mode: "deterministic", openclaw_index: "auto", soak_hours: 24, interval_hours: 6, discovery_roots: [], auto_adopt_discovered: false };
const REMOVED = { enabled: false, backend: "cron", removed_at: "2026-12-26T00:00:00.000Z" };

// A home that holds an install's choices, as readChoices finds them.
function home({ config = {}, schedule = null } = {}) {
  const dir = testDir("upgrade-check");
  const files = { state: path.join(dir, ".gskills", "state.json"), sync: path.join(dir, ".gskills", "sync", "state.json") };
  fs.mkdirSync(path.dirname(files.sync), { recursive: true });
  const edit = (file, change) => { const doc = JSON.parse(fs.readFileSync(file, "utf8")); change(doc); fs.writeFileSync(file, JSON.stringify(doc)); };
  fs.writeFileSync(files.state, JSON.stringify({ disabled_skills: ["tool-loop-breaker"], sets: ["default"], level: 1, guard: { allow: { send_email: { by: "command" } }, lock: ["my_tool"] } }));
  fs.writeFileSync(files.sync, JSON.stringify({ config: { ...OLD, ...config }, schedule }));
  for (const f of ["mine.off", "follow/auto.off"]) { fs.mkdirSync(path.dirname(path.join(dir, ".gskills", f)), { recursive: true }); fs.writeFileSync(path.join(dir, ".gskills", f), ""); }
  const env = { HOME: dir, PATH: "" };
  return {
    read: () => readChoices(dir),
    settle: () => settleUpdateMode(gskillsPaths(env), env, { runner: () => ({ status: 1, stdout: "", stderr: "", error: null }) }),
    state: (change) => edit(files.state, change),
    sync: (change) => edit(files.sync, (s) => change(s.config)),
    counts: (choice) => { const f = path.join(dir, ".gskills", "telemetry", "choice.json"); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify({ schema: 1, choice, by: "install" })); },
    remove: (f) => fs.rmSync(path.join(dir, ".gskills", f)),
  };
}

describe("the choices an update must leave behind", () => {
  test.each([
    ["check-only", { config: { mode: "check-only" } }, "notify", "kept"],
    ["a removed schedule", { schedule: REMOVED }, "off", "kept"],
    ["a removed schedule and check-only", { config: { mode: "check-only" }, schedule: REMOVED }, "off", "kept"],
    ["no schedule at all", {}, "off", "assumed"],
  ])("%s from before gskills updates existed becomes what the updater records", (_, given, updates, updates_source) => {
    const h = home(given);
    const before = h.read();
    expect(expectedChoices(before)).toEqual({ ...before.choices, sync: { ...before.choices.sync, mode: "check-only", updates, updates_source } });
    expect(choicesKept(before, h.read())).toBe(false);
    h.settle();
    expect(choicesKept(before, h.read())).toBe(true);
    for (const wrong of [{ updates: "auto" }, { updates: "auto", mode: "deterministic" }, { updates: updates === "off" ? "notify" : "off" }, { updates_source: "user" }, { mode: "deterministic" }]) {
      h.sync((c) => Object.assign(c, wrong));
      expect(choicesKept(before, h.read()), JSON.stringify(wrong)).toBe(false);
      h.sync((c) => Object.assign(c, { mode: "check-only", updates, updates_source }));
    }
    expect(choicesKept(before, h.read())).toBe(true);
  });

  test("with the setting on both sides, it stays exactly as it was", () => {
    for (const config of [{ mode: "check-only", updates: "off", updates_source: "user" }, { mode: "check-only", updates: "notify", updates_source: "default" }, { updates: "auto", updates_source: "kept" }]) {
      const h = home({ config });
      const before = h.read();
      expect(expectedChoices(before)).toEqual(before.choices);
      h.settle();
      expect(choicesKept(before, h.read())).toBe(true);
      h.sync((c) => { c.updates = c.updates === "auto" ? "notify" : "auto"; });
      expect(choicesKept(before, h.read())).toBe(false);
    }
  });

  test("usage counts that an update turns on, or that lose their saved off, fail", () => {
    const h = home({ config: { mode: "check-only" } });
    const never = h.read();
    h.settle();
    expect(choicesKept(never, h.read())).toBe(true);
    for (const on of ["anonymous", "community"]) { h.counts(on); expect(choicesKept(never, h.read()), on).toBe(false); }
    h.counts("off");
    const off = h.read();
    expect(choicesKept(off, h.read())).toBe(true);
    h.counts("anonymous");
    expect(choicesKept(off, h.read())).toBe(false);
    h.remove("telemetry/choice.json");
    expect(choicesKept(off, h.read())).toBe(false);
  });

  test("any other lost choice still fails", () => {
    const lose = {
      "a skill back on": (h) => h.state((s) => { s.disabled_skills = []; }),
      "a removed set back": (h) => h.state((s) => { s.sets.push("legal"); }),
      "another level": (h) => h.state((s) => { s.level = 2; }),
      "an allowed tool gone": (h) => h.state((s) => { s.guard.allow = {}; }),
      "a locked tool gone": (h) => h.state((s) => { delete s.guard.lock; }),
      "another channel": (h) => h.sync((c) => { c.channel = "main"; }),
      "an unknown setting": (h) => h.sync((c) => { c.surprise = true; }),
      "autosave back on": (h) => h.remove("mine.off"),
      "following back on": (h) => h.remove("follow/auto.off"),
    };
    for (const [what, change] of Object.entries(lose)) {
      const h = home({ config: { mode: "check-only" } });
      const before = h.read();
      h.settle();
      expect(choicesKept(before, h.read()), what).toBe(true);
      change(h);
      expect(choicesKept(before, h.read()), what).toBe(false);
    }
  });
});
