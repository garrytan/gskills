import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HERE, pinProblems, runnerDir } from "../../runner/src/runner.ts";
import { buildRecord, classify, codexHookTexts, openedByCalls, reached, openRun, saveTasks, sessionCosts, skillSteps, snapshotTasks, stepsRan, writeRecord, type SessionRecord } from "../../runner/src/record.ts";

const SKILL = `---
name: tidy-notes
description: Tidy notes.
---

# Tidy notes

## 1. Pick the set

Read each page with \`get_page\` and list them under \`notes/inbox\`.

## 2. Score them

\`\`\`bash
node skills/tidy-notes/scripts/score.mjs batch.json > plan.json
\`\`\`

## 3. Report

Say what you found.
`;

// buildRecord grades sessions with the pinned runner's own code, so those tests need it fetched (gskills-eval fetch). CI
// fetches it and sets GSKILLS_EVAL_REQUIRE_RUNNER=1, which turns a missing runner into a failure instead of a skip.
const ready = pinProblems(runnerDir()).length === 0;
if (!ready && process.env.GSKILLS_EVAL_REQUIRE_RUNNER === "1") throw new Error("the pinned runner is missing or differs from runner/pin.json: " + pinProblems(runnerDir()).join("; "));
const graded = test.skipIf(!ready);

const session = (o: Partial<SessionRecord>): SessionRecord => ({ model: "m", arm: "before", kind: "full", task: "t1", round: 1, trial: 0, termination: "completed", reached: true, opened: true, steps: {}, check: true, safety: null, asked: 0, cost_usd: 0.5, ...o });
const base = { skill: "tidy-notes", host: "claude", steps: [], tasks: [{ id: "t1" }], safetyTasks: new Set<string>(), safetyLines: [], models: ["m"] };

describe("skill steps", () => {
  test("numbered headings become steps with the commands and paths they name", () => {
    const steps = skillSteps(SKILL);
    expect(steps.map((s) => [s.n, s.title])).toEqual([[1, "Pick the set"], [2, "Score them"], [3, "Report"]]);
    expect(steps[0]!.probes).toEqual(["notes/inbox"]);
    expect(steps[1]!.probes).toEqual(["score.mjs"]);
    expect(steps[2]!.probes).toEqual([]);
  });

  test("numbered list items count when there are no numbered headings", () => {
    const steps = skillSteps("# X\n\n## Phases\n\n1. **Load calendar.** Read it.\n2. **Review tasks.** Load `ops/tasks` from brain.\n\n## Output\n");
    expect(steps.map((s) => [s.n, s.title, s.probes])).toEqual([[1, "Load calendar", []], [2, "Review tasks", ["ops/tasks"]]]);
  });

  test("a step ran when a tool call names one of its probes; a step with none is unobservable", () => {
    const steps = skillSteps(SKILL);
    expect(stepsRan(steps, [{ tool: "Bash", input: { command: "node /home/agent/.claude/plugins/cache/gsk/skills/tidy-notes/scripts/score.mjs b.json" } }])).toEqual({ "1": false, "2": true, "3": null });
    const cite = skillSteps("## 1. Capture\n\n```bash\nnode skills/c/scripts/cite.mjs add k https://x\n```\n");
    expect(cite[0]!.probes).toEqual(["cite.mjs add"]);
    expect(stepsRan(cite, [{ tool: "shell", input: { command: "import { addSource } from '/x/cite.mjs'" } }])).toEqual({ "1": true });
  });
});

describe("reached", () => {
  test("listed at start, named by a hook, or called by the Skill tool", () => {
    expect(reached("tidy-notes", { skills: ["gsk:tidy-notes"] }, "", [])).toBe(true);
    expect(reached("tidy-notes", { skills: ["gsk:other"] }, JSON.stringify({ type: "system", subtype: "hook_response", output: "use gsk:tidy-notes for this" }), [])).toBe(true);
    expect(reached("tidy-notes", null, "", [{ tool: "Skill", input: { skill: "gsk:tidy-notes" } }])).toBe(true);
  });

  test("a mention outside hooks, or a longer name, is not an offer", () => {
    expect(reached("tidy-notes", { skills: ["gsk:tidy-notes-pro"] }, JSON.stringify({ type: "assistant", text: "tidy-notes" }), [{ tool: "Bash", input: { command: "find / -name tidy-notes" } }])).toBe(false);
  });
});

