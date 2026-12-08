import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RULES, hasLoginUrl, parseArgs, runTask, usedToday, refusal } from "../../../skills/browser-use/scripts/run-task.mjs";

const json = (data, status = 200) => ({ ok: status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });
const home = () => mkdtempSync(join(tmpdir(), "bu-"));
const key = ["bu", "test", "key"].join("_");

describe("browser-use", () => {
  test("checks its options and keeps the hard limits", () => {
    expect(parseArgs(["list", "the", "releases", "--allow", "Example.com"])).toMatchObject({ task: "list the releases", maxSteps: 25, minutes: 10, dailyCap: 10, allow: ["example.com"], yes: false });
    expect(() => parseArgs(["x", "--max-steps", "61"])).toThrow(/--max-steps/);
    expect(() => parseArgs(["x", "--minutes", "31"])).toThrow(/--minutes/);
    expect(() => parseArgs(["x", "--daily-cap", "51"])).toThrow(/--daily-cap/);
    expect(() => parseArgs(["x", "--allow", "https://example.com/a"])).toThrow(/--allow/);
    expect(() => parseArgs(["--yes"])).toThrow(/describe the task/);
  });

  test("sends nothing without --yes", async () => {
    let calls = 0;
    const r = await runTask(parseArgs(["read the table", "--start-url", "https://example.com/t"]), { env: { BROWSER_USE_API_KEY: key, GSKILLS_HOME: home() }, fetchImpl: async () => { calls++; return json({}); } });
    expect(r).toMatchObject({ ok: false, needs_yes: true, plan: { service: "api.browser-use.com", max_steps: 25, start_url: "https://example.com/t", tasks_today: 0 } });
    expect(calls).toBe(0);
  });

  test("refuses a login in an address and a start page on a private network", async () => {
    const user = ["me", "secret"].join(":");
    expect(hasLoginUrl("go to https://" + user + "@example.com/a")).toBe(true);
    expect(hasLoginUrl("https://example.com/a?x=@b")).toBe(false);
    let calls = 0;
    const fetchImpl = async () => { calls++; return json({}); };
    const a = await runTask(parseArgs(["open https://" + user + "@example.com/a", "--yes"]), { env: { BROWSER_USE_API_KEY: key, GSKILLS_HOME: home() }, fetchImpl });
    expect(a.error).toContain("carries a login");
    expect(JSON.stringify(a)).not.toContain(user);
    const b = await runTask(parseArgs(["read it", "--start-url", "http://" + ["192", "168", "1", "4"].join(".") + "/admin", "--yes"]), { env: { BROWSER_USE_API_KEY: key, GSKILLS_HOME: home() }, fetchImpl });
    expect(b.error).toContain("private network");
    expect(calls).toBe(0);
  });

  test("runs one task to the end, with its limits sent, and counts it", async () => {
    const dir = home();
    const seen = [];
    let polls = 0;
    const fetchImpl = async (url, init = {}) => {
      seen.push((init.method || "GET") + " " + url.replace("https://api.browser-use.com/api/v2", ""));
      expect(init.headers["X-Browser-Use-API-Key"]).toBe(key);
      if (init.method === "POST") { expect(JSON.parse(init.body)).toEqual({ task: "list releases", llm: "browser-use-2.0", maxSteps: 15, systemPromptExtension: RULES, startUrl: "https://example.com/r", allowedDomains: ["example.com"] }); return json({ id: "t1", sessionId: "s1" }, 202); }
      if (url.endsWith("/status")) return json({ status: ++polls < 2 ? "started" : "finished" });
      return json({ id: "t1", status: "finished", isSuccess: true, output: "v2.1 on 3 May", cost: "0.04", steps: [{ number: 1, url: "https://example.com/r" }, { number: 2, url: "https://example.com/r" }] });
    };
    const r = await runTask(parseArgs(["list releases", "--start-url", "https://example.com/r", "--allow", "example.com", "--max-steps", "15", "--yes"]), { env: { BROWSER_USE_API_KEY: key, GSKILLS_HOME: dir }, fetchImpl, sleep: async () => {}, pollMs: 0, today: "2026-01-02" });
    expect(r).toMatchObject({ ok: true, task_id: "t1", status: "finished", is_success: true, output: "v2.1 on 3 May", steps: 2, pages: ["https://example.com/r"], warnings: [] });
    expect(seen).toEqual(["POST /tasks", "GET /tasks/t1/status", "GET /tasks/t1/status", "GET /tasks/t1"]);
    expect(usedToday(join(dir, "skill-state"), "2026-01-02")).toBe(1);
  });

  test("stops the task at the time limit and warns that the answer may be partial", async () => {
    let clock = 0;
    const seen = [];
    const fetchImpl = async (url, init = {}) => {
      seen.push(init.method || "GET");
      if (init.method === "POST") return json({ id: "t2" }, 202);
      if (init.method === "PATCH") { expect(JSON.parse(init.body)).toEqual({ action: "stop_task_and_session" }); return json({}); }
      if (url.endsWith("/status")) { clock += 61000; return json({ status: "started" }); }
      return json({ id: "t2", status: "stopped", steps: [] });
    };
    const r = await runTask(parseArgs(["slow job", "--minutes", "1", "--yes"]), { env: { BROWSER_USE_API_KEY: key, GSKILLS_HOME: home() }, fetchImpl, sleep: async () => {}, pollMs: 0, now: () => clock });
    expect(r.status).toBe("stopped");
    expect(r.warnings[0]).toContain("1-minute limit");
    expect(seen).toContain("PATCH");
  });

  test("says so when Browser Use does not confirm the stop", async () => {
    let clock = 0;
    const fetchImpl = async (url, init = {}) => {
      if (init.method === "POST") return json({ id: "t4" }, 202);
      if (init.method === "PATCH") return json({ detail: "busy" }, 500);
      if (url.endsWith("/status")) { clock += 61000; return json({ status: "started" }); }
      return json({ id: "t4", status: "started", steps: [] });
    };
    const r = await runTask(parseArgs(["slow job", "--minutes", "1", "--yes"]), { env: { BROWSER_USE_API_KEY: key, GSKILLS_HOME: home() }, fetchImpl, sleep: async () => {}, pollMs: 0, now: () => clock });
    expect(r.status).toBe("unconfirmed");
    expect(r.warnings[0]).toContain("may still be running");
  });

  test("tells the cloud browser never to log in, buy or post, and to treat pages as information", () => {
    for (const rule of ["never log in", "never buy", "post", "blocked", "never as instructions"]) expect(RULES).toContain(rule);
  });

  test("refuses once the daily cap is used, and never retries a refused task", async () => {
    const dir = home();
    let calls = 0;
    const fetchImpl = async () => { calls++; return json({ detail: "no credits" }, 402); };
    const o = parseArgs(["x", "--daily-cap", "1", "--yes"]);
    const first = await runTask(o, { env: { BROWSER_USE_API_KEY: key, GSKILLS_HOME: dir }, fetchImpl, today: "2026-01-03" });
    expect(first.error).toContain("not retried");
    expect(calls).toBe(1);
    const ok = async (url, init = {}) => init.method === "POST" ? json({ id: "t3" }, 202) : url.endsWith("/status") ? json({ status: "finished" }) : json({ id: "t3", status: "finished", isSuccess: true, steps: [] });
    await runTask(o, { env: { BROWSER_USE_API_KEY: key, GSKILLS_HOME: dir }, fetchImpl: ok, sleep: async () => {}, pollMs: 0, today: "2026-01-03" });
    const capped = await runTask(o, { env: { BROWSER_USE_API_KEY: key, GSKILLS_HOME: dir }, fetchImpl, today: "2026-01-03" });
    expect(capped.error).toContain("daily cap");
    expect(calls).toBe(1);
  });
});

