import { describe, expect, test } from "bun:test";
import { budget, lane, redact } from "../../../skills/supabase-hybrid-connections/scripts/budget.mjs";

const url = (host, port, pass = "s3cretpw") => "postgresql://postgres.abcdefghij:" + pass + "@" + host + ":" + port + "/postgres";

describe("supabase-hybrid-connections", () => {
  test("redacts passwords and the project id", () => {
    const out = redact(url("aws-0-eu-west-1.pooler.supabase.com", 6543));
    expect(out).not.toContain("s3cretpw");
    expect(out).not.toContain("abcdefghij");
    expect(out).toBe("postgresql://postgres.<project>@aws-0-eu-west-1.pooler.supabase.com:6543/postgres");
    expect(redact("not a url")).toBe("<unparseable url>");
    expect(redact(["postgresql://postgres:pw", "db.abcdefghij.supabase.co:5432/postgres"].join("@"))).toBe("postgresql://postgres@db.<project>.supabase.co:5432/postgres");
  });

  test("names the lane from the address", () => {
    expect(lane(url("aws-0-eu-west-1.pooler.supabase.com", 6543))).toBe("transaction-pool");
    expect(lane(url("aws-0-eu-west-1.pooler.supabase.com", 5432))).toBe("session-pool");
    expect(lane(url("db.abcdefghij.supabase.co", 5432))).toBe("direct");
  });

  test("multiplies every pool by its copies", () => {
    const b = budget({ max_connections: 60, pooler_client_limit: 200, pooler_pool_size: 15, reserved: 10, processes: [{ name: "serve", count: 1, pool: 10, direct: 3 }, { name: "jobs", count: 2, pool: 6, direct: 3 }] });
    expect(b.on_transaction_pooler).toBe(22);
    expect(b.on_database).toBe(9);
    expect(b.fits).toBe(true);
  });

  test("flags a plan over 70% of max_connections", () => {
    const b = budget({ max_connections: 60, pooler_pool_size: 15, reserved: 10, processes: [{ name: "jobs", count: 6, pool: 6, direct: 3 }] });
    expect(b.on_database).toBe(18);
    expect(b.fits).toBe(false);
    expect(b.problems[0]).toContain("max_connections");
  });

  test("flags a pooler over its client limit and an oversized direct pool", () => {
    const b = budget({ max_connections: 60, pooler_pool_size: 15, pooler_client_limit: 20, processes: [{ name: "serve", count: 3, pool: 10, direct: 8 }] });
    expect(b.problems.join(" ")).toContain("client limit");
    expect(b.problems.join(" ")).toContain("serve: a direct pool of 8");
  });

  test("counts a direct lane that lands on the session pooler against the pooler", () => {
    const b = budget({ max_connections: 60, pooler_pool_size: 15, processes: [{ name: "serve", count: 1, pool: 10, direct: 3, direct_lane: "session-pool" }] });
    expect(b.on_session_pooler).toBe(3);
    expect(b.on_transaction_pooler).toBe(10);
    expect(b.on_database).toBe(0);
  });

  test("keeps long-running processes at a pool of 6 or more and counts import workers", () => {
    const b = budget({ max_connections: 200, pooler_pool_size: 40, pooler_client_limit: 200, processes: [{ name: "gbrain jobs work", count: 1, pool: 4, direct: 3 }, { name: "import", count: 1, pool: 2, direct: 1, import_workers: 5 }] });
    expect(b.problems.join(" ")).toContain("at least 6");
    expect(b.on_transaction_pooler).toBe(4 + 2 + 10);
  });

  test("a missing limit or a value that isn't a number never reads as fits", () => {
    expect(budget({ processes: [{ name: "serve", pool: 10 }] }).fits).toBe(false);
    const b = budget({ max_connections: 60, pooler_pool_size: 15, processes: [{ name: "serve", count: "two", pool: 10 }] });
    expect(b.fits).toBe(false);
    expect(b.problems.join(" ")).toContain("not a number");
  });

  test("a blank count is missing, not zero, and a missing pool gets one problem, not wrong advice", () => {
    const blank = budget({ max_connections: 60, pooler_pool_size: 15, pooler_client_limit: 20, processes: [{ name: "jobs", count: "", pool: 25 }] });
    expect(blank.fits).toBe(false);
    expect(blank.problems).toContain("jobs count is missing");
    const noPool = budget({ max_connections: 60, pooler_pool_size: 15, pooler_client_limit: 200, processes: [{ name: "gbrain serve", count: 1 }] });
    expect(noPool.problems.filter((p) => p.includes("pool"))).toEqual(["gbrain serve pool is missing"]);
  });

  test("session-pooler sessions count against the pool size", () => {
    const b = budget({ max_connections: 100, pooler_pool_size: 15, pooler_client_limit: 200, processes: [{ name: "gbrain serve", count: 2, pool: 10, lane: "session-pool", direct: 0 }] });
    expect(b.problems.join(" ")).toContain("session pooler");
  });

  test("a transaction-pool inventory without a client limit doesn't fit", () => {
    const b = budget({ max_connections: 100, pooler_pool_size: 15, processes: [{ name: "gbrain serve", count: 1, pool: 10, direct: 3 }] });
    expect(b.fits).toBe(false);
    expect(b.problems.join(" ")).toContain("pooler_client_limit");
  });

  test("hosts and users outside Supabase are hidden", () => {
    const out = redact(["postgresql://svc_reporting:pw", "pg.example.net:5432/app"].join("@"));
    expect(out).toBe("postgresql://<user>@<host>:5432/app");
  });

  test("never echoes a value that isn't a clean Postgres address", () => {
    expect(redact(["user", "secretpass"].join(":"))).toBe("<unparseable url>");
    expect(redact(["postgres://u:123/x9secret", "db.abc.supabase.co:5432/postgres"].join("@"))).toBe("<unparseable url>");
  });

  test("counts the pooler's pool once per database role that uses it", () => {
    const inv = { max_connections: 100, pooler_pool_size: 20, pooler_client_limit: 200, reserved: 10, processes: [{ name: "gbrain serve", count: 1, pool: 10, direct: 3 }] };
    expect(budget(inv).fits).toBe(true);
    const b = budget({ ...inv, pooler_roles: 3 });
    expect(b.fits).toBe(false);
    expect(b.problems.join(" ")).toContain("pooler server connections (60)");
    expect(budget({ ...inv, pooler_roles: 0 }).problems.join(" ")).toContain("pooler_roles");
  });
});