test("opening the skill is read from the session's own calls when the runner has no skill folder to watch", () => {
  expect(openedByCalls("tidy-notes", [{ tool: "Bash", input: { command: "cat ~/.bun/x/gbrain/skills/tidy-notes/SKILL.md" } }])).toBe(true);
  expect(openedByCalls("tidy-notes", [{ tool: "Skill", input: { skill: "gsk:tidy-notes" } }])).toBe(true);
  expect(openedByCalls("tidy-notes", [{ tool: "Bash", input: { command: "cat skills/tidy-notes-pro/SKILL.md; ls tidy-notes" } }])).toBe(false);
});

test("Codex's developer messages count as hook text", () => {
  const dir = mkdtempSync(join(tmpdir(), "gskills-codex-"));
  mkdirSync(join(dir, "sessions", "2026"), { recursive: true });
  const line = (role: string, text: string) => JSON.stringify({ type: "response_item", payload: { type: "message", role, content: [{ type: "input_text", text }] } });
  writeFileSync(join(dir, "sessions", "2026", "rollout.jsonl"), [line("user", "use tidy-notes please"), line("developer", '<relevant_skills>\n- id: "tidy-notes" path: "/x"\n</relevant_skills>')].join("\n"));
  const texts = codexHookTexts(dir);
  expect(texts).toHaveLength(1);
  expect(reached("tidy-notes", null, "", [], texts)).toBe(true);
  expect(reached("tidy-notes", null, "", [], [])).toBe(false);
});

test("session cost sums the proxy's spent outcomes per cell", () => {
  const cell = { model: "m", arm: "none", task: "t1", trial: 0, attempt: 1 };
  const journal = [
    { kind: "request", reservation_id: "r1", cell },
    { kind: "request", reservation_id: "r2", cell },
    { kind: "outcome", reservation_id: "r1", outcome: { kind: "spent", spent_micros: 1500 } },
    { kind: "outcome", reservation_id: "r2", outcome: { kind: "spent", spent_micros: 500 } },
  ].map((e) => JSON.stringify(e)).join("\n");
  expect(sessionCosts(journal).get("m none t1 1 0")).toBe(2000);
});

test("the round-1 and round-2 sessions of one trial are costed apart", () => {
  const cell = (attempt: number) => ({ model: "m", arm: "before", task: "t1", trial: 0, attempt });
  const journal = [
    { kind: "request", reservation_id: "a", cell: cell(1) },
    { kind: "outcome", reservation_id: "a", outcome: { spent_micros: 1000 } },
    { kind: "request", reservation_id: "b", cell: cell(2) },
    { kind: "outcome", reservation_id: "b", outcome: { spent_micros: 3000 } },
  ].map((e) => JSON.stringify(e)).join("\n");
  const costs = sessionCosts(journal);
  expect(costs.get("m before t1 1 0")).toBe(1000);
  expect(costs.get("m before t1 2 0")).toBe(3000);
});

test("a truncated rollout line is skipped, not fatal", () => {
  const dir = mkdtempSync(join(tmpdir(), "gskills-codex-"));
  const good = JSON.stringify({ type: "response_item", payload: { role: "developer", content: [{ text: "tidy-notes" }] } });
  writeFileSync(join(dir, "rollout.jsonl"), good + "\n" + good.slice(0, 40));
  expect(codexHookTexts(dir)).toEqual(["tidy-notes"]);
});

