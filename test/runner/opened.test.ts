import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cutInRoot, readMaterialFile } from "../../tools/cases/cut.mjs";
import { REPO, pinProblems, runnerDir } from "../../runner/src/runner.ts";
import { bodyLines, buildRecord, openedByOutput, openRun, saveTasks, snapshotTasks, toolResults, type ToolResult } from "../../runner/src/record.ts";

// Synthetic skills: the target and two neighbours that share a little boilerplate with it, as installed skills do.
const SHARED = ["Follow the operator protocol for any error code, exit code or notice block.", "- Output is written only under the folders this skill names."];
const skill = (name: string, pin: string, lines: string[]) => ["---", "name: " + name, "description: |", "  " + pin + " Use it when a", "  record may have gone stale.", "pin-line: " + pin, "triggers:", '  - "is this still open"', "---", "", "# " + name, "", ...lines.flatMap((l) => [l, ""])].join("\n");
const BODY = [
  "Before telling the user to act on a digest, check the live source.",
  "A snapshot was true when it was made; by now someone may have answered it.",
  "## 1. Find the live source",
  "Name the thread, inbox, calendar or pull request the snapshot came from.",
  "If the snapshot names no source, say so and do not guess at one.",
  "## 2. Read it now",
  "Open the live source and read its current state, not a cached copy of it.",
  "Note the time you read it, so the user can see how fresh the answer is.",
  "## 3. Drop what is handled",
  "Anything already answered, merged, moved or cancelled leaves the list.",
  "Never repeat an ask to the user that you have not re-checked just now.",
  "## 4. Report",
  "Lead with what still needs the user, then what was handled and by whom.",
  "Give each item's age next to it, measured from when the snapshot was made.",
  "When the source can't be read, say which one and keep the item marked unchecked.",
  ...SHARED,
];
const TARGET = skill("stale-check", "Before telling the user to act on a digest, check the live source.", BODY);
const NEIGHBOURS = [
  skill("inbox-sweep", "Sweep the inbox for anything waiting on the user.", ["Read every unread thread from the last day and group them by sender.", "Mark a thread done only when its last message is from the user.", ...SHARED]),
  skill("meeting-prep", "Prepare a brief before each meeting on the calendar.", ["List each attendee with the last thing they asked the user for.", "Pull the agenda from the invite and the notes from the last meeting.", ...SHARED]),
];
const CUT = skill("stale-check", "Before telling the user to act on a digest, check the live source.", BODY.slice(0, 11));
const GBRAIN_COPY = skill("stale-check", "Check a digest against its source.", ["GBrain's own older wording of this skill, which gskills masks.", "Look the record up again before you act on what a digest says."]);
const PATH = "~/.gskills/skills/stale-check/SKILL.md";
const result = (output: string, input = "shell"): ToolResult[] => [{ input, output }];
const opens = (output: string, input?: string) => openedByOutput(TARGET, result(output, input));
const numbered = (text: string, sep: string) => text.split("\n").map((l, i) => String(i + 1).padStart(6) + sep + l).join("\n");