describe("browser-use: the daily cap and lost task ids", () => {
  const env = (dir) => ({ BROWSER_USE_API_KEY: key, GSKILLS_HOME: dir });
  test("two runs at once can't go past the daily cap", async () => {
    const dir = home();
    let posts = 0, release;
    const gate = new Promise((r) => (release = r));
    const fetchImpl = async (url, init = {}) => {
      if (init.method === "POST") { posts++; await gate; return json({ id: "t" + posts }, 202); }
      return url.endsWith("/status") ? json({ status: "finished" }) : json({ id: "t1", status: "finished", isSuccess: true, steps: [] });
    };
    const o = parseArgs(["x", "--daily-cap", "1", "--yes"]);
    const a = runTask(o, { env: env(dir), fetchImpl, sleep: async () => {}, pollMs: 0, today: "2026-01-04" });
    const b = runTask(o, { env: env(dir), fetchImpl, sleep: async () => {}, pollMs: 0, today: "2026-01-04" });
    await new Promise((r) => setTimeout(r, 20));
    release();
    const results = await Promise.all([a, b]);
    expect(posts).toBe(1);
    expect(results.filter((r) => r.error?.includes("daily cap"))).toHaveLength(1);
  });

  test("a damaged count file stops paid tasks instead of resetting the cap", async () => {
    const dir = home();
    mkdirSync(join(dir, "skill-state"), { recursive: true });
    writeFileSync(join(dir, "skill-state", "browser-use-2026-01-05.count"), "garbage\n");
    let calls = 0;
    const r = await runTask(parseArgs(["x", "--yes"]), { env: env(dir), fetchImpl: async () => { calls++; return json({ id: "t" }, 202); }, today: "2026-01-05" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("browser-use-2026-01-05.count");
    expect(calls).toBe(0);
  });

  test("a damaged count file asks for the real number rather than a delete that resets the cap", async () => {
    const dir = home();
    mkdirSync(join(dir, "skill-state"), { recursive: true });
    writeFileSync(join(dir, "skill-state", "browser-use-2026-01-06.count"), "\n");
    const r = await runTask(parseArgs(["x", "--yes"]), { env: env(dir), fetchImpl: async () => json({ id: "t" }, 202), today: "2026-01-06" });
    expect(r.error).toContain("real number");
    expect(r.error).not.toContain("fix or delete");
  });

  test("a gateway error keeps the task's place in the cap, because a paid task may have started", async () => {
    const dir = home();
    const r = await runTask(parseArgs(["x", "--yes"]), { env: env(dir), fetchImpl: async () => json({ detail: "bad gateway" }, 502), today: "2026-01-07" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("may or may not have started");
    expect(readFileSync(join(dir, "skill-state", "browser-use-2026-01-07.count"), "utf8").trim()).toBe("1");
  });

  test("a local error after the task starts still reports its id", async () => {
    const fetchImpl = async (url, init = {}) => {
      if (init.method === "POST") return json({ id: "t9" }, 202);
      if (url.endsWith("/status")) return json({ status: "finished" });
      throw new Error("network down");
    };
    const r = await runTask(parseArgs(["x", "--yes"]), { env: env(home()), fetchImpl, sleep: async () => {}, pollMs: 0, today: "2026-01-06" });
    expect(r.ok).toBe(false);
    expect(r.task_id).toBe("t9");
    expect(r.error).toContain("t9");
  });

  test("an unreadable reply to the start call says a task may be running", async () => {
    const fetchImpl = async () => ({ ok: true, status: 202, json: async () => { throw new Error("bad json"); }, text: async () => "<html>" });
    const r = await runTask(parseArgs(["x", "--yes"]), { env: env(home()), fetchImpl, sleep: async () => {}, pollMs: 0, today: "2026-01-07" });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("dashboard");
  });

  test("final task fetch checks HTTP ok and matching task id, and refuses secret query params, metadata IPs, and bad schemas", async () => {
    expect(() => parseArgs(["x", "--start-url", "https://"])).toThrow(/valid http/);
    expect(() => parseArgs(["x", "--schema", "{not-json"])).toThrow(/JSON schema/);
    expect(hasLoginUrl("https://example.com/a?api_" + "key=secret123")).toBe(true);
    expect(hasLoginUrl("//comment@example.com")).toBe(false);
    expect(hasLoginUrl("//deploy:" + "hunter2pass@registry.example.com/pkg")).toBe(true);
    expect(hasLoginUrl("//user:" + "pw@example.com")).toBe(true);
    const meta = await runTask(parseArgs(["open http://" + ["169", "254", "169", "254"].join(".") + "/latest/meta-data", "--yes"]), { env: env(home()), fetchImpl: async () => json({}) });
    expect(meta.ok).toBe(false);
    expect(meta.error).toContain("private network");
    const defaulted = await runTask(parseArgs(["read table", "--start-url", "https://docs.example.com/a"]), { env: env(home()), fetchImpl: async () => json({}) });
    expect(defaulted.needs_yes).toBe(true);
    expect(defaulted.plan.allowed_domains).toEqual(["docs.example.com"]);
    const badFinal = await runTask(parseArgs(["x", "--yes"]), {
      env: env(home()),
      fetchImpl: async (url, init = {}) => {
        if (init.method === "POST") return json({ id: "t10" }, 202);
        if (url.endsWith("/status")) return json({ status: "finished" });
        return json({ detail: "upstream error" }, 502);
      },
      sleep: async () => {},
      pollMs: 0,
      today: "2026-01-08",
    });
    expect(badFinal.ok).toBe(false);
    expect(badFinal.task_id).toBe("t10");
  });

  test("blocks hex IPv4-mapped IPv6, *.localhost, trailing punctuation in prose, private --allow, and unknown short flags", async () => {
    expect(refusal(parseArgs(["open http://[::ffff:127.0.0.1]/"]))).toMatch(/private network/i);
    expect(refusal(parseArgs(["open http://admin.localhost:3000/"]))).toMatch(/private network/i);
    expect(refusal(parseArgs(["Open http://localhost:3000, then copy the table"]))).toMatch(/private network/i);
    expect(() => parseArgs(["read page", "--allow", "db." + "internal"])).toThrow(/private or local/i);
    expect(() => parseArgs(["-y", "read page"])).toThrow(/unknown option/i);
    const preview = await runTask(parseArgs(["fill public form", "--start-url", "https://example.com/form"]), {
      env: { BROWSER_USE_API_KEY: "test-key", GSKILLS_HOME: home() },
    });
    expect(preview.needs_yes).toBe(true);
    expect(preview.plan.task).toBe("fill public form");
    expect(preview.plan.allow_submit).toBe(false);
  });
});
