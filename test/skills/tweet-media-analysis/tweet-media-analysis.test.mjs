import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchPostMedia, mediaHints, mediaList, parseCliArgs, postId } from "../../../skills/tweet-media-analysis/scripts/post-media.mjs";

const post = {
  data: { id: "123", text: "this take, again", author_id: "9", created_at: "2026-11-01T10:00:00Z", attachments: { media_keys: ["3_1", "7_2"] }, referenced_tweets: [{ type: "quoted", id: "55" }] },
  includes: { users: [{ id: "9", username: "someone" }], media: [{ media_key: "3_1", type: "photo", url: "https://pbs.twimg.com/media/abc.jpg", alt_text: "headline" }, { media_key: "7_2", type: "video", preview_image_url: "https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/x.jpg" }] },
};

describe("tweet-media-analysis", () => {
  test("reads post ids from links and spots media hints", () => {
    expect(postId("https://x.com/someone/status/123?s=20")).toBe("123");
    expect(postId("https://twitter.com/a_b/status/456")).toBe("456");
    expect(postId("789")).toBe("789");
    expect(() => postId("https://example.com/status/1")).toThrow(/post link/);
    expect(mediaHints("look pic.x.com/AbC")).toBe(true);
    expect(mediaHints("plain text")).toBe(false);
  });

  test("lists photos and video stills in order", () => {
    expect(mediaList(post)).toEqual([
      { n: 1, key: "3_1", type: "photo", alt_text: "headline", image_url: "https://pbs.twimg.com/media/abc.jpg", still_only: false },
      { n: 2, key: "7_2", type: "video", alt_text: null, image_url: "https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/x.jpg", still_only: true },
    ]);
  });

  test("downloads only from X's image host, at full size", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tma-"));
    const urls = [];
    const fetchImpl = async (url) => {
      urls.push(url);
      if (url.startsWith("https://api.x.com/")) return { ok: true, status: 200, json: async () => post };
      return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode("img").buffer };
    };
    const r = await fetchPostMedia("https://x.com/someone/status/123", dir, { env: { X_BEARER_TOKEN: "t" }, fetchImpl });
    expect(r).toMatchObject({ ok: true, author: "@someone", media_count: 2, quoted: ["55"] });
    expect(urls[1]).toBe("https://pbs.twimg.com/media/abc.jpg?name=large");
    expect(readFileSync(join(dir, "123-1.jpg"), "utf8")).toBe("img");
    expect(existsSync(join(dir, "123-2.jpg"))).toBe(true);
    const odd = await fetchPostMedia("123", dir, { env: { X_BEARER_TOKEN: "t" }, fetchImpl: async (url) => url.startsWith("https://api.x.com/") ? { ok: true, status: 200, json: async () => ({ ...post, includes: { ...post.includes, media: [{ media_key: "3_1", type: "photo", url: "https://evil.example/a.jpg" }] } }) } : { ok: true } });
    expect(odd.media[0].error).toContain("unexpected host evil.example");
    const seen = [];
    const moved = await fetchPostMedia("123", mkdtempSync(join(tmpdir(), "tma-")), { env: { X_BEARER_TOKEN: "t" }, fetchImpl: async (url, init = {}) => { if (url.startsWith("https://api.x.com/")) return { ok: true, status: 200, json: async () => post }; seen.push(init.redirect); return { ok: false, status: 302 }; } });
    expect(seen.every((r) => r === "manual")).toBe(true);
    expect(moved.media[0].error).toContain("redirected elsewhere");
  });

  test("reports an API failure instead of guessing", async () => {
    const r = await fetchPostMedia("123", "/tmp/x", { env: { X_BEARER_TOKEN: "t" }, fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({ title: "Not Found" }) }) });
    expect(r).toMatchObject({ ok: false, id: "123" });
    expect(r.error).toContain("Not Found");
  });

  test("accepts canonical i/web URLs, catches missing token and per-item errors, exposes replied_to, and avoids clobbering", async () => {
    expect(postId("https://x.com/i/web/status/123456?s=20")).toBe("123456");
    expect(postId("https://m.twitter.com/i/status/654321")).toBe("654321");
    const noTok = await fetchPostMedia("123", null, { env: {}, fetchImpl: async () => ({}) });
    expect(noTok.ok).toBe(false);
    expect(noTok.error).toContain("X_BEARER_TOKEN");
    const dir = mkdtempSync(join(tmpdir(), "tma-safe-"));
    const replyPost = {
      ...post,
      data: { ...post.data, referenced_tweets: [{ type: "quoted", id: "55" }, { type: "replied_to", id: "77" }] },
    };
    let n = 0;
    const partial = await fetchPostMedia("123", dir, {
      env: { X_BEARER_TOKEN: "t" },
      fetchImpl: async (url) => {
        if (url.startsWith("https://api.x.com/")) return { ok: true, status: 200, json: async () => replyPost };
        n++;
        if (n === 1) return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode("img1").buffer };
        throw new Error("socket hang up");
      },
    });
    expect(partial.ok).toBe(true);
    expect(partial.replied_to).toEqual(["77"]);
    expect(partial.media[0].file).toBe(join(dir, "123-1.jpg"));
    expect(partial.media[1].error).toContain("socket hang up");
    const noClobber = await fetchPostMedia("123", dir, {
      env: { X_BEARER_TOKEN: "t" },
      fetchImpl: async (url) => url.startsWith("https://api.x.com/") ? { ok: true, status: 200, json: async () => replyPost } : { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode("new").buffer },
    });
    expect(noClobber.media[0].error).toContain("already exists");
    expect(readFileSync(join(dir, "123-1.jpg"), "utf8")).toBe("img1");
    expect(() => parseCliArgs(["--bad", "123"])).toThrow("unknown option");
    expect(parseCliArgs(["123"])).toEqual({ input: "123", outDir: null, overwrite: false });
  });

  test("handles scheme-less URLs, structured invalid_input, data:null, non-image content-type, and zero-media no temp dir", async () => {
    expect(postId("x.com/someone/status/12345")).toBe("12345");
    expect(postId("twitter.com/i/web/status/67890")).toBe("67890");
    const bad = await fetchPostMedia("https://pic.x.com/AbCd123", null, { env: { X_BEARER_TOKEN: "t" }, fetchImpl: async () => ({}) });
    expect(bad).toMatchObject({ ok: false, invalid_input: true });
    const deleted = await fetchPostMedia("123", null, {
      env: { X_BEARER_TOKEN: "t" },
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ data: null, errors: [{ detail: "Could not find post" }] }) }),
    });
    expect(deleted.ok).toBe(false);
    expect(deleted.error).toContain("Could not find post");
    const zeroMedia = await fetchPostMedia("123", null, {
      env: { X_BEARER_TOKEN: "t" },
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ data: { id: "123", text: "text only", author_id: "9" }, includes: { users: [{ id: "9", username: "someone" }] } }) }),
    });
    expect(zeroMedia).toMatchObject({ ok: true, media_count: 0, out_dir: null });
    const dir = mkdtempSync(join(tmpdir(), "tma-ct-"));
    const nonImg = await fetchPostMedia("123", dir, {
      env: { X_BEARER_TOKEN: "t" },
      fetchImpl: async (url) => url.startsWith("https://api.x.com/")
        ? { ok: true, status: 200, json: async () => post }
        : { ok: true, status: 200, headers: new Headers({ "content-type": "text/html" }), arrayBuffer: async () => new TextEncoder().encode("<html>").buffer },
    });
    expect(nonImg.media[0].error).toContain("unexpected content-type text/html");
  });
});