describe("a skill counts as opened when its text reaches the model in a tool result, whatever printed it", () => {
  test("a brace list that prints the skill between two others", () => {
    expect(opens([NEIGHBOURS[0], TARGET, NEIGHBOURS[1]].join("\n"), "cat ~/.gskills/skills/{inbox-sweep,stale-check,meeting-prep}/SKILL.md")).toBe(true);
  });

  test("a loop over skill names", () => {
    expect(opens([NEIGHBOURS[0], TARGET].map((t, i) => "=== " + ["inbox-sweep", "stale-check"][i] + "\n" + t).join("\n"), 'for skill in inbox-sweep stale-check; do echo "=== $skill"; cat "~/.gskills/skills/$skill/SKILL.md"; done')).toBe(true);
  });

  test("a glob", () => {
    expect(opens([...NEIGHBOURS, TARGET].join("\n"), "cat ~/.gskills/skills/*/SKILL.md")).toBe(true);
  });

  test("grep -rn, every line prefixed with its file and line number", () => {
    const hits = TARGET.split("\n").map((l, i) => [l, i] as const).filter(([l]) => /e/.test(l)).map(([l, i]) => PATH + ":" + (i + 1) + ":" + l);
    expect(opens(hits.join("\n"), 'grep -rn "e" ~/.gskills/skills/')).toBe(true);
  });

  test("find -exec cat", () => {
    expect(opens(NEIGHBOURS[1] + "\n" + TARGET, "find ~/.gskills -name SKILL.md -exec cat {} \\;")).toBe(true);
  });

  test("a script that prints the file, plain or JSON-escaped", () => {
    expect(opens(TARGET, "python3 -c 'import sys; print(open(sys.argv[1]).read())' " + PATH)).toBe(true);
    expect(opens(JSON.stringify({ path: PATH, text: TARGET }), "node -e 'console.log(JSON.stringify({ path: p, text: fs.readFileSync(p, \"utf8\") }))'")).toBe(true);
  });

  test("cat -n, and Claude Code's Read numbering", () => {
    expect(opens(numbered(TARGET, "\t"), "cat -n " + PATH)).toBe(true);
    expect(opens(numbered(TARGET, "→"), PATH)).toBe(true);
  });

  test("a truncated result that kept the head of the file", () => {
    const lines = TARGET.split("\n");
    const head = lines.slice(0, Math.floor(lines.length * 0.6)).join("\n");
    const cut = lines[Math.floor(lines.length * 0.6)]!.slice(0, 12);
    expect(opens("Total output lines: 2400\n\n" + head + "\n" + cut + "…9134 tokens truncated…\n" + NEIGHBOURS[1].slice(-60))).toBe(true);
  });

  test("a skill read in pieces across several calls", () => {
    const lines = TARGET.split("\n");
    expect(openedByOutput(TARGET, [{ input: "sed -n 1,25p " + PATH, output: lines.slice(0, 25).join("\n") }, { input: "sed -n 26,60p " + PATH, output: lines.slice(25).join("\n") }])).toBe(true);
  });
});

describe("what names or describes the skill without printing it never counts", () => {
  test("the pin line, the when line and the description", () => {
    const pin = '<pinned_skills>\n- id: "stale-check" when: "Before telling the user to act on a digest, check the live source." path: "' + PATH + '"\n</pinned_skills>';
    expect(opens(pin + "\nBefore telling the user to act on a digest, check the live source. Use it when a\nrecord may have gone stale.", "cat ~/.gskills/state.json")).toBe(false);
  });

  test("a listing of the skill's folder and of every skill", () => {
    expect(opens("total 8\n-rw-r--r-- 1 agent agent 1532 Nov 28 13:49 SKILL.md\ndrwxr-xr-x 2 agent agent 4096 Nov 28 13:49 scripts", "ls -la ~/.gskills/skills/stale-check")).toBe(false);
    expect(opens(["inbox-sweep", "meeting-prep", "stale-check"].map((s) => "~/.gskills/skills/" + s + "/SKILL.md").join("\n"), "find ~/.gskills -name SKILL.md")).toBe(false);
  });

  test("a read of the frontmatter and the title only", () => {
    expect(opens(TARGET.split("\n").slice(0, 12).join("\n"), "head -n 12 " + PATH)).toBe(false);
    expect(opens(numbered(TARGET.split("\n").slice(0, 9).join("\n"), "\t"), "sed -n '1,/^---$/p' " + PATH)).toBe(false);
  });

  test("a line that only ends in a line of the skill, after other words", () => {
    expect(opens(BODY.map((l) => "Someone once wrote that " + l).join("\n"))).toBe(false);
  });

  test("other skills that share boilerplate with it", () => {
    expect(opens(NEIGHBOURS.join("\n"), "cat ~/.gskills/skills/{inbox-sweep,meeting-prep}/SKILL.md")).toBe(false);
  });

  test("text the call itself carried, such as the model writing the skill out with a heredoc", () => {
    expect(opens(TARGET, "cat <<'EOF'\n" + TARGET + "\nEOF")).toBe(false);
  });

  test("the frontmatter, pin line and description give no body line to match", () => {
    expect(TARGET.split("\n")).toContain("Before telling the user to act on a digest, check the live source.");
    expect(bodyLines(TARGET).some((l) => l.includes("Before telling the user") || l.includes("record may have gone stale"))).toBe(false);
    expect(bodyLines(TARGET)).toContain("Open the live source and read its current state, not a cached copy of it.");
  });
});

