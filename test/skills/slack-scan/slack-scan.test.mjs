import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { itemKey, main, statePath } from "../../../skills/slack-scan/scripts/scan-state.mjs";

const SCRIPT = fileURLToPath(new URL("../../../skills/slack-scan/scripts/scan-state.mjs", import.meta.url));

const NOW = Date.parse("2026-03-10T14:00:00Z");
const env = () => ({ GSKILLS_HOME: mkdtempSync(join(tmpdir(), "gskills-")) });
const call = (argv, opts) => { const out = []; const code = main(argv, { write: (s) => out.push(s), nowMs: NOW, ...opts }); return { code, out }; };

describe("slack-scan state", () => {
  test("first scan lists a day of Slack pages; done moves the window", () => {
    const e = env();
    const calls = [];
    const run = (cmd, args) => { calls.push(args); return { code: 0, out: JSON.stringify([{ slug: "slack/C0EXAMPLE/2026-03-10", title: "#launch 2026-03-10" }]) }; };
    const first = call(["pages"], { env: e, run });
    expect(JSON.parse(first.out[0])).toMatchObject({ ok: true, first_scan: true, since: "2026-03-09T14:00:00.000Z", pages: [{ slug: "slack/C0EXAMPLE/2026-03-10", channel: "C0EXAMPLE", day: "2026-03-10" }] });
    expect(calls[0]).toEqual(["list", "--type", "slack", "--updated-after", "2026-03-09T14:00:00.000Z", "--sort", "updated_asc", "--limit", "100", "--json"]);
    expect(JSON.parse(first.out[0]).after_delivery).toBe("node " + SCRIPT + " done --until 2026-03-10T14:00:00.000Z");
    expect(call(["done"], { env: e, run }).code).toBe(2);
    call(["done", "--until", "2026-03-10T14:00:00.000Z"], { env: e, run });
    expect(statSync(statePath(e)).mode & 0o777).toBe(0o600);
    const second = call(["pages"], { env: e, run, nowMs: NOW + 3_600_000 });
    expect(JSON.parse(second.out[0]).since).toBe("2026-03-10T14:00:00.000Z");
  });

  test("keys ignore case, punctuation and markup, and dismissed items stay dismissed", () => {
    const e = env();
    const k = itemKey("C0EXAMPLE", "Can someone review the <b>launch</b> checklist?");
    expect(k).toBe(itemKey("C0EXAMPLE", "can someone review the launch checklist"));
    expect(k).not.toBe(itemKey("C0OTHER", "can someone review the launch checklist"));
    expect(call(["dismiss", k, "--why", "already handled"], { env: e }).code).toBe(0);
    expect(call(["dismiss", k, "--why", "already handled"], { env: e, nowMs: NOW + 1000 }).code).toBe(0);
    expect(JSON.parse(readFileSync(statePath(e), "utf8")).dismissed).toEqual([{ key: k, at: "2026-03-10T14:00:01.000Z", why: "already handled" }]);
    expect(JSON.parse(call(["check", k, "0000000000000000"], { env: e }).out[0])).toEqual({ [k]: true, "0000000000000000": false });
  });

  test("dismissals expire after 60 days", () => {
    const e = env();
    const k = itemKey("C0EXAMPLE", "old item");
    call(["dismiss", k], { env: e });
    expect(JSON.parse(call(["check", k], { env: e, nowMs: NOW + 61 * 86_400_000 }).out[0])).toEqual({ [k]: false });
    call(["done", "--until", "2026-05-10T14:00:00.000Z"], { env: e, nowMs: NOW + 61 * 86_400_000 });
    expect(JSON.parse(readFileSync(statePath(e), "utf8")).dismissed).toEqual([]);
  });

  test("refuses a made-up key and reports an unreadable brain", () => {
    const e = env();
    expect(call(["dismiss", "not-a-key"], { env: e }).code).toBe(2);
    const err = [];
    const r = call(["pages"], { env: e, run: () => ({ code: 127, out: "" }), writeErr: (s) => err.push(s) });
    expect(r.code).toBe(4);
    expect(JSON.parse(r.out[0]).problem).toBe("GBrain is not installed");
  });

  test("a long backlog is scanned in pieces, never skipped", () => {
    const e = env();
    const rows = Array.from({ length: 100 }, (_, i) => ({ slug: "slack/C0EXAMPLE/2026-03-" + String(1 + (i % 9)).padStart(2, "0"), updated_at: "2026-03-10T0" + Math.floor(i / 12) + ":00:00.000Z" }));
    const r = JSON.parse(call(["pages"], { env: e, run: () => ({ code: 0, out: JSON.stringify(rows) }) }).out[0]);
    expect(r.truncated).toBe(true);
    expect(r.after_delivery).toBe("node " + SCRIPT + " done --until 2026-03-10T08:00:00.000Z --after-slug " + rows[99].slug);
  });

  test("a slug or time with shell characters is quoted in the printed command", () => {
    const e = env();
    const rows = Array.from({ length: 100 }, () => ({ slug: "slack/C0EXAMPLE/2026-03-10 $(touch pwned)", updated_at: "2026-03-10T08:00:00Z; touch pwned" }));
    const r = JSON.parse(call(["pages"], { env: e, run: () => ({ code: 0, out: JSON.stringify(rows) }) }).out[0]);
    expect(r.after_delivery).toBe("node " + SCRIPT + " done --until '2026-03-10T08:00:00Z; touch pwned' --after-slug 'slack/C0EXAMPLE/2026-03-10 $(touch pwned)'");
  });

  test("a corrupt state file is left alone and the message text comes from stdin", () => {
    const e = env();
    const k = itemKey("C0EXAMPLE", "hello there");
    call(["dismiss", k], { env: e });
    require("node:fs").writeFileSync(statePath(e), "{oops");
    expect(call(["dismiss", k], { env: e }).code).toBe(1);
    expect(readFileSync(statePath(e), "utf8")).toBe("{oops");
    expect(call(["key", "C0EXAMPLE"], { env: e, readStdin: () => "Hello, there!" }).out[0]).toBe(k);
  });

  test("a full page with one shared time pages on by slug, even when GBrain caps the page at 100", () => {
    const e = env();
    const all = Array.from({ length: 250 }, (_, i) => ({ slug: "slack/C0EXAMPLE/2026-03-10-" + String(i).padStart(3, "0"), updated_at: "2026-03-10T05:00:00.000Z", updated_at_iso: "2026-03-10T05:00:00.000000Z" }));
    const seen = [];
    const run = (cmd, a) => {
      const after = a[a.indexOf("--updated-after") + 1], s = a.indexOf("--updated-after-slug");
      const rows = all.filter((r) => r.updated_at_iso > after || (s >= 0 && r.updated_at_iso === after && r.slug > a[s + 1])).slice(0, 100);
      return { code: 0, out: JSON.stringify(rows) };
    };
    call(["done", "--until", "2026-03-10T04:00:00.000Z"], { env: e });
    for (let k = 0; k < 4; k++) {
      const r = JSON.parse(call(["pages"], { env: e, run }).out[0]);
      seen.push(...r.pages.map((p) => p.slug));
      call(["done", ...r.after_delivery.split(" ").slice(3)], { env: e });
    }
    expect(new Set(seen).size).toBe(250);
    expect(JSON.parse(readFileSync(statePath(e), "utf8")).last_slug).toBeUndefined();
  });

  test("keys tell apart non-Latin messages and mentions, and come from a file", () => {
    expect(itemKey("C1", "会議は明日です")).not.toBe(itemKey("C1", "Встреча завтра"));
    expect(itemKey("C1", "<@U1> can you review?")).not.toBe(itemKey("C1", "<@U2> can you review?"));
    const e = env();
    const f = join(statePath(e), "..", "..", "msg.txt");
    require("node:fs").mkdirSync(join(f, ".."), { recursive: true });
    require("node:fs").writeFileSync(f, "Hello, there!\nGSKILLS_END\n$(whoami)");
    expect(call(["key", "C0EXAMPLE", "--file", f], { env: e }).out[0]).toBe(itemKey("C0EXAMPLE", "hello there gskills end whoami"));
  });

  test("an item already shown in a digest is not raised again, even when its page comes back", () => {
    const e = env();
    const k = itemKey("C0EXAMPLE", "can you send the deck");
    expect(JSON.parse(call(["check", k], { env: e }).out[0])).toEqual({ [k]: false });
    expect(call(["shown", k], { env: e }).code).toBe(0);
    expect(JSON.parse(call(["check", k], { env: e }).out[0])).toEqual({ [k]: true });
    expect(JSON.parse(call(["check", k], { env: e, nowMs: NOW + 15 * 86_400_000 }).out[0])).toEqual({ [k]: false });
  });

  test("a change waits for another run's lock, never writes around it, and frees its own", () => {
    const e = env();
    const k = itemKey("C0EXAMPLE", "locked item");
    const lock = statePath(e) + ".lock";
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, "1");
    const busy = call(["dismiss", k], { env: e });
    expect(busy.code).toBe(1);
    expect(JSON.parse(busy.out[0]).problem).toContain("another run");
    expect(existsSync(statePath(e))).toBe(false);
    utimesSync(lock, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000));
    expect(JSON.parse(call(["shown", k], { env: e }).out[0]).problem).toContain("over a minute old");
    expect(existsSync(lock)).toBe(true);
    rmSync(lock);
    expect(call(["dismiss", k], { env: e }).code).toBe(0);
    expect(existsSync(lock)).toBe(false);
    expect(JSON.parse(call(["check", k], { env: e }).out[0])).toEqual({ [k]: true });
  });
});

