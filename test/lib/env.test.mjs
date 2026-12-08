import { test, expect, spyOn } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readEnv, requireEnv, checkEnv, loadEnvFile, MissingEnvError } from "../../lib/env.mjs";

const VALUE = ["value", "only", "for", "tests", "7f3a"].join("-");

function quiet(fn) {
  const spies = [spyOn(console, "log"), spyOn(console, "error"), spyOn(console, "warn"), spyOn(console, "info"), spyOn(process.stdout, "write"), spyOn(process.stderr, "write")];
  try { return fn(); } finally {
    const calls = spies.flatMap((s) => s.mock.calls);
    for (const s of spies) s.mockRestore();
    expect(calls).toEqual([]);
  }
}

test("readEnv returns a set value and treats blank as unset", () => {
  const env = { DEMO_KEY: VALUE, BLANK_KEY: "  " };
  expect(readEnv("DEMO_KEY", { env })).toBe(VALUE);
  expect(readEnv("BLANK_KEY", { env })).toBeUndefined();
  expect(readEnv("ABSENT_KEY", { env })).toBeUndefined();
});

test("readEnv refuses a name that is not a variable name, without repeating it", () => {
  let err;
  try { readEnv(VALUE, { env: {} }); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(TypeError);
  expect(err.message).not.toContain(VALUE);
});

test("requireEnv names the missing variable and nothing else", () => {
  const env = { OTHER_KEY: VALUE };
  let err;
  try { requireEnv("DEMO_KEY", { env }); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(MissingEnvError);
  expect(err.missing).toEqual(["DEMO_KEY"]);
  expect(err.message).toContain("DEMO_KEY");
  expect(err.message).not.toContain(VALUE);
});

test("checkEnv reports every missing name, in order", () => {
  const env = { B_KEY: VALUE };
  expect(checkEnv(["A_KEY", "B_KEY", "C_KEY"], { env })).toEqual({ ok: false, missing: ["A_KEY", "C_KEY"] });
  expect(checkEnv(["B_KEY"], { env })).toEqual({ ok: true, missing: [] });
});

test("loadEnvFile loads names, keeps existing values and reports only names", () => {
  const dir = mkdtempSync(join(tmpdir(), "gskills-env-"));
  const file = join(dir, ".env");
  writeFileSync(file, ["# comment", "export FIRST_KEY=" + VALUE, "SECOND_KEY=\"" + VALUE + "\"", "THIRD_KEY='" + VALUE + "' ", "KEPT_KEY=new", "not a line", "4BAD=x", ""].join("\n"));
  const env = { KEPT_KEY: "old" };
  const result = quiet(() => loadEnvFile(file, { env }));
  expect(result).toEqual({ found: true, loaded: ["FIRST_KEY", "SECOND_KEY", "THIRD_KEY"], kept: ["KEPT_KEY"], invalidLines: [6, 7] });
  expect(env.FIRST_KEY).toBe(VALUE);
  expect(env.SECOND_KEY).toBe(VALUE);
  expect(env.THIRD_KEY).toBe(VALUE);
  expect(env.KEPT_KEY).toBe("old");
  expect(JSON.stringify(result)).not.toContain(VALUE);
  expect(loadEnvFile(file, { env, override: true }).loaded).toContain("KEPT_KEY");
  expect(env.KEPT_KEY).toBe("new");
});

test("a missing env file is reported, not thrown", () => {
  expect(loadEnvFile(join(tmpdir(), "no-such-gskills-env-file"), { env: {} }).found).toBe(false);
});

test("requireEnv names the skill and active backend without shell-history export traps", () => {
  let err;
  try { requireEnv("EXA_API_KEY", { env: {}, skill: "exa", backend: "env" }); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(MissingEnvError);
  expect(err.skill).toBe("exa");
  expect(err.backend).toBe("env");
  expect(err.message).toContain("exa");
  expect(err.message).toContain("EXA_API_KEY");
  expect(err.message).toContain("backend: env");
  expect(err.message).not.toMatch(/export\s+EXA_API_KEY=/);
});

test("the loader never prints a value", () => {
  const env = { DEMO_KEY: VALUE };
  quiet(() => {
    readEnv("DEMO_KEY", { env });
    requireEnv("DEMO_KEY", { env });
    checkEnv(["DEMO_KEY", "ABSENT_KEY"], { env });
    try { requireEnv("ABSENT_KEY", { env }); } catch {}
  });
});