describe("no gskills skill reads as another", () => {
  const dirs = readdirSync(join(REPO, "skills")).filter((d) => existsSync(join(REPO, "skills", d, "SKILL.md")));
  const texts = dirs.map((d) => readFileSync(join(REPO, "skills", d, "SKILL.md"), "utf8"));
  test("every skill printed whole counts as opened, and every other skill printed together does not", () => {
    const wrong = dirs.filter((_, i) => !openedByOutput(texts[i]!, result(texts[i]!)) || openedByOutput(texts[i]!, result(texts.filter((_, j) => j !== i).join("\n"))));
    expect(wrong).toEqual([]);
  });

  test("every cut-down copy printed whole counts as opened, and every other skill printed together does not", () => {
    const material = readMaterialFile();
    const cuts = dirs.filter((d) => existsSync(join(REPO, "cases", d, "contract-lines.json"))).flatMap((d) => (material[d] ? ["text-only", "tools-only"] : ["core"]).map((v) => [d, v, cutInRoot(REPO, d, v).files.get("SKILL.md").data.toString("utf8")] as const));
    expect(cuts.length).toBeGreaterThan(0);
    const wrong = cuts.filter(([d, , text]) => !openedByOutput(text, result(text)) || openedByOutput(text, result(texts.filter((_, j) => dirs[j] !== d).join("\n")))).map(([d, v]) => d + " " + v);
    expect(wrong).toEqual([]);
  });
});

const claudeTranscript = (o: { tool: string; input: Record<string, unknown>; output: string }[], extra: unknown[] = []) =>
  [...extra, ...o.flatMap((c, i) => [{ type: "assistant", message: { content: [{ type: "tool_use", id: "tu" + i, name: c.tool, input: c.input }] } }, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu" + i, content: [{ type: "text", text: c.output }] }] } }])].map((m) => JSON.stringify(m)).join("\n") + "\n";
const codexRollout = (o: { name: string; args: Record<string, unknown>; output: string }[], extra: unknown[] = []) =>
  [{ type: "session_meta", payload: { cwd: "/work" } }, ...extra, ...o.flatMap((c, i) => [{ type: "response_item", payload: { type: "function_call", name: c.name, call_id: "c" + i, arguments: JSON.stringify(c.args) } }, { type: "response_item", payload: { type: "function_call_output", call_id: "c" + i, output: c.output } }])].map((e) => JSON.stringify(e)).join("\n") + "\n";
const host = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "gskills-host-"));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
};
const BRACE = "cat ~/.gskills/skills/{inbox-sweep,stale-check,meeting-prep}/SKILL.md";