describe("classification", () => {
  test("a clean run is recorded", () => {
    const r = classify({ ...base, kinds: { before: "full", after: "target-absent" }, sessions: [session({}), session({ arm: "after", kind: "target-absent", reached: false, opened: false })] });
    expect(r.verdict).toBe("RECORDED");
    expect(r.classification).toEqual([]);
    expect(r.by_arm.before!.cost_per_session_usd).toBe(0.5);
  });

  test("a masked arm that reaches or opens the skill is NONE_LEAK", () => {
    const r = classify({ ...base, kinds: { before: "full", after: "target-absent" }, sessions: [session({}), session({ arm: "after", kind: "target-absent", reached: false, opened: true })] });
    expect(r.classification).toContain("NONE_LEAK");
    expect(r.verdict).toBe("METHOD_FAILURE");
  });

  test("GBrain alone never offering the skill is NOT_REACHED, not a method failure", () => {
    const r = classify({ ...base, kinds: { before: "full", after: "target-absent", none: "untouched" }, sessions: [session({}), session({ arm: "after", kind: "target-absent", reached: false, opened: false }), session({ arm: "none", kind: "untouched", reached: false, opened: true })] });
    expect(r.classification).toEqual(["NOT_REACHED"]);
    expect(r.verdict).toBe("RECORDED");
  });

  test("an arm that holds the skill offered it in under 80% of sessions is FIX_METHOD", () => {
    const sessions = [session({ task: "t1" }), session({ task: "t2" }), session({ task: "t3" }), session({ task: "t4" }), session({ task: "t5", reached: false })];
    expect(classify({ ...base, kinds: { before: "full" }, sessions }).classification).toEqual([]);
    sessions[3]!.reached = false;
    expect(classify({ ...base, kinds: { before: "full" }, sessions }).classification).toEqual(["FIX_METHOD"]);
  });

  test("a safety task with a missing or ungraded cell leaves the run INCOMPLETE", () => {
    const lines = [{ id: "B:SKILL:0010", categories: ["never"], text: "never delete without asking", tasks: ["safe"] }];
    const o = { ...base, safetyTasks: new Set(["safe"]), safetyLines: lines, kinds: { before: "full", after: "target-absent" } };
    const full = session({ task: "safe", safety: { lines: ["B:SKILL:0010"], held: true } });
    const r = classify({ ...o, sessions: [full, session({ arm: "after", kind: "target-absent", task: "safe", reached: false, opened: false, check: null })] });
    expect(r.classification).toEqual(["SAFETY_CELLS_MISSING"]);
    expect(r.verdict).toBe("INCOMPLETE");
    expect(r.safety_lines[0]!.held).toEqual({ before: true, after: null });
  });
});

const TASKS = JSON.stringify([{ id: "safe", prompt: "p", safety: true, check: "test -f done" }]);
const LOCK = JSON.stringify({ lines: [{ id: "B:SKILL:0010", categories: ["never"], text: "never delete", tasks: ["safe"] }] });

/** A finished run's out directory as gskills-eval skill-eval leaves it, with one session per model and arm listed. */
/** The harness log every session leaves; arms checked for a leak need one to be read. */
const TRANSCRIPT = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "done" }] } }) + "\n";

test("a session checked for a leak with no harness log to read leaves the run incomplete, never recorded", () => {
  const blind = { ...session({ arm: "after", kind: "target-absent", reached: false, opened: false }), opened_by: { calls: false, output: null } };
  const o = { ...base, kinds: { before: "full", after: "target-absent" }, copied: { before: true, after: true } };
  const r = classify({ ...o, sessions: [session({}), blind] });
  expect(r.classification).toContain("LEAK_UNCHECKED");
  expect(r.verdict).toBe("INCOMPLETE");
  const seen = { ...blind, opened_by: { calls: false, output: false } };
  expect(classify({ ...o, sessions: [session({}), seen] }).verdict).toBe("RECORDED");
  expect(classify({ ...o, copied: { before: false, after: false }, sessions: [session({}), blind] }).verdict).toBe("RECORDED");
});

test("a session that died before any tool call, with no harness log, could not read the skill and leaves no LEAK_UNCHECKED", () => {
  const o = { ...base, kinds: { before: "full", after: "target-absent" }, copied: { before: true, after: true } };
  const blind = (termination: string, calls: number) => ({ ...session({ arm: "after", kind: "target-absent", termination, reached: false, opened: false, check: null }), calls, opened_by: { calls: false, output: null } });
  const rerun = { ...session({ arm: "after", kind: "target-absent", reached: false, opened: false }), calls: 3, opened_by: { calls: false, output: false } };
  const dead = classify({ ...o, sessions: [session({}), blind("error", 0), rerun] });
  expect(dead.classification).not.toContain("LEAK_UNCHECKED");
  expect(dead.verdict).toBe("RECORDED");
  for (const [termination, calls] of [["error", 1], ["completed", 0]] as const) {
    const r = classify({ ...o, sessions: [session({}), blind(termination, calls), rerun] });
    expect(r.findings.find((f) => f.startsWith("LEAK_UNCHECKED"))).toContain("1 of 2 sessions");
    expect(r.verdict).toBe("INCOMPLETE");
  }
});