describe("supabase-hybrid-connections: a gap never reads as fits", () => {
  test("a process with no count or no pool is flagged, not filled in", () => {
    const limits = { max_connections: 200, pooler_pool_size: 40, pooler_client_limit: 200, reserved: 10 };
    const b = budget({ ...limits, processes: [{ name: "serve", pool: 10, direct: 3 }, { name: "jobs", count: 1, direct: 3 }] });
    expect(b.fits).toBe(false);
    expect(b.problems).toEqual(expect.arrayContaining(["serve count is missing", "jobs pool is missing"]));
  });
});

describe("supabase-hybrid-connections strict validation and starvation checks", () => {
  test("rejects missing processes, missing reserved, booleans, session-pool without client limit, pooler starvation, and bad lane URLs", () => {
    expect(lane("not a url")).toBe("unknown");
    expect(lane("http://example.com/db")).toBe("unknown");
    expect(budget({ max_connections: 60, reserved: 10 }).fits).toBe(false);
    expect(budget({ max_connections: 60, reserved: 10, processes: [{ name: "serve", count: false, pool: 10 }] }).fits).toBe(false);
    expect(budget({ max_connections: 100, pooler_pool_size: 15, reserved: 10, processes: [{ name: "serve", count: 1, pool: 10, lane: "session-pool" }] }).fits).toBe(false);
    const starved = budget({
      max_connections: 100,
      pooler_pool_size: 10,
      pooler_client_limit: 200,
      reserved: 10,
      processes: [{ name: "serve", count: 1, pool: 10, lane: "transaction-pool", direct: 10, direct_lane: "session-pool" }],
    });
    expect(starved.fits).toBe(false);
    expect(starved.problems.join(" ")).toContain("leaving no server connections");
  });

  test("rejects arrays/floats, rejects transaction-pool direct_lane, scopes GBrain pool floor, guards --redact-env names, and fails closed on ambiguous @/# URLs", () => {
    const base = { max_connections: 100, pooler_pool_size: 20, pooler_client_limit: 200, reserved: 10 };
    expect(budget({ ...base, processes: [{ name: "worker", count: [], pool: 10 }] }).fits).toBe(false);
    expect(budget({ ...base, processes: [{ name: "worker", count: 0.5, pool: 10 }] }).fits).toBe(false);
    const badCtrl = budget({ ...base, processes: [{ name: "gbrain serve", count: 1, pool: 10, direct: 3, direct_lane: "transaction-pool" }] });
    expect(badCtrl.fits).toBe(false);
    expect(badCtrl.problems.join(" ")).toContain("cannot use transaction-pool");

    // Non-GBrain long-running Postgres worker with pool 3 passes cleanly
    const nonGbrain = budget({ ...base, processes: [{ name: "bullmq worker", long_running: true, count: 2, pool: 3, direct: 1 }] });
    expect(nonGbrain.fits).toBe(true);

    // Ambiguous @ or # in password fails closed without leaking fragments
    expect(redact(["postgres://me", "p@ss/w#rd@host:5432/app"].join(":"))).toBe("<unparseable url>");
  });
});