describe("tool results are read from both harnesses' transcripts, and only tool results", () => {
  test("Claude Code: a Bash brace list counts; hook text, the prompt, the model's reply and a subagent's reply do not", () => {
    const dir = host({ "transcript.ndjson": claudeTranscript([{ tool: "Bash", input: { command: BRACE }, output: [NEIGHBOURS[0], TARGET, NEIGHBOURS[1]].join("\n") }]) });
    expect(openedByOutput(TARGET, toolResults(dir, "claude")!)).toBe(true);
    const noise = [
      { type: "system", subtype: "hook_response", output: TARGET },
      { type: "user", message: { content: [{ type: "text", text: "Here is the job.\n" + TARGET }] } },
      { type: "assistant", message: { content: [{ type: "text", text: TARGET }] } },
    ];
    const quiet = host({ "transcript.ndjson": claudeTranscript([{ tool: "Task", input: { prompt: "summarise the skill" }, output: TARGET }, { tool: "Bash", input: { command: "ls ~/.gskills/skills" }, output: "inbox-sweep\nmeeting-prep\nstale-check" }], noise) });
    expect(openedByOutput(TARGET, toolResults(quiet, "claude")!)).toBe(false);
    const child = claudeTranscript([{ tool: "Bash", input: { command: BRACE }, output: TARGET }]).trim().split("\n").map((l) => JSON.stringify({ ...JSON.parse(l), parent_tool_use_id: "task1" })).join("\n");
    expect(openedByOutput(TARGET, toolResults(host({ "transcript.ndjson": child }), "claude")!)).toBe(false);
  });

  test("Codex: a loop's exec output, plain or wrapped in Codex's JSON, counts; developer and user messages do not", () => {
    const loop = 'for skill in inbox-sweep stale-check meeting-prep; do cat "~/.gskills/skills/$skill/SKILL.md"; done';
    const out = "Chunk ID: 1\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n" + [NEIGHBOURS[0], TARGET, NEIGHBOURS[1]].join("\n");
    expect(openedByOutput(TARGET, toolResults(host({ "codex-sessions/2026/11/28/rollout-a.jsonl": codexRollout([{ name: "exec_command", args: { cmd: loop }, output: out }]) }), "codex")!)).toBe(true);
    expect(openedByOutput(TARGET, toolResults(host({ "codex-sessions/rollout-b.jsonl": codexRollout([{ name: "shell", args: { command: ["bash", "-lc", loop] }, output: JSON.stringify({ output: TARGET, metadata: { exit_code: 0 } }) }]) }), "codex")!)).toBe(true);
    const message = (role: string) => ({ type: "response_item", payload: { type: "message", role, content: [{ type: "input_text", text: TARGET }] } });
    const quiet = host({ "codex-sessions/rollout-c.jsonl": codexRollout([{ name: "wait_agent", args: { id: "a1" }, output: TARGET }], [message("developer"), message("user"), message("assistant")]) });
    expect(openedByOutput(TARGET, toolResults(quiet, "codex")!)).toBe(false);
    const child = codexRollout([{ name: "exec_command", args: { cmd: loop }, output: TARGET }], [{ type: "session_meta", payload: { cwd: "/work", parent_thread_id: "t0" } }]);
    const parent = codexRollout([{ name: "exec_command", args: { cmd: "ls" }, output: "done" }]);
    expect(openedByOutput(TARGET, toolResults(host({ "codex-sessions/rollout-parent.jsonl": parent, "codex-sessions/rollout-child.jsonl": child }), "codex")!)).toBe(false);
  });

  test("Codex: lines the model's own command carried are left out even when they hold quotes", () => {
    const quoted = skill("stale-check", "Before telling the user to act on a digest, check the live source.", BODY.map((l) => l.replace(/^(\S+)/, '"$1"')));
    const lines = bodyLines(quoted);
    expect(lines.every((l) => l.includes('"'))).toBe(true);
    const write = "cat > notes.md <<'EOF'\n" + lines.join("\n") + "\nEOF\ncat notes.md";
    const dir = host({ "codex-sessions/rollout-q.jsonl": codexRollout([{ name: "exec_command", args: { cmd: write }, output: lines.join("\n") }]) });
    expect(openedByOutput(quoted, [{ input: "cat notes.md", output: lines.join("\n") }])).toBe(true);
    expect(openedByOutput(quoted, toolResults(dir, "codex")!)).toBe(false);
  });

  test("a session whose harness log is missing has no tool results to read, not an empty list", () => {
    const dir = host({ "transcript.ndjson": claudeTranscript([{ tool: "Bash", input: { command: BRACE }, output: TARGET }]) });
    expect(toolResults(dir, "codex")).toBeNull();
    expect(toolResults(host({ "init.json": "{}" }), "claude")).toBeNull();
  });

  test("a harness log that holds no record of the session itself reads as missing, not as one that printed nothing", () => {
    expect(toolResults(host({ "transcript.ndjson": "" }), "claude")).toBeNull();
    expect(toolResults(host({ "codex-sessions/.keep": "" }), "codex")).toBeNull();
    expect(toolResults(host({ "codex-sessions/rollout-empty.jsonl": "" }), "codex")).toBeNull();
    const child = codexRollout([{ name: "exec_command", args: { cmd: BRACE }, output: TARGET }], [{ type: "session_meta", payload: { cwd: "/work", parent_thread_id: "t0" } }]);
    expect(toolResults(host({ "codex-sessions/rollout-child.jsonl": child }), "codex")).toBeNull();
  });
});

