import { test, expect } from "bun:test";
import { getPost, searchRecent, getUser, getUserPosts } from "../../lib/x-read.mjs";
import { MissingEnvError } from "../../lib/env.mjs";

const env = { X_BEARER_TOKEN: "test-bearer" };

function stub(status, body, headers = {}) {
  const calls = [];
  return { calls, fetchImpl: async (url, init) => { calls.push({ url: new URL(url), init }); return new Response(JSON.stringify(body), { status, headers }); } };
}

test("getPost reads one post with its author", async () => {
  const f = stub(200, { data: { id: "20", text: "hi" }, includes: { users: [{ id: "1" }] } });
  const r = await getPost("20", { env, fetchImpl: f.fetchImpl });
  expect(r).toMatchObject({ ok: true, data: { id: "20" } });
  expect(f.calls[0].url.pathname).toBe("/2/tweets/20");
  expect(f.calls[0].init.headers.authorization).toBe("Bearer test-bearer");
});

test("searchRecent clamps the page size", async () => {
  const f = stub(200, { data: [], meta: { result_count: 0 } });
  await searchRecent("gbrain lang:en", { maxResults: 500, env, fetchImpl: f.fetchImpl });
  expect(f.calls[0].url.searchParams.get("max_results")).toBe("100");
  expect(f.calls[0].url.searchParams.get("query")).toBe("gbrain lang:en");
});

test("getUser and getUserPosts check their inputs", async () => {
  const f = stub(200, { data: { id: "1" } });
  await getUser("@example_user", { env, fetchImpl: f.fetchImpl });
  expect(f.calls[0].url.pathname).toBe("/2/users/by/username/example_user");
  expect(() => getUser("not valid!", { env })).toThrow();
  expect(() => getUserPosts("12a", { env })).toThrow();
});

test("rate limits and errors are results", async () => {
  expect(await getPost("1", { env, fetchImpl: stub(429, {}, { "x-rate-limit-reset": "1700000000" }).fetchImpl })).toEqual({ ok: false, status: 429, error: "rate limited by the X API", resetAt: 1700000000 });
  expect(await getPost("1", { env, fetchImpl: stub(200, { errors: [{ detail: "Could not find tweet" }] }).fetchImpl })).toMatchObject({ ok: false, error: "Could not find tweet" });
});

test("network error messages, which can hold the token, are not passed through", async () => {
  const fetchImpl = async () => { throw new TypeError("invalid header Bearer test-bearer"); };
  const r = await getPost("1", { env, fetchImpl });
  expect(JSON.stringify(r)).not.toContain("test-bearer");
});

test("a missing token is named", async () => {
  await expect(getPost("1", { env: {} })).rejects.toBeInstanceOf(MissingEnvError);
});