describe("slack-scan: the after_delivery command", () => {
  test("runs as printed from any folder and records the scan", () => {
    const e = env();
    const run = () => ({ code: 0, out: JSON.stringify([{ slug: "slack/C0EXAMPLE/2026-03-10", title: "#launch 2026-03-10" }]) });
    const printed = JSON.parse(call(["pages"], { env: e, run }).out[0]).after_delivery;
    const r = spawnSync("bash", ["-c", printed], { cwd: tmpdir(), env: { PATH: process.env.PATH, ...e }, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(readFileSync(statePath(e), "utf8")).last_scan).toBe("2026-03-10T14:00:00.000Z");
  });
});

describe("slack-scan link identity, schema validation, and clock skew", () => {
  test("preserves Slack link URLs in keys, supports --id and --scope, fails closed on wrong-shaped state, and tolerates minor clock skew", () => {
    expect(itemKey("C1", "Please approve <https://example.com/pr/1|this>")).not.toBe(
      itemKey("C1", "Please approve <https://example.com/pr/2|this>")
    );
    const e = env();
    const k1 = call(["key", "C1", "--id", "1710000001.000100"], { env: e }).out[0];
    const k2 = call(["key", "C1", "--id", "1710000002.000200"], { env: e }).out[0];
    expect(k1).not.toBe(k2);
    expect(call(["check", "not-hex"], { env: e }).code).toBe(2);
    expect(call(["done", "--until", new Date(NOW + 5000).toISOString()], { env: e }).code).toBe(0);
    writeFileSync(statePath(e), JSON.stringify({ last_scan: null, dismissed: "corrupt", shown: [] }));
    expect(call(["dismiss", k1], { env: e }).code).toBe(1);
    expect(readFileSync(statePath(e), "utf8")).toContain("corrupt");
  });

  test("isolates distinct punctuation scopes, supports --anchor text hashing, rejects invalid entry timestamps, and emits after_delivery_args", () => {
    const e = env();
    expect(statePath(e, "team:a")).not.toBe(statePath(e, "team/a"));
    expect(statePath(e, "???")).not.toBe(statePath(e));
    expect(call(["--scope", "   ", "pages"], { env: e }).code).toBe(2);

    expect(itemKey("C1", "Can you approve this?", { anchor: "2026-03-10 9:00 AM|Alex" })).not.toBe(
      itemKey("C1", "Can you approve this?", { anchor: "2026-03-11 9:00 AM|Alex" })
    );

    const kValid = itemKey("C1", "x", { id: "slack/C1/2026-03-10|9:00 AM|Alex" });
    call(["shown", kValid], { env: e });
    writeFileSync(statePath(e), JSON.stringify({ last_scan: "2026-03-10T10:00:00Z", dismissed: [{ key: kValid, at: "not-a-date" }], shown: [] }));
    expect(call(["shown", kValid], { env: e }).code).toBe(1);

    const e2 = env();
    const out = JSON.parse(call(["pages"], { env: e2, run: () => ({ code: 0, out: "[]" }) }).out[0]);
    expect(Array.isArray(out.after_delivery_args)).toBe(true);
    expect(out.after_delivery_args[0]).toBe("done");
  });
});

describe("slack-scan Loop 3 regression guards", () => {
  test("handles --help before state load, --pages-file with updated_at, capped-100 refusal, body-hashed --id, multi-key dismiss, empty-key rejection, and monotonic done", () => {
    const e = env();
    // --help succeeds even when state file is corrupt
    mkdirSync(dirname(statePath(e)), { recursive: true });
    writeFileSync(statePath(e), "{not-valid-json");
    expect(call(["--help"], { env: e }).code).toBe(0);

    // --pages-file MCP-only mode filters by since and sorts ascending by (updated_at, slug)
    const e2 = env();
    const pagesFile = join(e2.GSKILLS_HOME, "pages.json");
    writeFileSync(pagesFile, JSON.stringify([
      { slug: "slack/C1/2026-03-01", title: "#old", updated_at: "2026-03-01T10:00:00.000Z" },
      { slug: "slack/C1/2026-03-10", title: "#ops-late", updated_at: "2026-03-10T12:00:00.000Z" },
      { slug: "slack/C1/2026-03-09", title: "#ops-early", updated_at: "2026-03-09T18:00:00.000Z" },
    ]));
    const pRes = call(["pages", "--pages-file", pagesFile], { env: e2 });
    expect(pRes.code).toBe(0);
    const pJson = JSON.parse(pRes.out[0]);
    expect(pJson.pages.map((p) => p.slug)).toEqual(["slack/C1/2026-03-09", "slack/C1/2026-03-10"]);
    expect(pJson.pages[1].updated_at).toBe("2026-03-10T12:00:00.000Z");

    // Capped-100 pages missing updated_at on last row fails closed (exit 1)
    const hundred = Array.from({ length: 100 }, (_, i) => ({ slug: "slack/C1/2026-03-" + String(i + 1).padStart(2, "0"), title: "#ops" }));
    const capRes = call(["pages"], { env: e2, run: () => ({ code: 0, out: JSON.stringify(hundred) }) });
    expect(capRes.code).toBe(1);
    expect(JSON.parse(capRes.out[0]).ok).toBe(false);

    // Empty / punctuation-only key text exits 2
    expect(call(["key", "C1", "!!!   "], { env: e2 }).code).toBe(2);

    // --id combined with --file hashes body too so same-minute messages differ
    const f1 = join(e2.GSKILLS_HOME, "m1.txt");
    const f2 = join(e2.GSKILLS_HOME, "m2.txt");
    writeFileSync(f1, "First urgent message");
    writeFileSync(f2, "Second distinct message");
    const kA = call(["key", "C1", "--id", "1710000001.000100", "--file", f1], { env: e2 }).out[0];
    const kB = call(["key", "C1", "--id", "1710000001.000100", "--file", f2], { env: e2 }).out[0];
    expect(kA).not.toBe(kB);

    // Multi-key dismiss works and missing --why value exits 2
    expect(call(["dismiss", kA, kB, "--why"], { env: e2 }).code).toBe(2);
    expect(call(["dismiss", kA, kB, "--why", "handled"], { env: e2 }).code).toBe(0);
    expect(JSON.parse(call(["check", kA, kB], { env: e2 }).out[0])).toEqual({ [kA]: true, [kB]: true });

    // done is monotonic and rejects backwards cursor
    expect(call(["done", "--until", "2026-03-10T13:00:00.000Z"], { env: e2 }).code).toBe(0);
    expect(call(["done", "--until", "2026-03-10T12:00:00.000Z"], { env: e2 }).code).toBe(2);
  });

  test("review fixes: legacy link-stripped keys match via check, and --pages-file never stamps wall-clock now on unknown completeness", async () => {
    const { legacyItemKey } = await import("../../../skills/slack-scan/scripts/scan-state.mjs");
    const e = env();
    const msg = "Please check <https://example.com/pr/9|this PR> today";
    const legacy = legacyItemKey("C1", msg);
    expect(call(["dismiss", legacy], { env: e }).code).toBe(0);
    const pair = call(["key", "C1", "--with-legacy"], { env: e, readStdin: () => msg }).out[0];
    const [currentKey, legacyKey] = pair.split(",");
    expect(legacyKey).toBe(legacy);
    expect(currentKey).not.toBe(legacy);
    const checked = JSON.parse(call(["check", pair], { env: e }).out[0]);
    expect(checked[currentKey]).toBe(true);

    // Raw/partial --pages-file without order=updated_asc or complete=true refuses emitting cursor so newest-N exports cannot skip older unread pages
    const rawFile = join(e.GSKILLS_HOME, "raw-pages.json");
    writeFileSync(rawFile, JSON.stringify([
      { slug: "slack/C1/2026-03-10", title: "#ops", updated_at: "2026-03-10T11:00:00.000Z" },
    ]));
    const rawOut = JSON.parse(call(["pages", "--pages-file", rawFile], { env: e }).out[0]);
    expect(rawOut.completeness).toBe("unknown");
    expect(rawOut.after_delivery_args).toBeNull();
    expect(rawOut.cursor_blocked).toContain("order=updated_asc");

    // Partial --pages-file WITH order=updated_asc emits contiguous continuation cursor
    const ascFile = join(e.GSKILLS_HOME, "asc-pages.json");
    writeFileSync(ascFile, JSON.stringify({
      complete: false,
      order: "updated_asc",
      pages: [{ slug: "slack/C1/2026-03-10", title: "#ops", updated_at: "2026-03-10T11:00:00.000Z" }],
    }));
    const ascOut = JSON.parse(call(["pages", "--pages-file", ascFile], { env: e }).out[0]);
    expect(ascOut.completeness).toBe("truncated");
    expect(ascOut.after_delivery_args).toEqual(["done", "--until", "2026-03-10T11:00:00.000Z", "--after-slug", "slack/C1/2026-03-10"]);

    // Envelope with complete: true and fetched_at uses fetched_at cleanly
    const envFile = join(e.GSKILLS_HOME, "env-pages.json");
    writeFileSync(envFile, JSON.stringify({
      complete: true,
      limit: 50,
      fetched_at: "2026-03-10T13:30:00.000Z",
      pages: [{ slug: "slack/C1/2026-03-10", title: "#ops", updated_at: "2026-03-10T11:00:00.000Z" }],
    }));
    const envOut = JSON.parse(call(["pages", "--pages-file", envFile], { env: e }).out[0]);
    expect(envOut.completeness).toBe("complete");
    expect(envOut.after_delivery_args).toEqual(["done", "--until", "2026-03-10T13:30:00.000Z"]);

    // Unparseable timestamp in --pages-file fails closed
    const badFile = join(e.GSKILLS_HOME, "bad-pages.json");
    writeFileSync(badFile, JSON.stringify([{ slug: "slack/C1/2026-03-10", title: "#ops", updated_at: "not-a-date" }]));
    expect(call(["pages", "--pages-file", badFile], { env: e }).code).toBe(1);

    // Fix #7: exact origin/main legacy key with mention + link matches on default documented key->check flow
    const eLeg = env();
    const mentionLink = "<@U123> can you review <https://example.com/doc|the doc> today?";
    const v1Key = legacyItemKey("C1", mentionLink);
    expect(call(["dismiss", v1Key], { env: eLeg }).code).toBe(0);
    const docKey = call(["key", "C1"], { env: eLeg, readStdin: () => mentionLink }).out[0];
    expect(JSON.parse(call(["check", docKey], { env: eLeg }).out[0])[docKey]).toBe(true);

    // Fix #6: sub-millisecond timestamp precision & quiet-day complete:true with limit rows all older than cursor
    const eSub = env();
    expect(call(["done", "--until", "2026-03-10T12:00:00.123100Z", "--after-slug", "slack/C9/2026-03-10"], { env: eSub }).code).toBe(0);
    const subFile = join(eSub.GSKILLS_HOME, "sub-ms.json");
    writeFileSync(subFile, JSON.stringify({
      complete: true,
      pages: [
        { slug: "slack/C1/2026-03-10", title: "#later-sub-ms", updated_at: "2026-03-10T12:00:00.123900Z" },
      ],
    }));
    const subOut = JSON.parse(call(["pages", "--pages-file", subFile], { env: eSub }).out[0]);
    expect(subOut.pages.map((p) => p.slug)).toEqual(["slack/C1/2026-03-10"]);

    const quietFile = join(eSub.GSKILLS_HOME, "quiet.json");
    writeFileSync(quietFile, JSON.stringify({
      complete: true,
      limit: 2,
      pages: [
        { slug: "slack/C1/2026-03-01", title: "#old1", updated_at: "2026-03-01T10:00:00Z" },
        { slug: "slack/C2/2026-03-01", title: "#old2", updated_at: "2026-03-01T11:00:00Z" },
      ],
    }));
    const quietRes = call(["pages", "--pages-file", quietFile], { env: eSub });
    expect(quietRes.code).toBe(0);
    expect(JSON.parse(quietRes.out[0]).pages).toEqual([]);
  });
});