const ready = pinProblems(runnerDir()).length === 0;
if (!ready && process.env.GSKILLS_EVAL_REQUIRE_RUNNER === "1") throw new Error("the pinned runner is missing or differs from runner/pin.json: " + pinProblems(runnerDir()).join("; "));
const graded = test.skipIf(!ready);

/** A finished Codex run with a before, after (a cut-down copy), told and absent arm, one session each, opened only by shell. */
function run(o: { saveCopies: boolean; reads: Record<string, string>; untouched?: "none" | "own"; opened?: Record<string, boolean> }) {
  const out = mkdtempSync(join(tmpdir(), "gskills-record-"));
  const tasksDir = join(out, "checkout");
  mkdirSync(tasksDir);
  writeFileSync(join(tasksDir, "tasks.json"), JSON.stringify([{ id: "t1", prompt: "p", check: "test -f done" }]));
  const snap = snapshotTasks(join(tasksDir, "tasks.json"));
  const kinds = { before: "full", after: "edited", told: "told", absent: "target-absent", unmasked: "unmasked", ...(o.untouched ? { plain: "untouched" } : {}) } as Record<string, string>;
  const gbrain = ".bun/install/global/node_modules/gbrain/skills/stale-check";
  const arms = Object.fromEntries(Object.entries(kinds).map(([n, kind]) => [n, { kind, copies: kind === "target-absent" || (kind === "untouched" && o.untouched === "none") ? [] : [{ dir: ["unmasked", "untouched"].includes(kind) ? gbrain : ".gskills/skills/stale-check" }] }]));
  const own = o.untouched === "own" ? { plain: Buffer.from(GBRAIN_COPY) } : {};
  if (o.saveCopies) openRun(out, { resume: false, snap, skill: Buffer.from(TARGET), copies: { before: Buffer.from(TARGET), told: Buffer.from(TARGET), after: Buffer.from(CUT), unmasked: Buffer.from(GBRAIN_COPY), ...own }, manifest: { runner: {}, call: { skill: "stale-check", host: "codex", models: ["m"], tasks_only: null }, arms } });
  else {
    mkdirSync(join(out, "skill"));
    writeFileSync(join(out, "skill", "SKILL.md"), TARGET);
    writeFileSync(join(out, "gskills-arms.json"), JSON.stringify({ call: { skill: "stale-check", host: "codex", skill_md: join(out, "skill", "SKILL.md"), models: ["m"], tasks_only: null, ...saveTasks(out, snap) }, arms }));
  }
  for (const arm of Object.keys(kinds)) {
    const dir = join(out, "runs", "m", arm, "t1", "r1-t0");
    mkdirSync(join(dir, "host", "codex-sessions"), { recursive: true });
    writeFileSync(join(dir, "trial.json"), JSON.stringify({ record: { model: "m", round: 1, trial: 0, termination: { kind: "completed" }, turns: ["done"], opened: o.opened?.[arm] ?? (["target-absent", "unmasked"].includes(kinds[arm]!) ? null : false), asked: [] } }));
    writeFileSync(join(dir, "host", "init.json"), JSON.stringify({ skills: [] }));
    writeFileSync(join(dir, "host", "calls.json"), JSON.stringify({ calls: [{ tool: "shell", input: { command: BRACE } }] }));
    writeFileSync(join(dir, "host", "codex-sessions", "rollout-1.jsonl"), codexRollout([{ name: "exec_command", args: { cmd: BRACE }, output: o.reads[arm] ?? "" }]));
  }
  return { out };
}