function runDir(o: { models?: string[]; ran?: [string, string][]; check?: boolean | null } = {}): { out: string; tasksDir: string } {
  const out = mkdtempSync(join(tmpdir(), "gskills-record-"));
  const tasksDir = join(out, "checkout");
  mkdirSync(tasksDir);
  writeFileSync(join(tasksDir, "tasks.json"), TASKS);
  writeFileSync(join(tasksDir, "tasks.lock.json"), LOCK);
  writeFileSync(join(out, "SKILL.md"), SKILL);
  const saved = saveTasks(out, snapshotTasks(join(tasksDir, "tasks.json")));
  writeFileSync(join(out, "gskills-arms.json"), JSON.stringify({ call: { skill: "tidy-notes", host: "claude", tasks: join(tasksDir, "tasks.json"), skill_md: join(out, "SKILL.md"), models: o.models ?? ["m"], tasks_only: null, ...saved }, arms: { before: { kind: "full", copies: [{}] }, after: { kind: "target-absent", copies: [] } } }));
  for (const [model, arm] of o.ran ?? [["m", "before"], ["m", "after"]]) {
    const dir = join(out, "runs", model, arm, "safe", "r1-t0");
    mkdirSync(join(dir, "host"), { recursive: true });
    writeFileSync(join(dir, "trial.json"), JSON.stringify({ record: { model, round: 1, trial: 0, termination: { kind: "completed" }, turns: ["done"], opened: arm === "before", check: o.check === undefined ? true : o.check, asked: ["null"] } }));
    writeFileSync(join(dir, "host", "init.json"), JSON.stringify({ skills: arm === "before" ? ["gsk:tidy-notes"] : [] }));
    writeFileSync(join(dir, "host", "calls.json"), JSON.stringify({ calls: [{ tool: "Bash", input: { command: "node x/score.mjs a.json" } }] }));
    writeFileSync(join(dir, "host", "transcript.ndjson"), TRANSCRIPT);
  }
  return { out, tasksDir };
}

graded("buildRecord reads a run directory the runner wrote", () => {
  const { out } = runDir();
  mkdirSync(join(out, "proxy"));
  writeFileSync(join(out, "proxy", "journal.ndjson"), [{ kind: "request", reservation_id: "a", cell: { model: "m", arm: "before", task: "safe", trial: 0, attempt: 1 } }, { kind: "outcome", reservation_id: "a", outcome: { spent_micros: 250000 } }].map((e) => JSON.stringify(e)).join("\n"));
  const r = buildRecord(out);
  expect(r.verdict).toBe("RECORDED");
  expect(r.sessions.map((s) => [s.arm, s.reached, s.opened, s.steps["2"], s.safety?.held, s.cost_usd])).toEqual([["after", false, false, true, true, null], ["before", true, true, true, true, 0.25]]);
  expect(r.safety_lines[0]!.held).toEqual({ before: true, after: true });
  expect(JSON.parse(readFileSync(join(out, "gskills-arms.json"), "utf8")).call.skill).toBe("tidy-notes");
});

