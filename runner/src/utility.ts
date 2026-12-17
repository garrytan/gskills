import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type csv from "../fixtures/utility/csv.json";
import { createScratch, IncompleteAllocation, interruptedScratch, reclaim } from "./utility-scratch.ts";

const arms = ["A", "B", "C"] as const;
type Arm = typeof arms[number];
type Fixture = typeof csv;
type Task = Fixture["tasks"][number];
type Attempt = { cost_micros: number | null; output?: string; termination?: string };
const demo = "./runner/bin/gskills-eval utility --fixture csv --json";
const examples = ["csv", "sparse", "broken", "unavailable"];
const fixturePin = "9b83e9513b67997d7faf315b045e8a8b4f9cc208fc197946e3963679839bd8ba";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const digest = (value: unknown) => hash(JSON.stringify(value));

class InvalidComparison extends Error {}
class Unavailable extends Error {}

function ensure(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new InvalidComparison(reason);
}

function resolverDigest() {
  const dir = join(import.meta.dir, "../../lib/core");
  return hash(readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(entry => entry.name + "\0" + hash(readFileSync(join(dir, entry.name)))).join("\n"));
}

function checkCsv(task: Task, output: string) {
  const rows = task.input.trimEnd().split("\n").slice(1);
  const expected = task.id === "conversion" ? ["cm", ...rows.map(row => Number(row) * 100)] : ["label", ...rows];
  return output === expected.join("\n") + "\n";
}

export function scoreSlot(task: Task, attempts: Attempt[]) {
  ensure(attempts.length > 0, "missing assigned slot");
  let cost = 0;
  let known = true;
  const events = attempts.map(({ cost_micros, output, termination }, i) => {
    if (cost_micros === null) known = false;
    else {
      ensure(Number.isSafeInteger(cost_micros) && cost_micros >= 0, "invalid cost");
      cost += cost_micros;
      ensure(Number.isSafeInteger(cost), "cost overflow");
    }
    ensure(termination === undefined || (termination === "timeout" && output === undefined), "conflicting attempt");
    ensure(termination === "timeout" || i === attempts.length - 1, "unexpected retry");
    const outcome = termination ? "timeout" : output === undefined ? "unknown" : checkCsv(task, output) ? "pass" : "fail";
    return { attempt: i + 1, outcome, cost_micros, artifact_sha256: output === undefined ? null : hash(output) };
  });
  const outcome = events.at(-1)!.outcome;
  return { events, outcome, cost_micros: known ? cost : null, complete: known && outcome !== "unknown" };
}

export function verifySlot(fixture: Fixture, task: Task, selected: string[], wire: string) {
  const wanted = selected.map(id => fixture.skills.find(skill => skill.id === id)?.body);
  ensure(new Set(selected).size === selected.length && wanted.every(Boolean), "unrecognized unit");
  const payload = JSON.parse(wire);
  ensure(JSON.stringify(Object.keys(payload).sort()) === '["input","optional","prompt","rules"]', "unexpected input slot");
  const { rules, optional, prompt, input } = payload;
  ensure(digest(rules) === digest(fixture.mandatory) && prompt === task.prompt && input === task.input, "required context changed");
  ensure(digest(optional) === digest(wanted), "optional bytes changed");
  return { slot: "before_first_inference", required_sha256: digest(rules), context_sha256: hash(wire),
    delivered: selected.map((id, i) => ({ id, sha256: hash(optional[i]), bytes: Buffer.byteLength(optional[i]) })) };
}

async function simulate(home: string, example: string, pins: Record<string, unknown>) {
  const bytes = readFileSync(join(import.meta.dir, "../fixtures/utility/csv.json"));
  ensure(hash(bytes) === fixturePin, "fixture digest mismatch");
  const fixture: Fixture = JSON.parse(bytes.toString("utf8"));
  pins.core_sha256 = resolverDigest();
  const core = await import("../../lib/core/resolver.js");
  const runtime = { hostId: "gskills", hostVersion: "synthetic", rebuildCommandPrefix: ["gskills"],
    allowedRebuildPrefixes: ["gskills"], paths: { stateRoot: home, configFile: join(home, "config.json") } };
  const options = { runtime, env: {}, now: () => 1800000000000 };
  const catalog = "utility";
  const receipt = await core.buildSkillIndex({
    catalog, harness: "codex", fromJson: JSON.stringify(fixture.skills), fromJsonStdin: true,
  }, options);
  ensure(receipt.catalog.skipped.length === 0 && receipt.catalog.skill_count === fixture.skills.length, "catalog mismatch");
  pins.catalog_hash = receipt.catalog.catalog_hash;
  pins.index_hash = receipt.index.index_hash;
  pins.ranker = { id: receipt.ranker.id, version: receipt.ranker.version, variant: receipt.ranker.variant, top_k: 5, top_gate: 0.6 };
  const units = new Map(fixture.skills.map(skill => [skill.id, skill.body]));
  const access = { at_cutoff: true, at_render: example !== "unavailable" };
  const rows: Array<{ task: string; arm: Arm; selected: string[]; context: ReturnType<typeof verifySlot>; followed: string } & ReturnType<typeof scoreSlot>> = [];
  for (const task of fixture.tasks) {
    const byArm = new Map<Arm, string>();
    for (const arm of arms) {
      let selected: string[] = [];
      if (arm === "B") selected = task.expert;
      if (arm === "C") {
        const { output } = await core.resolveSkills({
          message: task.prompt, harness: "codex", top_k: 5, top_gate: 0.6, expected_catalog_hash: receipt.catalog.catalog_hash,
        }, { ...options, catalogs: [catalog], offline: true, verifyDigest: true, failOpen: false });
        ensure(!output.error && !output.meta.index_stale && output.index_hash === receipt.index.index_hash, "invalid local index");
        selected = output.suggestions.map((s: { id: string }) => s.id);
      }
      const optional = selected.map(id => units.get(id));
      if (example === "broken" && task.id === "conversion" && arm === "B") optional[0] = "wrong revision";
      const wire = JSON.stringify({ rules: fixture.mandatory, optional, prompt: task.prompt, input: task.input });
      const context = verifySlot(fixture, task, selected, wire);
      byArm.set(arm, wire);
      const attempts: Attempt[] = task.attempts[arm];
      if (example === "sparse" && task.id === "conversion" && arm === "C") attempts[attempts.length - 1] = { cost_micros: null };
      rows.push({ task: task.id, arm, selected, context, followed: "unknown", ...scoreSlot(task, attempts) });
    }
    ensure(byArm.get("B") === byArm.get("C"), "expected expert and local match in control");
    ensure((byArm.get("A") === byArm.get("B")) === (task.expert.length === 0), "unexpected required-only exposure");
  }
  if (!access.at_cutoff || !access.at_render) throw new Unavailable();
  const totals = arms.map(arm => {
    const assigned = rows.filter(row => row.arm === arm);
    const complete = assigned.every(row => row.complete);
    const successes = assigned.filter(row => row.outcome === "pass").length;
    const cost = assigned.some(row => row.cost_micros === null) ? null : assigned.reduce((n, row) => n + row.cost_micros!, 0);
    return { arm, assigned: assigned.length, attempts: assigned.reduce((n, row) => n + row.events.length, 0),
      successes, cost_micros: cost, cost_per_success_micros: !complete ? "unknown" : successes ? cost! / successes : "undefined" };
  });
  const complete = rows.every(row => row.complete);
  return { ...pins, status: complete ? "comparable_simulation" : "insufficient_evidence",
    simulation: { totals, rows, paired_success_differences: complete ? {
      expert_minus_required: totals[1].successes - totals[0].successes,
      search_minus_required: totals[2].successes - totals[0].successes,
    } : null }, disposition: "preserve_provisionally", independent_validation: null,
    reason: "Synthetic artifacts and costs only. Delivery does not prove voluntary use or benefit." };
}