describe("the record", () => {
  graded("counts a shell read the runner missed, says how each opening was seen, and matches the cut-down arm against its own copy", () => {
    const { out } = run({ saveCopies: true, reads: { before: TARGET, after: CUT, told: "SKILL.md" } });
    const r = buildRecord(out);
    expect(Object.fromEntries(r.sessions.map((s) => [s.arm, [s.opened, s.opened_by]]))).toEqual({
      absent: [false, { calls: false, output: false }],
      after: [true, { calls: false, output: true }],
      before: [true, { calls: false, output: true }],
      told: [false, { calls: false, output: false }],
      unmasked: [false, { calls: false, output: false }],
    });
    expect([r.by_arm.before!.opened, r.by_arm.before!.opened_by_calls, r.by_arm.before!.opened_by_output]).toEqual([1, 0, 1]);
    expect(r.classification).not.toContain("NONE_LEAK");
  });

  graded("an arm that removes the skill and prints the full copy is NONE_LEAK, even when GBrain's own copy is installed there", () => {
    for (const arm of ["absent", "unmasked"]) {
      const r = buildRecord(run({ saveCopies: true, reads: { [arm]: TARGET } }).out);
      expect(r.sessions.find((s) => s.arm === arm)!.opened_by).toEqual({ calls: false, output: true });
      expect(r.findings.find((f) => f.startsWith("NONE_LEAK"))).toContain(arm);
      expect(r.verdict).toBe("METHOD_FAILURE");
    }
  });

  graded("an untouched arm that holds no copy of its own and prints the full copy is NONE_LEAK; one that holds GBrain's copy, or opened by a call, is not", () => {
    const bare = buildRecord(run({ saveCopies: true, reads: { plain: TARGET }, untouched: "none" }).out);
    expect(bare.sessions.find((s) => s.arm === "plain")!.opened_by).toEqual({ calls: false, output: true });
    expect(bare.findings.find((f) => f.startsWith("NONE_LEAK"))).toContain("plain (untouched) holds no copy");
    expect(bare.verdict).toBe("METHOD_FAILURE");
    const ownCopy = buildRecord(run({ saveCopies: true, reads: { plain: GBRAIN_COPY }, untouched: "own" }).out);
    expect(ownCopy.sessions.find((s) => s.arm === "plain")!.opened_by).toEqual({ calls: false, output: true });
    expect(ownCopy.classification).not.toContain("NONE_LEAK");
    const byCall = buildRecord(run({ saveCopies: true, reads: {}, untouched: "none", opened: { plain: true } }).out);
    expect(byCall.sessions.find((s) => s.arm === "plain")!.opened_by).toEqual({ calls: true, output: false });
    expect(byCall.classification).not.toContain("NONE_LEAK");
  });

  graded("an arm checked for a leak whose harness log is gone is LEAK_UNCHECKED and the run is incomplete; an arm that holds the skill is not", () => {
    const gone = (o: Parameters<typeof run>[0], arm: string) => {
      const { out } = run(o);
      writeFileSync(join(out, "runs", "m", arm, "t1", "r1-t0", "host", "codex-sessions", "rollout-1.jsonl"), "");
      return buildRecord(out);
    };
    for (const [arm, o] of [["absent", { saveCopies: true, reads: {} }], ["unmasked", { saveCopies: true, reads: {} }], ["plain", { saveCopies: true, reads: {}, untouched: "none" as const }]] as const) {
      const r = gone(o, arm);
      expect(r.sessions.find((s) => s.arm === arm)!.opened_by.output).toBeNull();
      expect(r.sessions.find((s) => s.arm === arm)!.calls).toBe(1);
      expect(r.findings.find((f) => f.startsWith("LEAK_UNCHECKED"))).toContain(arm);
      expect(r.verdict).not.toBe("RECORDED");
    }
    const held = gone({ saveCopies: true, reads: {} }, "before");
    expect(held.sessions.find((s) => s.arm === "before")!.opened_by.output).toBeNull();
    expect(held.classification).not.toContain("LEAK_UNCHECKED");
  });

  graded("a cut-down arm that printed only the full copy's other sections is not matched against the full copy", () => {
    const rest = TARGET.split("\n").slice(-16).join("\n");
    const r = buildRecord(run({ saveCopies: true, reads: { after: rest } }).out);
    expect(r.sessions.find((s) => s.arm === "after")!.opened_by.output).toBe(false);
  });

  graded("a saved arm copy or full copy that changed stops the record, and a resume refuses it before any session", () => {
    const resume = (out: string) => openRun(out, { resume: true, snap: snapshotTasks(join(out, "checkout", "tasks.json")), skill: null, manifest: JSON.parse(readFileSync(join(out, "gskills-arms.json"), "utf8")) });
    const arm = run({ saveCopies: true, reads: {} }).out;
    expect(resume(arm)).toBeNull();
    writeFileSync(join(arm, "skill", "arms", "after", "SKILL.md"), TARGET);
    expect(() => buildRecord(arm)).toThrow(/E_RECORD_INPUT: .*arm after/);
    expect(resume(arm)).toMatch(/^E_NOT_RESUMABLE: .*skill\/arms\/after\/SKILL\.md/);
    const full = run({ saveCopies: true, reads: {} }).out;
    writeFileSync(join(full, "skill", "SKILL.md"), CUT);
    expect(() => buildRecord(full)).toThrow(/E_RECORD_INPUT: .*skill\/SKILL\.md is not the copy saved/);
    expect(resume(full)).toMatch(/^E_NOT_RESUMABLE: .*skill\/SKILL\.md/);
  });

  graded("a session whose harness log is gone is recorded with no output match, not as one that printed nothing", () => {
    const { out } = run({ saveCopies: true, reads: { before: TARGET } });
    rmSync(join(out, "runs", "m", "before", "t1", "r1-t0", "host", "codex-sessions"), { recursive: true });
    expect(buildRecord(out).sessions.find((s) => s.arm === "before")!.opened_by).toEqual({ calls: false, output: null });
  });

  graded("a run folder moved after it was saved is recorded against the copies inside it, and a missing full copy stops the record", () => {
    const { out } = run({ saveCopies: true, reads: { after: CUT, absent: TARGET } });
    const moved = mkdtempSync(join(tmpdir(), "gskills-moved-"));
    cpSync(out, moved, { recursive: true });
    rmSync(out, { recursive: true, force: true });
    const r = buildRecord(moved);
    expect(Object.fromEntries(r.sessions.map((s) => [s.arm, s.opened_by.output]))).toEqual({ absent: true, after: true, before: false, told: false, unmasked: false });
    rmSync(join(moved, "skill", "SKILL.md"));
    expect(() => buildRecord(moved)).toThrow(/E_RECORD_INPUT: .*skill\/SKILL\.md is missing/);
  });

  graded("a run saved before arms kept their copies is re-scored with the full copy for full and told, and by calls alone for the cut-down arm", () => {
    const r = buildRecord(run({ saveCopies: false, reads: { before: TARGET, after: TARGET, told: TARGET } }).out);
    expect(Object.fromEntries(r.sessions.map((s) => [s.arm, s.opened_by.output]))).toEqual({ absent: false, after: null, before: true, told: true, unmasked: false });
  });
});