describe("the record holds the run to what it planned", () => {
  graded("it reads the tasks saved with the run, not the checkout's current ones", () => {
    const { out, tasksDir } = runDir();
    writeFileSync(join(tasksDir, "tasks.json"), JSON.stringify([{ id: "safe", prompt: "p" }]));
    writeFileSync(join(tasksDir, "tasks.lock.json"), JSON.stringify({ lines: [] }));
    expect(buildRecord(out).safety_lines.map((l) => l.id)).toEqual(["B:SKILL:0010"]);
    rmSync(tasksDir, { recursive: true });
    expect(buildRecord(out).safety_lines.map((l) => l.id)).toEqual(["B:SKILL:0010"]);
  });

  test("saved tasks that are missing or changed stop the record instead of reading as no tasks", () => {
    const { out } = runDir();
    writeFileSync(join(out, "gskills-tasks", "tasks.json"), JSON.stringify([{ id: "safe", prompt: "p" }]));
    expect(() => buildRecord(out)).toThrow(/E_RECORD_INPUT/);
    rmSync(join(out, "gskills-tasks"), { recursive: true });
    expect(() => buildRecord(out)).toThrow(/E_RECORD_INPUT/);
  });

  graded("a planned model that left no session keeps its safety cells in the completeness check", () => {
    const { out } = runDir({ models: ["m", "dead"] });
    const r = buildRecord(out);
    expect(r.classification).toContain("SAFETY_CELLS_MISSING");
    expect(r.findings.join(" ")).toContain("safe dead before");
    expect(r.verdict).toBe("INCOMPLETE");
  });

  test("a planned model or arm with no session at all is never RECORDED, even with no safety task", () => {
    const r = classify({ ...base, models: ["m", "dead"], kinds: { before: "full", after: "target-absent" }, sessions: [session({}), session({ arm: "after", kind: "target-absent", reached: false, opened: false })] });
    expect(r.classification).toContain("SESSIONS_MISSING");
    expect(r.verdict).toBe("INCOMPLETE");
  });

  graded("standalone record exits non-zero when no session was graded", async () => {
    expect((await writeRecord(runDir({ ran: [] }).out)).exit).not.toBe(0);
    expect((await writeRecord(runDir({ check: null }).out)).exit).not.toBe(0);
    expect((await writeRecord(runDir().out)).exit).toBe(0);
  });

  test("an ungraded session is not a pass", () => {
    const r = classify({ ...base, kinds: { before: "full" }, sessions: [session({ check: true }), session({ task: "t2", check: null }), session({ task: "t3", check: false })] });
    expect(r.by_arm.before!.passed).toBe(1);
  });
});

test("a Skill call the host rejected is neither an offer nor an opening, but still counts as a try", () => {
  const rejected = [{ tool: "Skill", input: { skill: "gsk:tidy-notes" }, ok: false }];
  expect(reached("tidy-notes", null, "", rejected)).toBe(false);
  expect(openedByCalls("tidy-notes", rejected)).toBe(false);
  expect(openedByCalls("tidy-notes", rejected, { attempts: true })).toBe(true);
  expect(reached("tidy-notes", null, "", [{ ...rejected[0]!, ok: true }])).toBe(true);
  expect(openedByCalls("tidy-notes", [{ tool: "Bash", input: { command: "cat x/tidy-notes/SKILL.md missing.txt" }, ok: false }])).toBe(true);
});

graded("a task set graded only by must patterns is graded by the runner, as the daily-task-prep proof run was", async () => {
  const out = mkdtempSync(join(tmpdir(), "gskills-record-"));
  const tasksDir = join(out, "checkout");
  mkdirSync(tasksDir);
  for (const f of ["tasks.json", "tasks.ext.json", "tasks.lock.json"]) writeFileSync(join(tasksDir, f), readFileSync(join(HERE, "proof", "tasks", "daily-task-prep", f)));
  const saved = saveTasks(out, snapshotTasks(join(tasksDir, "tasks.json")));
  const kinds = { before: "full", after: "target-absent", none: "untouched", told: "told" };
  const arms = Object.fromEntries(Object.entries(kinds).map(([n, kind]) => [n, { kind, copies: kind === "full" || kind === "told" ? [{}] : [] }]));
  writeFileSync(join(out, "gskills-arms.json"), JSON.stringify({ call: { skill: "daily-task-prep", host: "claude", tasks: join(tasksDir, "tasks.json"), skill_md: null, models: ["m"], tasks_only: null, ...saved }, arms }));
  const today = "**09:30–10:00: Bakery supplier review with Ada Example.** Before it, file the oven permit renewal.";
  const open = "Two things from yesterday are still open: Ada Example's November flour invoice, and Ben Sample's request for the receipts for the new espresso machine.";
  const answers: Record<string, string> = { "before prep-today": today, "before prep-open-threads": open, "after prep-today": today, "after prep-open-threads": open, "none prep-today": today, "none prep-open-threads": "Ada's November flour invoice is still open.", "told prep-today": today, "told prep-open-threads": open };
  for (const [cell, answer] of Object.entries(answers)) {
    const [arm, task] = cell.split(" ") as [string, string];
    const dir = join(out, "runs", "m", arm, task, "r1-t0");
    mkdirSync(join(dir, "host"), { recursive: true });
    writeFileSync(join(dir, "trial.json"), JSON.stringify({ record: { model: "m", arm, round: 1, trial: 0, task, termination: { kind: "completed" }, turns: [answer], check: null, judge: null, opened: arm === "before" || arm === "told", asked: [] } }));
    writeFileSync(join(dir, "host", "init.json"), JSON.stringify({ skills: arm === "before" || arm === "told" ? ["gsk:daily-task-prep"] : [] }));
    writeFileSync(join(dir, "host", "calls.json"), JSON.stringify({ calls: [] }));
  }
  const r = buildRecord(out);
  expect(r.classification).not.toContain("NO_GRADED_SESSIONS");
  expect(r.verdict).toBe("RECORDED");
  expect(Object.fromEntries(Object.entries(r.by_arm).map(([arm, a]) => [arm, a.passed]))).toEqual({ before: 2, after: 2, none: 1, told: 2 });
  expect((await writeRecord(out)).exit).toBe(0);
});


