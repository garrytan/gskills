import { requireEnv } from "./env.mjs";

const BASE = "https://api.x.com/2";
const POST_FIELDS = "created_at,author_id,conversation_id,public_metrics,entities,attachments,referenced_tweets,lang";
const USER_FIELDS = "created_at,description,public_metrics,verified,url";

async function get(path, params, { env = process.env, fetchImpl = fetch, timeoutMs = 30000 } = {}) {
  const token = requireEnv("X_BEARER_TOKEN", { env });
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  let res;
  try {
    res = await fetchImpl(url.href, { headers: { authorization: "Bearer " + token }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    return { ok: false, error: err?.name === "TimeoutError" ? "no response within " + timeoutMs + " ms" : "request failed" + (err?.cause?.code ? " (" + err.cause.code + ")" : "") };
  }
  const body = await res.json().catch(() => null);
  if (res.status === 429) return { ok: false, status: 429, error: "rate limited by the X API", resetAt: Number(res.headers.get("x-rate-limit-reset")) || null };
  if (!res.ok) return { ok: false, status: res.status, error: body?.detail || body?.title || "HTTP " + res.status };
  if (!body?.data && body?.errors?.length) return { ok: false, status: res.status, error: body.errors[0].detail || body.errors[0].title || "not found" };
  return { ok: true, data: body?.data ?? null, includes: body?.includes ?? {}, meta: body?.meta ?? {} };
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, Math.trunc(n)));
const checkId = (id) => { if (!/^\d{1,20}$/.test(String(id))) throw new Error("X ids are digits only"); return String(id); };

export function getPost(id, options) {
  return get("/tweets/" + checkId(id), { "tweet.fields": POST_FIELDS, expansions: "author_id,attachments.media_keys", "user.fields": USER_FIELDS, "media.fields": "type,url,preview_image_url,alt_text" }, options);
}

export function searchRecent(query, { maxResults = 10, nextToken, ...options } = {}) {
  if (!query || !String(query).trim()) throw new Error("a search query is required");
  return get("/tweets/search/recent", { query, max_results: clamp(maxResults, 10, 100), next_token: nextToken, "tweet.fields": POST_FIELDS, expansions: "author_id", "user.fields": USER_FIELDS }, options);
}

export function getUser(username, options) {
  const handle = String(username).replace(/^@/, "");
  if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) throw new Error("not a valid X username: " + JSON.stringify(username));
  return get("/users/by/username/" + handle, { "user.fields": USER_FIELDS }, options);
}

export function getUserPosts(userId, { maxResults = 10, nextToken, ...options } = {}) {
  return get("/users/" + checkId(userId) + "/tweets", { max_results: clamp(maxResults, 5, 100), pagination_token: nextToken, "tweet.fields": POST_FIELDS }, options);
}
