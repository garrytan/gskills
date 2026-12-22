import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { copyLib } from "../../../lib/install/shared.mjs";
import { scanSkillDir } from "../../../lib/skill-threat-rules.mjs";
import { EXIT_CODES } from "../../../lib/skill-cli.mjs";
import {
  canonicalizeUrl,
  parseFeedXml,
  pinnedFormPost,
  processPulseItems,
  runPulse,
  runPulseCli,
  sanitizeUrlForReport,
} from "../../../skills/last30days-pulse/scripts/pulse.mjs";

const REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCRIPT = join(REPO, "skills/last30days-pulse/scripts/pulse.mjs");
const HELLO_FIXTURES = join(REPO, "skills/last30days-pulse/examples/hello-pulse-fixtures.json");
const SKILL_DIR = join(REPO, "skills/last30days-pulse");

const publicLookup = async () => [{ address: "203.0.113.30", family: 4 }];
const noopSleep = async () => {};

function runCliProc(args, opts = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

describe("last30days-pulse", () => {
  test("never calls raw global fetch and imports lib/fetch-page.mjs and lib/x-read.mjs", () => {
    const src = readFileSync(SCRIPT, "utf8");
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    expect(/(?<![\w.])fetch\s*\(/.test(stripped)).toBe(false);
    expect(src).toContain("../../../lib/fetch-page.mjs");
    expect(src).toContain("../../../lib/x-read.mjs");
  });

  test("offline fixture example runs cleanly with exit 0 and cross-source dedup", () => {
    const res = runCliProc([
      "local sql analytics",
      "--now", "2026-12-07T00:00:00Z",
      "--fixtures", HELLO_FIXTURES,
      "--json",
    ]);
    expect(res.status).toBe(EXIT_CODES.OK);
    expect(res.stderr).toBe("");
    const data = JSON.parse(res.stdout);
    expect(data.ok).toBe(true);
    expect(data.coverage.status).toBe("full");
    expect(data.coverage.ok).toBe(4);
    expect(data.stats.exact_duplicates_merged).toBe(1);
    expect(data.items[0].sources).toEqual(["hn", "github"]);
  });

  test("--selftest --json exits 0", () => {
    const res = runCliProc(["--selftest", "--json"]);
    expect(res.status).toBe(EXIT_CODES.OK);
    const data = JSON.parse(res.stdout);
    expect(data.ok).toBe(true);
    expect(data.failed).toBe(0);
  });

  test("canonicalizeUrl strips tracking params, www, hash, and trailing slash", () => {
    expect(canonicalizeUrl("https://WWW.Example.com/post/1/?utm_source=hn&ref=front&id=42#top"))
      .toBe("https://example.com/post/1?id=42");
    expect(canonicalizeUrl("javascript:alert(1)")).toBe("");
  });

  test("enforces strict two-sided 30-day window and engagement-normalized scoring + clustering", () => {
    const nowMs = Date.parse("2026-12-07T00:00:00Z");
    const r = processPulseItems(
      [
        { source: "hn", title: "Embedded SQLite Vector Index Ships v3", url: "https://example.com/v3?utm_campaign=launch", published_at: "2026-12-06T00:00:00Z", engagement: 400 },
        { source: "github", title: "Embedded SQLite Vector Index Ships v3", url: "https://example.com/v3/", published_at: "2026-12-05T12:00:00Z", engagement: 2000 },
        { source: "bluesky", title: "Embedded SQLite Vector Index v3 release benchmarks", url: "https://bsky.app/profile/dev.example/post/1", published_at: "2026-12-06T06:00:00Z", engagement: 80 },
        { source: "hn", title: "Exact boundary 30 days ago", url: "https://example.com/boundary", published_at: "2026-11-07T00:00:00Z", engagement: 50 },
        { source: "hn", title: "Stale 30d + 1s ago", url: "https://example.com/stale", published_at: "2026-11-06T23:59:59Z", engagement: 999 },
        { source: "exa", title: "Future timestamp ignored", url: "https://example.com/future", published_at: "2026-12-07T00:00:01Z", engagement: null },
        { source: "exa", title: "Missing timestamp ignored", url: "https://example.com/undated", published_at: "", engagement: null },
      ],
      { nowMs, days: 30 },
    );
    expect(r.stats.excluded.stale).toBe(1);
    expect(r.stats.excluded.future).toBe(1);
    expect(r.stats.excluded.undated).toBe(1);
    expect(r.stats.exact_duplicates_merged).toBe(1);
    expect(r.stats.deduped_items).toBe(3);
    expect(r.items[0].sources).toEqual(["hn", "github"]);
    expect(r.clusters.some((c) => c.cross_source_count >= 3)).toBe(true);
  });

  test("configured keys alone never opt a topic into additional services", async () => {
    const requests = [];
    const record = async (url) => {
      requests.push(new URL(url).hostname);
      return Response.json({ hits: [] });
    };
    const report = await runPulse({
      topic: "sample topic",
      env: {
        EXA_API_KEY: "fixture", X_BEARER_TOKEN: "fixture", YOUTUBE_API_KEY: "fixture",
        PERPLEXITY_API_KEY: "fixture", REDDIT_CLIENT_ID: "fixture", REDDIT_CLIENT_SECRET: "fixture",
      },
      lookup: publicLookup, fetchImpl: record, postImpl: record, sleep: noopSleep,
    });
    expect(Object.keys(report.coverage.by_source).sort()).toEqual(["arxiv", "bluesky", "devto", "github", "hn"]);
    expect(requests.sort()).toEqual(["api.github.com", "dev.to", "export.arxiv.org", "hn.algolia.com", "public.api.bsky.app"]);
  });

  test("mocks official public & keyed adapters (HN, GitHub, Bluesky, arXiv, Dev.to, Reddit, RSS, Exa, X, YouTube, Perplexity) + 429 retry", async () => {
    let hnCalls = 0;
    const fetchImpl = async (url) => {
      if (url.includes("hn.algolia.com")) {
        hnCalls++;
        if (hnCalls === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "1" } });
        return new Response(
          JSON.stringify({
            hits: [{ objectID: "1", title: "HN Story on WebAssembly", url: "https://example.com/wasm", created_at: "2026-12-05T10:00:00Z", points: 120, num_comments: 40, author: "a1" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("api.github.com")) {
        return new Response(
          JSON.stringify({
            items: [{ full_name: "acme/wasm-kit", description: "WASM runtime", html_url: "https://github.com/acme/wasm-kit", pushed_at: "2026-12-04T00:00:00Z", stargazers_count: 500, forks_count: 40, owner: { login: "acme" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("public.api.bsky.app")) {
        return new Response(
          JSON.stringify({
            posts: [{ uri: "at://did:plc:1/app.bsky.feed.post/abc", author: { handle: "dev.example" }, record: { text: "Great WASM benchmark today", createdAt: "2026-12-06T08:00:00Z" }, likeCount: 25, repostCount: 5, replyCount: 3 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("export.arxiv.org")) {
        return new Response(
          '<?xml version="1.0"?><feed><entry><title>Fast WASM Sandboxes</title><link rel="alternate" href="https://arxiv.org/abs/2612.0001"/><published>2026-12-01T00:00:00Z</published><author><name>Lab A</name></author></entry></feed>',
          { status: 200, headers: { "content-type": "application/atom+xml" } },
        );
      }
      if (url.includes("dev.to/api")) {
        return new Response(
          JSON.stringify([{ title: "Dev.to WASM guide", url: "https://dev.to/acme/wasm", published_timestamp: "2026-12-03T00:00:00Z", public_reactions_count: 44, comments_count: 8, user: { username: "acme" } }]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("reddit.com")) {
        return new Response(
          JSON.stringify({ data: { children: [{ data: { title: "Reddit WASM thread", url: "https://example.com/wasm-reddit", created_utc: 1796342400, score: 88, num_comments: 21, author: "r1", subreddit: "programming", is_self: false } }] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("api.x.com/2/tweets/search/recent")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "12345", text: "WASM component model update", author_id: "u1", created_at: "2026-12-06T01:00:00Z", public_metrics: { like_count: 75, retweet_count: 15, reply_count: 4, quote_count: 2 } }],
            includes: { users: [{ id: "u1", username: "wasm_news" }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("googleapis.com/youtube/v3")) {
        return new Response(
          JSON.stringify({
            items: [{ id: { videoId: "vid999" }, snippet: { title: "WASM deep dive", publishedAt: "2026-12-02T12:00:00Z", channelTitle: "TechTalks" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("feed.example.com/rss.xml")) {
        return new Response(
          '<?xml version="1.0"?><rss><channel><item><title>RSS WASM note</title><link>https://example.com/rss-wasm</link><pubDate>Thu, 03 Dec 2026 10:00:00 GMT</pubDate></item></channel></rss>',
          { status: 200, headers: { "content-type": "application/rss+xml" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const postImpl = async (url) => {
      if (url.includes("api.exa.ai/search")) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            results: [
              { title: "Exa fresh WASM article", url: "https://example.com/exa-fresh", publishedDate: "2026-12-04T00:00:00Z" },
              { title: "Exa stale article (must be filtered!)", url: "https://example.com/exa-stale", publishedDate: "2026-01-01T00:00:00Z" },
            ],
          }),
        };
      }
      if (url.includes("api.perplexity.ai")) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({
            search_results: [{ title: "Perplexity WASM digest", url: "https://example.com/pplx-wasm", date: "2026-12-05T00:00:00Z" }],
          }),
        };
      }
      if (url.includes("reddit.com/api/v1/access_token")) {
        return { ok: true, status: 200, body: JSON.stringify({ access_token: "tok-test-oauth" }) };
      }
      return { ok: false, status: 404, error: "not found" };
    };

    const env = {
      EXA_API_KEY: ["exa", "synth", "canary", "9911"].join("_"),
      X_BEARER_TOKEN: ["xbt", "synth", "canary", "8822"].join("_"),
      YOUTUBE_API_KEY: ["ytk", "synth", "canary", "7733"].join("_"),
      PERPLEXITY_API_KEY: ["pplx", "synth", "canary", "6644"].join("_"),
      GITHUB_TOKEN: ["ght", "synth", "canary", "5555"].join("_"),
      REDDIT_CLIENT_ID: ["rcid", "synth", "4444"].join("_"),
      REDDIT_CLIENT_SECRET: ["rcsec", "synth", "canary", "3333"].join("_"),
    };

    const report = await runPulse({
      topic: "WebAssembly components",
      now: "2026-12-07T00:00:00Z",
      days: 30,
      rssUrls: ["https://feed.example.com/rss.xml"],
      sources: ["hn", "github", "bluesky", "arxiv", "devto", "reddit", "rss", "exa", "x", "youtube", "perplexity"],
      env,
      lookup: publicLookup,
      fetchImpl,
      postImpl,
      sleep: noopSleep,
    });

    expect(hnCalls).toBe(2); // verified 429 retry

    // Persistent 429 stops strictly at max_429_retries (2 retries = 3 attempts total) and throws exit 4
    let persistCalls = 0;
    await expect(
      runPulse({
        topic: "retry cap",
        now: "2026-12-07T00:00:00Z",
        sources: ["hn"],
        minSources: 1,
        lookup: publicLookup,
        sleep: noopSleep,
        fetchImpl: async () => {
          persistCalls++;
          return new Response("too many", { status: 429 });
        },
      }),
    ).rejects.toMatchObject({ code: "GSKILLS_PULSE_NO_COVERAGE", exitCode: EXIT_CODES.UNAVAILABLE });
    expect(persistCalls).toBe(3);
    expect(report.coverage.status).toBe("full");
    expect(report.coverage.ok).toBe(11);
    expect(report.stats.excluded.stale).toBe(1); // Exa stale item rejected by strict local window!
    expect(report.items.length).toBe(11);
  });

  test("secret-scrubbing canary strips all configured keys across stdout, stderr, JSON, Markdown, and error envelopes", async () => {
    const canaryExa = ["CANARY", "EXA", "TOKEN", "987654321"].join("-");
    const canaryYt = ["CANARY", "YT", "SECRET", "123456789"].join("-");
    const env = { EXA_API_KEY: canaryExa, YOUTUBE_API_KEY: canaryYt };

    let outBuf = "";
    let errBuf = "";
    const stdout = { write: (s) => { outBuf += s; } };
    const stderr = { write: (s) => { errBuf += s; } };

    // 1. Force error envelope containing canary in adapter error message
    const codeFail = await runPulseCli(
      ["canary topic", "--now", "2026-12-07T00:00:00Z", "--sources", "exa,youtube", "--min-sources", "2", "--json"],
      {
        env,
        stdout,
        stderr,
        lookup: publicLookup,
        sleep: noopSleep,
        fetchImpl: async (u) => new Response("failed url " + u + " key=" + canaryYt, { status: 500 }),
        postImpl: async () => ({ ok: false, status: 500, error: "upstream echoed " + canaryExa }),
      },
    );
    expect(codeFail).toBe(EXIT_CODES.UNAVAILABLE);
    expect(outBuf).toBe("");
    expect(errBuf).not.toContain(canaryExa);
    expect(errBuf).not.toContain(canaryYt);
    expect(errBuf).toContain("[REDACTED]");

    // 2. Verify JSON & Markdown outputs scrub canary even if echoed inside an item title
    outBuf = "";
    errBuf = "";
    const codeOk = await runPulseCli(
      ["canary topic", "--now", "2026-12-07T00:00:00Z", "--sources", "exa", "--markdown"],
      {
        env,
        stdout,
        stderr,
        lookup: publicLookup,
        sleep: noopSleep,
        postImpl: async () => ({
          ok: true,
          status: 200,
          body: JSON.stringify({
            results: [{ title: "Leaked " + canaryExa + " and " + canaryYt, url: "https://example.com/a", publishedDate: "2026-12-05T00:00:00Z" }],
          }),
        }),
      },
    );
    expect(codeOk).toBe(EXIT_CODES.OK);
    expect(outBuf).not.toContain(canaryExa);
    expect(outBuf).not.toContain(canaryYt);
    expect(errBuf).toBe("");
  });

  test("parseFeedXml refuses DOCTYPE/ENTITY XXE feeds and partial coverage returns exit 3", () => {
    expect(() => parseFeedXml('<!DOCTYPE a [<!ENTITY b "c">]><rss></rss>', "rss")).toThrow(/DOCTYPE|ENTITY/);
    const dir = mkdtempSync(join(tmpdir(), "pulse-partial-"));
    try {
      const fixPath = join(dir, "partial.json");
      writeFileSync(
        fixPath,
        JSON.stringify({
          hn: [{ title: "Fresh item", url: "https://example.com/ok", published_at: "2026-12-06T00:00:00Z", engagement: 20 }],
          github: { ok: false, error: "HTTP 503" },
        }),
      );
      const r3 = runCliProc(["test", "--now", "2026-12-07T00:00:00Z", "--fixtures", fixPath, "--min-sources", "1", "--json"]);
      expect(r3.status).toBe(EXIT_CODES.WARNINGS);
      expect(JSON.parse(r3.stdout).coverage.status).toBe("partial");

      const outPath = join(dir, "pulse.json");
      writeFileSync(outPath, "do-not-overwrite\n");
      const clobber = runCliProc(["test", "--now", "2026-12-07T00:00:00Z", "--fixtures", HELLO_FIXTURES, "--json", "--out", outPath]);
      expect(clobber.status).toBe(EXIT_CODES.USAGE);
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_PULSE_DEST_EXISTS");

      // Relocated isolated install
      copyLib(REPO, join(dir, "lib"));
      cpSync(SKILL_DIR, join(dir, "skills/last30days-pulse"), { recursive: true });
      expect(existsSync(join(dir, "lib/install"))).toBe(false);
      const reloc = spawnSync(process.execPath, [join(dir, "skills/last30days-pulse/scripts/pulse.mjs"), "--selftest", "--json"], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(reloc.status).toBe(0);
      expect(JSON.parse(reloc.stdout).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const rawMd = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8").trimEnd();
    const bodyLines = rawMd.replace(/^---\n[\s\S]*?\n---\n?/, "").trim().split("\n").length;
    expect(bodyLines).toBeLessThanOrEqual(60);
    const scan = scanSkillDir(SKILL_DIR);
    expect(scan.exit_code).toBe(0);
    expect(scan.findings).toEqual([]);
  });

  test("invokes CLI through a symlinked path, strips URL userinfo/secret query params, and refuses credentialed RSS URLs", async () => {
    const cleaned = canonicalizeUrl("https://bob:secretpw@www.example.com/post?api_key=sk_live_123&token=tok_456&id=7#frag");
    expect(cleaned).toBe("https://example.com/post?id=7");

    let err = null;
    try {
      await runPulse({
        topic: "test",
        now: "2026-12-07T00:00:00Z",
        sources: ["rss"],
        rssUrls: ["https://bob:secretpw@example.com/feed.xml?api_key=sk_secret_999"],
        minSources: 1,
        lookup: publicLookup,
        sleep: noopSleep,
      });
    } catch (e) {
      err = e;
    }
    expect(err?.code).toBe("GSKILLS_PULSE_NO_COVERAGE");
    const serialized = JSON.stringify(err?.context || {});
    expect(serialized).not.toContain("secretpw");
    expect(serialized).not.toContain("sk_secret_999");

    const dir = mkdtempSync(join(tmpdir(), "pulse-sym-"));
    try {
      const sym = join(dir, "pulse-cli-link.mjs");
      symlinkSync(SCRIPT, sym);
      const run = spawnSync(process.execPath, [sym, "--selftest", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout).ok).toBe(true);

      const outLink = join(dir, "out-link.json");
      symlinkSync(join(dir, "missing-dest.json"), outLink);
      const clobber = spawnSync(process.execPath, [sym, "test", "--now", "2026-12-07T00:00:00Z", "--fixtures", HELLO_FIXTURES, "--out", outLink, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(clobber.status).toBe(EXIT_CODES.USAGE);
      expect(JSON.parse(clobber.stderr).error.code).toBe("GSKILLS_PULSE_DEST_EXISTS");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Reddit OAuth exchanges form-encoded token via DNS-pinned transport without postImpl and refuses private IPs", async () => {
    // 1. Direct SSRF guard check on pinnedFormPost without postImpl
    const blocked = await pinnedFormPost(
      "https://www.reddit.com/api/v1/access_token",
      { grant_type: "client_credentials" },
      {},
      { timeoutMs: 2000, maxBytes: 4096, lookup: async () => [{ address: "127.0.0.1", family: 4 }] },
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toBe("internal-address");

    // 2. End-to-end Reddit OAuth path with postImpl omitted (normal CLI path), using in-process requestImpl
    const oauthRequests = [];
    const seenGets = [];
    const fakeToken = ["oauth", "bearer", "synth", "9911"].join("_");
    const requestImpl = (parsedUrl, opts, onRes) => {
      const req = new EventEmitter();
      let written = "";
      req.write = (buf) => { written += Buffer.isBuffer(buf) ? buf.toString("utf8") : String(buf); };
      req.end = () => {
        oauthRequests.push({ href: parsedUrl.href, method: opts.method, headers: opts.headers, body: written, hasPinnedLookup: typeof opts.lookup === "function", agent: opts.agent });
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = {};
        res.destroy = () => {};
        onRes(res);
        queueMicrotask(() => {
          res.emit("data", Buffer.from(JSON.stringify({ access_token: fakeToken, token_type: "bearer" }), "utf8"));
          res.emit("end");
        });
      };
      return req;
    };

    const report = await runPulse({
      topic: "WebAssembly",
      now: "2026-12-07T00:00:00Z",
      days: 30,
      sources: ["reddit"],
      minSources: 1,
      env: {
        REDDIT_CLIENT_ID: ["cid", "synth", "11"].join("_"),
        REDDIT_CLIENT_SECRET: ["csec", "synth", "22"].join("_"),
      },
      lookup: publicLookup,
      requestImpl,
      sleep: noopSleep,
      fetchImpl: async (url, init) => {
        seenGets.push({ url: String(url), auth: init?.headers?.authorization || init?.headers?.Authorization });
        return new Response(
          JSON.stringify({
            data: {
              children: [
                { data: { title: "OAuth Reddit item", url: "https://example.com/reddit-oauth", created_utc: 1796515200, author: "dev", score: 42, num_comments: 5, subreddit: "programming" } },
              ],
            },
          }),
          { status: 200 },
        );
      },
    });

    expect(oauthRequests.length).toBe(1);
    expect(oauthRequests[0].href).toBe("https://www.reddit.com/api/v1/access_token");
    expect(oauthRequests[0].method).toBe("POST");
    expect(oauthRequests[0].headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(oauthRequests[0].headers.authorization).toMatch(/^Basic /);
    expect(oauthRequests[0].body).toBe("grant_type=client_credentials");
    expect(oauthRequests[0].hasPinnedLookup).toBe(true);
    expect(oauthRequests[0].agent).toBe(false);

    expect(seenGets.length).toBe(1);
    expect(seenGets[0].url.startsWith("https://oauth.reddit.com/search?")).toBe(true);
    expect(seenGets[0].auth).toBe("Bearer " + fakeToken);
    expect(report.coverage.ok).toBe(1);
    expect(report.items.length).toBe(1);
  });

  test("sanitizeUrlForReport redacts fragment, hash-route, percent-encoded, and mixed-encoded secrets", () => {
    const cleaned = sanitizeUrlForReport(
      "https://user:pass@example.com/cb?%74oken=pct_1&next=%2Fapp%3Fapi_key=mixed_2&token=a%3Fb_tail&ok=1#access_token=frag_3&/oauth?code=oauth_4&tab=2",
    );
    for (const secret of ["user", "pass", "pct_1", "mixed_2", "b_tail", "frag_3", "oauth_4"]) {
      expect(cleaned).not.toContain(secret);
    }
    expect(cleaned).toContain("ok=1");
    expect(cleaned).toContain("tab=2");

    // canonicalizeUrl keeps distinct ?code= dedup keys while processPulseItems redacts emitted ?code= values
    expect(canonicalizeUrl("https://example.org/deal?code=SPRING")).not.toBe(
      canonicalizeUrl("https://example.org/deal?code=FALL"),
    );
    expect(canonicalizeUrl("https://example.org/deal?code=SPRING&token=secret")).toBe(
      "https://example.org/deal?code=SPRING",
    );
    const nowMs = Date.parse("2026-12-10T00:00:00Z");
    const processed = processPulseItems([
      { source: "hn", title: "Spring offer", url: "https://example.org/deal?code=SPRING_SECRET", published_at: "2026-12-09T00:00:00Z", engagement: 10 },
      { source: "hn", title: "Fall offer", url: "https://example.org/deal?code=FALL_SECRET", published_at: "2026-12-09T01:00:00Z", engagement: 12 },
    ], { nowMs, days: 30 });
    expect(processed.stats.deduped_items).toBe(2);
    expect(processed.stats.exact_duplicates_merged).toBe(0);
    const serialized = JSON.stringify(processed);
    expect(serialized).not.toContain("SPRING_SECRET");
    expect(serialized).not.toContain("FALL_SECRET");
    expect(processed.items[0].url).toContain("code=[REDACTED]");
  });

  test("GitHub search restricts to is:public and drops private repos, pinnedPost settles on overflow, and partial RSS reports partial coverage", async () => {
    // 1. Authenticated GitHub search adds is:public and drops any private/internal repos returned
    let capturedGhUrl = "";
    const ghReport = await runPulse({
      topic: "widget",
      sources: ["github"],
      minSources: 1,
      now: "2026-12-10T00:00:00Z",
      lookup: publicLookup,
      sleep: noopSleep,
      env: { GITHUB_TOKEN: ["tok", "synth", "gh", "123456"].join("_") },
      fetchImpl: async (url) => {
        capturedGhUrl = String(url);
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          text: async () =>
            JSON.stringify({
              items: [
                {
                  full_name: "acme/public-widget",
                  description: "Public widget repo",
                  html_url: "https://github.com/acme/public-widget",
                  pushed_at: "2026-12-09T00:00:00Z",
                  owner: { login: "acme" },
                  stargazers_count: 42,
                  forks_count: 5,
                  private: false,
                  visibility: "public",
                },
                {
                  full_name: "acme/secret-internal-roadmap",
                  description: "Confidential private repo",
                  html_url: "https://github.com/acme/secret-internal-roadmap",
                  pushed_at: "2026-12-09T01:00:00Z",
                  owner: { login: "acme" },
                  stargazers_count: 1,
                  forks_count: 0,
                  private: true,
                  visibility: "private",
                },
              ],
            }),
        };
      },
    });
    expect(decodeURIComponent(capturedGhUrl)).toContain("is:public");
    expect(ghReport.items.length).toBe(1);
    expect(ghReport.items[0].title).toContain("acme/public-widget");
    expect(JSON.stringify(ghReport)).not.toContain("secret-internal-roadmap");

    // 2. pinnedPost resolves promptly when response exceeds maxBytes instead of hanging after res.destroy()
    const overflowRes = await Promise.race([
      pinnedFormPost(
        "https://api.example.com/token",
        { grant_type: "client_credentials" },
        {},
        {
          timeoutMs: 5000,
          maxBytes: 16,
          lookup: publicLookup,
          requestImpl: (_url, _opts, cb) => {
            const req = new EventEmitter();
            req.write = () => {};
            req.destroy = () => {};
            req.end = () => {
              const res = new EventEmitter();
              res.statusCode = 200;
              res.headers = {};
              res.destroy = () => {
                // Emulate Node IncomingMessage.destroy() emitting close without end/error
                queueMicrotask(() => res.emit("close"));
              };
              cb(res);
              queueMicrotask(() => res.emit("data", Buffer.alloc(1024, "x")));
            };
            return req;
          },
        },
      ),
      new Promise((_, reject) => setTimeout(() => reject(new Error("pinnedFormPost hung on overflow")), 1000)),
    ]);
    expect(overflowRes.ok).toBe(false);
    expect(overflowRes.error).toContain("maxBytes");

    // 3. Partial RSS failure preserves successful items and marks rss + coverage as partial (not full)
    const rssXml =
      '<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title>' +
      '<item><title>Good Post</title><link>https://blog.example.com/post-1</link><pubDate>Tue, 09 Dec 2026 00:00:00 GMT</pubDate></item>' +
      "</channel></rss>";
    const partialRss = await runPulse({
      topic: "post",
      sources: ["rss"],
      rssUrls: ["https://ok.example.com/feed.xml", "https://down.example.com/feed.xml"],
      minSources: 1,
      now: "2026-12-10T00:00:00Z",
      lookup: publicLookup,
      sleep: noopSleep,
      fetchImpl: async (url) => {
        if (String(url).includes("ok.example.com")) {
          return { ok: true, status: 200, headers: new Map(), text: async () => rssXml };
        }
        return { ok: false, status: 503, headers: new Map(), text: async () => "unavailable" };
      },
    });
    expect(partialRss.items.length).toBe(1);
    expect(partialRss.items[0].title).toBe("Good Post");
    expect(partialRss.coverage.by_source.rss.status).toBe("partial");
    expect(partialRss.coverage.by_source.rss.ok_feeds).toBe(1);
    expect(partialRss.coverage.by_source.rss.failed_feeds).toBe(1);
    expect(partialRss.coverage.by_source.rss.warnings.length).toBe(1);
    expect(partialRss.coverage.status).toBe("partial");
    expect(partialRss.coverage.partial).toBe(1);
  });
});