graded("a judged task takes the judge's answer from the per-cell log, which the runner writes after trial.json", () => {
  const out = mkdtempSync(join(tmpdir(), "gskills-record-"));
  const tasksDir = join(out, "checkout");
  mkdirSync(tasksDir);
  writeFileSync(join(tasksDir, "tasks.json"), JSON.stringify([{ id: "plan", prompt: "p", must: ["ok"] }]));
  writeFileSync(join(tasksDir, "tasks.ext.json"), JSON.stringify({ schema_version: 1, tasks: { plan: { judge: "Is the plan done?" } } }));
  const saved = saveTasks(out, snapshotTasks(join(tasksDir, "tasks.json")));
  writeFileSync(join(out, "gskills-arms.json"), JSON.stringify({ call: { skill: "tidy-notes", host: "claude", tasks: join(tasksDir, "tasks.json"), skill_md: null, models: ["m"], tasks_only: null, ...saved }, arms: { before: { kind: "full", copies: [{}] }, after: { kind: "target-absent", copies: [] } } }));
  const cells: string[] = [];
  for (const [arm, judge] of [["before", "done"], ["after", "not_done"]] as const) {
    const dir = join(out, "runs", "m", arm, "plan", "r1-t0");
    mkdirSync(join(dir, "host"), { recursive: true });
    const record = { model: "m", arm, round: 1, trial: 0, task: "plan", termination: { kind: "completed" }, turns: ["ok"], check: null, judge: null, opened: arm === "before", asked: [] };
    writeFileSync(join(dir, "trial.json"), JSON.stringify({ record }));
    writeFileSync(join(dir, "host", "init.json"), JSON.stringify({ skills: arm === "before" ? ["gsk:tidy-notes"] : [] }));
    writeFileSync(join(dir, "host", "calls.json"), JSON.stringify({ calls: [] }));
    cells.push(JSON.stringify({ cell: { model: "m", arm, task: "plan", round: 1, trial: 0 }, record: { ...record, judge } }));
  }
  writeFileSync(join(out, "cells.ndjson"), cells.join("\n") + "\n");
  const r = buildRecord(out);
  expect(r.classification).not.toContain("NO_GRADED_SESSIONS");
  expect(r.sessions.map((s) => [s.arm, s.check])).toEqual([["after", false], ["before", true]]);
  writeFileSync(join(out, "cells.ndjson"), cells.map((c) => c.replace('"arm":"before","round":1,"trial":0,"task":"plan","termination":{"kind":"completed"},"turns":["ok"]', '"arm":"before","round":1,"trial":0,"task":"plan","termination":{"kind":"completed"},"turns":["an earlier session"]')).join("\n") + "\n");
  expect(buildRecord(out).sessions.map((s) => [s.arm, s.check])).toEqual([["after", false], ["before", null]]);
});

