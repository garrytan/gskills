import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import csv from "../../runner/fixtures/utility/csv.json";
import { scoreSlot, verifySlot } from "../../runner/src/utility.ts";

const root = join(import.meta.dir, "../..");
const wrapper = join(root, "runner/bin/gskills-eval");
const cli = join(root, "runner/src/cli.ts");
const scratch = join(root, "runner/src/utility-scratch.ts");

function isolated(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "synthetic-check-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

function environment(dir: string) {
  return { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, GSKILLS_EVAL_HOME: join(dir, "not-fetched") };
}

function invoke(dir: string, args: string[], direct = false) {
  const command = direct ? [process.execPath, "--no-env-file", cli] : [wrapper];
  const result = spawnSync(command[0], [...command.slice(1), "utility", ...args, "--json"], {
    cwd: dir, env: environment(dir), encoding: "utf8", timeout: 10000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status === 0 ? result.stderr : result.stdout).toBe("");
  return { status: result.status, data: JSON.parse(result.stdout || result.stderr), output: result.stdout };
}

test("cold entry and direct entry replay exact synthetic input slots and count failures", () => {
  isolated(dir => {
    const args = ["--fixture", "csv"];
    const { status, data, output } = invoke(dir, args);
    expect(status).toBe(0);
    expect(data.status).toBe("comparable_simulation");
    expect(data.disposition).toBe("preserve_provisionally");
    expect(data.independent_validation).toBeNull();
    expect(data.simulation.totals).toEqual([
      { arm: "A", assigned: 2, attempts: 2, successes: 1, cost_micros: 50, cost_per_success_micros: 50 },
      { arm: "B", assigned: 2, attempts: 2, successes: 2, cost_micros: 61, cost_per_success_micros: 30.5 },
      { arm: "C", assigned: 2, attempts: 3, successes: 2, cost_micros: 76, cost_per_success_micros: 38 },
    ]);
    expect(data.simulation.paired_success_differences).toEqual({ expert_minus_required: 1, search_minus_required: 1 });
    const [a, b, c, ...controls] = data.simulation.rows;
    expect(a.context.delivered).toEqual([]);
    expect(a.outcome).toBe("fail");
    expect(b.context).toEqual(c.context);
    expect(c.selected).toEqual(["length-conversion"]);
    expect(c.context.slot).toBe("before_first_inference");
    expect(c.context.delivered[0].sha256).toBe(new Bun.CryptoHasher("sha256").update(csv.skills[0].body).digest("hex"));
    expect(c.events[0].outcome).toBe("timeout");
    for (const row of data.simulation.rows) {
      expect(row.context.required_sha256).toBe(a.context.required_sha256);
      expect(row.followed).toBe("unknown");
    }
    for (const row of controls) expect(row.context.delivered).toEqual([]);
    expect(readdirSync(dir).filter(n => n.startsWith("gskills-utility-"))).toEqual([]);
    const other = join(dir, "a-much-longer-home");
    mkdirSync(other);
    expect(invoke(other, args, true).output).toBe(output);
    expect(existsSync(join(dir, "not-fetched"))).toBe(false);
  });
});

test("unknown evidence never becomes success or a free attempt", () => {
  isolated(dir => {
    const { data, status } = invoke(dir, ["--fixture", "sparse"]);
    expect(status).toBe(0);
    expect(data.status).toBe("insufficient_evidence");
    expect(data.simulation.rows[2].outcome).toBe("unknown");
    expect(data.simulation.paired_success_differences).toBeNull();
    expect(data.simulation.totals[2]).toMatchObject({ successes: 1, cost_micros: null, cost_per_success_micros: "unknown" });
  });
});

test("invalid inputs, actual integrity failures and intentional refusals are distinct", () => {
  isolated(dir => {
    for (const [id, code] of [["broken", "E_UTILITY_INVALID"], ["unavailable", "E_UTILITY_UNAVAILABLE"]]) {
      const { data, status } = invoke(dir, ["--fixture", id]);
      expect(status).toBe(3);
      expect(data).toMatchObject({ code, expected_refusal: true });
      expect(data.fix).toContain("No repair or retry");
      expect(data.simulation).toBeUndefined();
    }
    for (const args of [["--fixture", "../wrong-input"], ["--fixture", "csv", "--fixture", "broken"], ["--custody", "wrong-input"]]) {
      const { data, status } = invoke(dir, args);
      expect(status).toBe(2);
      expect(data.code).toBe("E_UTILITY_USAGE");
      expect(JSON.stringify(data)).not.toContain("wrong-input");
    }
  });
  const task = csv.tasks[0];
  const wire = JSON.stringify({ rules: csv.mandatory, prompt: task.prompt, input: task.input, optional: [csv.skills[0].body] });
  expect(() => verifySlot(csv, task, [], wire)).toThrow("optional bytes changed");
  expect(() => verifySlot(csv, task, task.expert, wire.replace("Preserve", "Change"))).toThrow("required context");
  expect(() => verifySlot(csv, task, task.expert, wire.replace("{", '{"other":"leak",'))).toThrow("unexpected input slot");
  expect(() => scoreSlot(task, [])).toThrow("missing");
  expect(() => scoreSlot(task, [{ output: "x", cost_micros: -3 }])).toThrow("invalid cost");
  expect(() => scoreSlot(task, [{ output: "x", termination: "timeout", cost_micros: 0 }])).toThrow("conflicting");
  expect(scoreSlot(task, [{ output: "cm\n100\n251\n", cost_micros: 1 }]).outcome).toBe("fail");
});

function interrupt(dir: string) {
  const script = `import { createScratch } from ${JSON.stringify(scratch)};
    import { writeFileSync } from "node:fs";
    const work = createScratch();
    writeFileSync(work.path + "/state/partial", "not settled");
    writeFileSync("receipt", JSON.stringify(work));
    process.kill(process.pid, "SIGKILL");`;
  const result = spawnSync(process.execPath, ["--no-env-file", "-e", script], { cwd: dir, env: environment(dir), timeout: 5000 });
  expect(result.signal).toBe("SIGKILL");
  return JSON.parse(readFileSync(join(dir, "receipt"), "utf8"));
}

test("the live owner prevents both discovery and explicit reclamation", () => {
  isolated(dir => {
    const script = `import { createScratch } from ${JSON.stringify(scratch)};
      import { spawnSync } from "node:child_process";
      const work = createScratch();
      const check = args => spawnSync(${JSON.stringify(wrapper)}, ["utility", "--reclaim", ...args, "--json"], { encoding: "utf8" });
      const listed = check([]);
      const live = check([work.handle]);
      console.log(JSON.stringify([work, JSON.parse(listed.stdout), live.status, JSON.parse(live.stderr).code]));`;
    const child = spawnSync(process.execPath, ["--no-env-file", "-e", script], { cwd: dir, env: environment(dir), encoding: "utf8", timeout: 5000 });
    expect(child.status).toBe(0);
    const [work, listed, status, code] = JSON.parse(child.stdout);
    expect(listed.interrupted).toEqual([]);
    expect(status).toBe(3);
    expect(code).toBe("E_UTILITY_RECLAIM");
    expect(existsSync(work.path)).toBe(true);
    expect(invoke(dir, ["--reclaim", work.handle]).status).toBe(0);
  });
});

test("marker allocation failure rolls back the two fresh directories", () => {
  isolated(dir => {
    const script = `import { mock } from "bun:test";
      import fs from "node:fs";
      const open = fs.openSync;
      mock.module("node:fs", () => ({...fs, openSync(path, ...args) {
        if (path.endsWith("/.owner")) throw new Error("no descriptors");
        return open(path, ...args);
      }}));
      const { utility } = await import(${JSON.stringify(join(root, "runner/src/utility.ts"))});
      process.exitCode = await utility(["--fixture", "csv", "--json"]);`;
    const child = spawnSync(process.execPath, ["--no-env-file", "-e", script], { cwd: dir, env: environment(dir), encoding: "utf8", timeout: 5000 });
    expect(child.status).toBe(1);
    expect(JSON.parse(child.stderr)).toMatchObject({ code: "E_UTILITY_RUNTIME", side_effects: "none" });
    expect(readdirSync(dir).filter(name => name.startsWith("gskills-utility-"))).toEqual([]);
  });
});

test("after a kill, listing is read-only and recovery removes exactly one verified directory", () => {
  isolated(dir => {
    const first = interrupt(dir);
    const second = interrupt(dir);
    const list = invoke(dir, ["--reclaim"]);
    expect(list.data.interrupted).toEqual([first.handle, second.handle].sort());
    expect(invoke(dir, ["--reclaim", first.handle]).status).toBe(0);
    expect(existsSync(first.path)).toBe(false);
    expect(invoke(dir, ["--reclaim", first.handle]).status).toBe(3);
    expect(readFileSync(join(second.path, "state/partial"), "utf8")).toBe("not settled");
    expect(invoke(dir, ["--reclaim", second.handle]).status).toBe(0);
  });
});

test("missing or wrong marker, owner, stale identity, links and traversal fail closed", () => {
  isolated(dir => {
    const other = join(dir, "sibling");
    mkdirSync(other);
    writeFileSync(join(other, "keep"), "safe");
    for (const fault of ["missing", "owner", "identity", "directory", "state", "link", "nested", "marker", "mode"]) {
      const { path, handle, record } = interrupt(dir);
      const file = join(path, ".owner");
      if (fault === "missing") unlinkSync(file);
      if (fault === "owner") writeFileSync(file, JSON.stringify({ ...record, uid: record.uid + 1 }));
      if (fault === "identity") writeFileSync(file, JSON.stringify({ ...record, directory: "0:1" }));
      if (fault === "mode") chmodSync(path, 0o755);
      if (fault === "directory" || fault === "link") {
        renameSync(path, path + "-old");
        if (fault === "link") symlinkSync(other, path);
        else {
          mkdirSync(path, { mode: 0o700 });
          renameSync(path + "-old/.owner", file);
          renameSync(path + "-old/state", join(path, "state"));
        }
      }
      if (fault === "state") {
        renameSync(join(path, "state"), path + "-old");
        mkdirSync(join(path, "state"), { mode: 0o700 });
      }
      if (fault === "nested") symlinkSync(other, join(path, "state/link"));
      if (fault === "marker") {
        unlinkSync(file);
        symlinkSync(join(other, "keep"), file);
      }
      expect(invoke(dir, ["--reclaim", handle]).status).toBe(3);
      expect(existsSync(path)).toBe(true);
      expect(readFileSync(join(other, "keep"), "utf8")).toBe("safe");
    }
    expect(invoke(dir, ["--reclaim", "../sibling"]).status).toBe(3);
    expect(readFileSync(join(other, "keep"), "utf8")).toBe("safe");
  });
});