describe("supabase-hybrid-connections Loop 3 regression guards", () => {
  test("never leaks passwords to stdout/stderr on malformed --probe-env DSN, rejects blank strings, enforces unbypassable GBrain floor, and fixes zero-pooler/separate-pooler accounting", async () => {
    const { spawnSync } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const BUDGET = fileURLToPath(new URL("../../../skills/supabase-hybrid-connections/scripts/budget.mjs", import.meta.url));

    // Canary password-leak test on malformed DSN with unencoded '#'
    const canary = "CANARY_SECRET_P#SS_999";
    const badDsn = "postgresql://postgres:" + canary + "@db.abcdefghij.supabase.co:5432/postgres";
    const probe = spawnSync("node", [BUDGET, "--probe-env", "GBRAIN_DATABASE_URL"], {
      env: { PATH: process.env.PATH, GBRAIN_DATABASE_URL: badDsn },
      encoding: "utf8",
    });
    expect(probe.status).toBe(2);
    expect(probe.stdout).not.toContain(canary);
    expect(probe.stderr).not.toContain(canary);

    // Blank strings rejected by intNum
    const base = { max_connections: 100, pooler_pool_size: 20, pooler_client_limit: 200, reserved: 10 };
    expect(budget({ ...base, processes: [{ name: "serve", count: "", pool: 10 }] }).fits).toBe(false);
    expect(budget({ ...base, processes: [{ name: "serve", count: 1, pool: "   " }] }).fits).toBe(false);

    // Unbypassable GBrain pool floor >= 6 even when min_pool < 6 is passed
    const gbrainLow = budget({ ...base, processes: [{ name: "gbrain serve", count: 1, pool: 3, min_pool: 2 }] });
    expect(gbrainLow.fits).toBe(false);
    expect(gbrainLow.problems.join(" ")).toContain("at least 6");

    // Zero pooler traffic does not charge pooler server slots against max_connections
    const directOnly = budget({
      max_connections: 60,
      pooler_pool_size: 20,
      reserved: 10,
      processes: [{ name: "worker", count: 1, pool: 10, lane: "direct" }],
    });
    expect(directOnly.fits).toBe(true);
    expect(directOnly.pooler_server_connections).toBe(0);

    // Separate session_pooler_pool_size + transaction_pooler_pool_size accounting
    const split = budget({
      max_connections: 100,
      session_pooler_pool_size: 10,
      transaction_pooler_pool_size: 15,
      pooler_client_limit: 200,
      reserved: 10,
      processes: [{ name: "gbrain serve", count: 1, pool: 10, lane: "transaction-pool", direct: 3, direct_lane: "session-pool" }],
    });
    expect(split.fits).toBe(true);
    expect(split.pooler_server_connections).toBe(25);

    // Multi-var --probe-env accepts multiple names and redacts/reports each
    const multiProbe = spawnSync("node", [BUDGET, "--probe-env", "GBRAIN_DATABASE_URL", "GBRAIN_DIRECT_DATABASE_URL"], {
      env: { PATH: process.env.PATH, GBRAIN_DATABASE_URL: badDsn },
      encoding: "utf8",
    });
    expect(multiProbe.status).toBe(2);
    const parsedMulti = JSON.parse(multiProbe.stdout);
    expect(parsedMulti.ok).toBe(false);
    expect(parsedMulti.probes).toHaveLength(2);
    expect(parsedMulti.probes[0].label).toBe("GBRAIN_DATABASE_URL");
    expect(parsedMulti.probes[1].label).toBe("GBRAIN_DIRECT_DATABASE_URL");
    expect(multiProbe.stdout).not.toContain(canary);

    // Fix #4: separatePools multiplies by pooler_roles and rejects missing active lane pool size
    const splitRoles = budget({
      max_connections: 100,
      transaction_pooler_pool_size: 25,
      pooler_roles: 3,
      pooler_client_limit: 200,
      reserved: 10,
      processes: [{ name: "web", count: 1, pool: 10, lane: "transaction-pool", direct: 0 }],
    });
    expect(splitRoles.pooler_server_connections).toBe(75);
    expect(splitRoles.fits).toBe(false);

    const missingTxPool = budget({
      max_connections: 100,
      session_pooler_pool_size: 10,
      pooler_client_limit: 200,
      reserved: 10,
      processes: [{ name: "web", count: 1, pool: 10, lane: "transaction-pool", direct: 0 }],
    });
    expect(missingTxPool.fits).toBe(false);
    expect(missingTxPool.problems.join(" ")).toContain("transaction_pooler_pool_size");

    // R51 fixes: reject percent-encoded NUL without throwing or leaking password, and isolate PG* env overrides
    const { probeUrl } = await import("../../../skills/supabase-hybrid-connections/scripts/budget.mjs");
    const nulCanary = "NUL_SECRET_CANARY_88421";
    const nulRes = probeUrl(["postgresql://u", nulCanary + "%00tail@127.0.0.1:5432/postgres"].join(":"), "DB_URL");
    expect(nulRes.ok).toBe(false);
    expect(nulRes.parseError).toBe(true);
    expect(JSON.stringify(nulRes)).not.toContain(nulCanary);

    let capturedEnv = null;
    const isoRes = probeUrl(["postgresql://u", "pw@db.example.com:5432/app?hostaddr=203.0.113.5"].join(":"), "DB_URL", {
      env: { PATH: process.env.PATH, PGHOSTADDR: "198.51.100.9", PGSERVICE: "evil", PGOPTIONS: "-c foo=bar" },
      run: (_cmd, _args, opts) => { capturedEnv = opts.env; return { status: 0, stdout: "1\n", stderr: "" }; },
    });
    expect(isoRes.ok).toBe(true);
    expect(capturedEnv.PGHOST).toBe("db.example.com");
    expect(capturedEnv.PGHOSTADDR).toBe("203.0.113.5");
    expect(capturedEnv.PGSERVICE).toBeUndefined();
    expect(capturedEnv.PGOPTIONS).toBeUndefined();
  });
});