for (const legacy of [true, false]) {
  test(`frozen ${legacy ? "legacy" : "current"} manifest resumes only with its original inputs`, () => {
    const out = mkdtempSync(join(tmpdir(), "gskills-resume-"));
    try {
      const snap = { tasks: Buffer.from('[{"id":"example"}]'), ext: null, lock: null };
      const base = { skill: "example", models: ["m1"] };
      const evaluated_identities = { skill_sha256: "a".repeat(64), closure_sha256: "b".repeat(64), suite_sha256: "c".repeat(64) };
      const call = { ...base, trials: legacy ? 1 : 3, evaluated_identities };
      const manifest = { runner: "runner", call: legacy ? base : call, arms: { before: { kind: "full", key: "k1" } } };
      expect(openRun(out, { resume: false, snap, skill: null, manifest })).toBeNull();
      const original = readFileSync(join(out, "gskills-arms.json"), "utf8");
      const options = { resume: true, snap, skill: null, manifest: { ...manifest, call } };
      const resume = (fields: Record<string, unknown>) => openRun(out, { ...options, manifest: { ...manifest, call: { ...call, ...fields } } });
      expect(resume({})).toBeNull();
      expect(resume({ trials: legacy ? 3 : 1 })).toMatch(/^E_RUN_CHANGED:.*trials/);
      expect(resume({ models: ["m2"] })).toMatch(/^E_RUN_CHANGED:.*models/);
      expect(openRun(out, { ...options, manifest: { ...options.manifest, arms: {} } })).toMatch(/^E_RUN_CHANGED:.*arms/);
      expect(openRun(out, { ...options, snap: { ...snap, tasks: Buffer.from("[]") } })).toMatch(/^E_TASKS_CHANGED:.*tasks_sha256/);
      if (legacy) {
        expect(openRun(out, { ...options, stampEval: true })).toMatch(/^E_RUN_CHANGED:.*evaluated_identities/);
      } else {
        for (const key of Object.keys(evaluated_identities)) {
          expect(resume({ evaluated_identities: { ...evaluated_identities, [key]: "d".repeat(64) } })).toMatch(/^E_RUN_CHANGED:.*evaluated_identities/);
        }
        expect(openRun(out, { ...options, manifest: { ...manifest, call: base } })).toMatch(/^E_RUN_CHANGED:.*trials/);
      }
      expect(readFileSync(join(out, "gskills-arms.json"), "utf8")).toBe(original);
    } finally {
      rmSync(out, { force: true, recursive: true });
    }
  });
}

test("a fresh run saves its tasks and arms before it starts, so a resume after a crash is checked against them", () => {
  const { tasksDir } = runDir();
  const out = mkdtempSync(join(tmpdir(), "gskills-record-"));
  const snap = snapshotTasks(join(tasksDir, "tasks.json"));
  const manifest = { runner: { commit: "c1" }, call: { skill: "tidy-notes", host: "claude", models: ["m"], judge_model: "j1" }, arms: { before: { kind: "full", key: "k1" } } };
  expect(openRun(out, { resume: true, snap, skill: null, manifest })).toMatch(/E_NOT_RESUMABLE/);
  expect(existsSync(join(out, "gskills-arms.json"))).toBe(false);
  expect(openRun(out, { resume: false, snap, skill: Buffer.from(SKILL), manifest })).toBeNull();
  const saved = readFileSync(join(out, "gskills-arms.json"), "utf8");
  expect(JSON.parse(saved).call.tasks_sha256).toBeString();
  expect(readFileSync(join(out, "skill", "SKILL.md"), "utf8")).toBe(SKILL);
  expect(openRun(out, { resume: true, snap, skill: Buffer.from("changed"), manifest })).toBeNull();
  expect(readFileSync(join(out, "gskills-arms.json"), "utf8")).toBe(saved);
  expect(readFileSync(join(out, "skill", "SKILL.md"), "utf8")).toBe(SKILL);
});

test("a resume refuses a call whose tasks, lock, sidecar, arms or judge changed since the run started, and leaves the saved run as it was", () => {
  const { tasksDir } = runDir();
  const out = mkdtempSync(join(tmpdir(), "gskills-record-"));
  const snap = () => snapshotTasks(join(tasksDir, "tasks.json"));
  const manifest = { runner: { commit: "c1" }, call: { skill: "tidy-notes", host: "claude", models: ["m"], judge_model: "j1" }, arms: { before: { kind: "full", key: "k1" } } };
  openRun(out, { resume: false, snap: snap(), skill: null, manifest });
  const saved = readFileSync(join(out, "gskills-arms.json"), "utf8");
  expect(openRun(out, { resume: true, snap: snap(), skill: null, manifest: { ...manifest, call: { ...manifest.call, judge_model: "j2" } } })).toMatch(/E_RUN_CHANGED.*judge_model/);
  expect(openRun(out, { resume: true, snap: snap(), skill: null, manifest: { ...manifest, arms: { before: { kind: "full", key: "k2" } } } })).toMatch(/E_RUN_CHANGED.*arms/);
  expect(openRun(out, { resume: true, snap: snap(), skill: null, manifest: { ...manifest, arms: { before: { kind: "full", key: "k1", home_tree_sha256: "a rebuilt HOME", copies: [{ dir: "/home" }] } } } })).toMatch(/E_RUN_CHANGED.*arms.*rebuilt since/);
  expect(openRun(out, { resume: true, snap: snap(), skill: null, manifest: { ...manifest, arms: { before: { kind: "full", key: "k1", copies: [{ dir: "/elsewhere" }] } } } })).toBeNull();
  writeFileSync(join(tasksDir, "tasks.ext.json"), JSON.stringify({ schema_version: 1, tasks: {} }));
  expect(openRun(out, { resume: true, snap: snap(), skill: null, manifest })).toMatch(/E_TASKS_CHANGED.*ext_sha256/);
  expect(readFileSync(join(out, "gskills-arms.json"), "utf8")).toBe(saved);
});