export async function utility(args: string[]): Promise<number> {
  const pins: Record<string, unknown> = { schema: 1, bun: Bun.version, fixture_sha256: fixturePin };
  const fail = (exit: number, code: string, reason: string, fix: string, extra = {}) => {
    console.error(JSON.stringify({ ...pins, code, reason, retries: 0, docs: "runner/README.md#utility-errors", ...extra, fix }));
    return exit;
  };
  if (args.length === 1 && args[0] === "--help") {
    console.log(`Synthetic offline checks (Linux, Bun, no keys or fetch).\n${demo}\nFixtures: ${examples.join(", ")}\n--reclaim [handle] --json: list interrupted checks or reclaim exactly one.`);
    return 0;
  }
  if (args[0] === "--reclaim" && args.at(-1) === "--json" && [2, 3].includes(args.length)) {
    try {
      if (args.length === 2) console.log(JSON.stringify({ interrupted: interruptedScratch() }));
      else {
        reclaim(args[1]);
        console.log(JSON.stringify({ reclaimed: args[1] }));
      }
      return 0;
    } catch {
      return fail(3, "E_UTILITY_RECLAIM", "Cannot verify an inactive, owned check or complete cleanup.",
        "Stop. Check the original TMPDIR and identity. Never remove a guessed path.");
    }
  }
  const example = args[1];
  if (args.length !== 3 || args[0] !== "--fixture" || !examples.includes(example) || args[2] !== "--json") {
    return fail(2, "E_UTILITY_USAGE", "Expected a built-in fixture or recovery handle.", demo);
  }
  pins.fixture = example;
  let scratch;
  try {
    scratch = createScratch();
  } catch (error) {
    if (error instanceof IncompleteAllocation) {
      return fail(1, "E_UTILITY_RUNTIME", "Scratch setup stopped before identity could be verified.",
        "Stop. Do not remove or retry an unidentified check.", { side_effects: "partial" });
    }
    return fail(1, "E_UTILITY_RUNTIME", "Cannot allocate private Linux scratch in TMPDIR.",
      `Use TMPDIR=<private-writable-directory> ${demo}`, { side_effects: "none" });
  }
  let report;
  let failure;
  try {
    report = await simulate(join(scratch.path, "state"), example, pins);
  } catch (error) {
    failure = error;
  } finally {
    try {
      reclaim(scratch.handle, true);
    } catch {
      return fail(1, "E_UTILITY_RUNTIME", "Cleanup incomplete.", `Use the original TMPDIR: ./runner/bin/gskills-eval utility --reclaim ${scratch.handle} --json`,
        { side_effects: "partial", identity: scratch.record });
    }
  }
  if (failure instanceof Unavailable) {
    return fail(3, "E_UTILITY_UNAVAILABLE", "Expected refusal: simulated evidence unavailable.", `No repair or retry. Try ${demo}`, { expected_refusal: true });
  }
  if (failure instanceof InvalidComparison) {
    const expected = example === "broken" && failure.message === "optional bytes changed";
    return fail(3, "E_UTILITY_INVALID", expected ? `Expected refusal: ${failure.message}.` : failure.message,
      expected ? `No repair or retry. Try ${demo}` : "Check the fixture and resolver pins before retrying.", { expected_refusal: expected });
  }
  if (!report) {
    return fail(1, "E_UTILITY_INTERNAL", "Offline replay failed.", "Check the committed resolver bundle and Bun version.",
      { trace: "utility > simulate", side_effects: "none" });
  }
  console.log(JSON.stringify(report));
  return 0;
}