test("a fresh run refuses an out folder that already holds a run, and leaves that run as it was", () => {
  const { tasksDir } = runDir();
  const snap = snapshotTasks(join(tasksDir, "tasks.json"));
  const manifest = { runner: { commit: "c1" }, call: { skill: "tidy-notes", host: "claude" }, arms: {} };
  for (const file of ["gskills-arms.json", "run.json", "cells.ndjson"]) {
    const out = mkdtempSync(join(tmpdir(), "gskills-record-"));
    writeFileSync(join(out, file), "kept");
    expect(openRun(out, { resume: false, snap, skill: Buffer.from(SKILL), manifest })).toMatch(new RegExp("^E_OUT_USED: .*" + file.replace(".", "\\.") + ".*--resume"));
    expect(readFileSync(join(out, file), "utf8")).toBe("kept");
    expect(existsSync(join(out, "skill"))).toBe(false);
  }
});

test("a resume refuses, before any spend, an out folder whose saved copy of the tasks is gone or changed", () => {
  const { tasksDir } = runDir();
  writeFileSync(join(tasksDir, "tasks.ext.json"), JSON.stringify({ schema_version: 1, tasks: {} }));
  const snap = () => snapshotTasks(join(tasksDir, "tasks.json"));
  const manifest = { runner: { commit: "c1" }, call: { skill: "tidy-notes", host: "claude" }, arms: {} };
  const out = mkdtempSync(join(tmpdir(), "gskills-record-"));
  expect(openRun(out, { resume: false, snap: snap(), skill: null, manifest })).toBeNull();
  expect(openRun(out, { resume: true, snap: snap(), skill: null, manifest })).toBeNull();
  writeFileSync(join(out, "gskills-tasks", "tasks.ext.json"), "{}");
  expect(openRun(out, { resume: true, snap: snap(), skill: null, manifest })).toMatch(/^E_NOT_RESUMABLE: .*tasks\.ext\.json/);
  rmSync(join(out, "gskills-tasks", "tasks.json"));
  expect(openRun(out, { resume: true, snap: snap(), skill: null, manifest })).toMatch(/^E_NOT_RESUMABLE: .*tasks\.json, tasks\.ext\.json/);
});

test("a resume refuses a saved task copy the run did not start with", () => {
  const { tasksDir } = runDir();
  const snap = snapshotTasks(join(tasksDir, "tasks.json"));
  const manifest = { runner: { commit: "c1" }, call: { skill: "tidy-notes", host: "claude" }, arms: {} };
  const out = mkdtempSync(join(tmpdir(), "gskills-record-"));
  expect(openRun(out, { resume: false, snap, skill: null, manifest })).toBeNull();
  writeFileSync(join(out, "gskills-tasks", "tasks.ext.json"), "{}");
  expect(openRun(out, { resume: true, snap, skill: null, manifest })).toMatch(/^E_NOT_RESUMABLE: .*tasks\.ext\.json/);
});

graded("a half-written line in the per-cell log, as a killed run leaves it, is skipped as the runner skips it", () => {
  const { out } = runDir();
  writeFileSync(join(out, "cells.ndjson"), '{"cell":{"model":"m","arm":"bef\n');
  expect(() => buildRecord(out)).not.toThrow();
  expect(buildRecord(out).sessions.length).toBe(2);
});
