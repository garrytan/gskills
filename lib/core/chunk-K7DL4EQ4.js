import {
  readBounded
} from "./chunk-DJ35NZBS.js";

// dist/resolver/embed-http.js
import { readFileSync } from "node:fs";
var EMBED_PROVIDERS = ["voyage", "openai", "google"];
var testTransport = null;
var CONFIG_CAP_BYTES = 1024 * 1024;
var KEY = {
  voyage: ["voyage_api_key", "VOYAGE_API_KEY"],
  openai: ["openai_api_key", "OPENAI_API_KEY"],
  google: ["google_api_key", "GOOGLE_GENERATIVE_AI_API_KEY"]
};
var BASE_URL_ENV = { openai: "OPENAI_BASE_URL", google: "GOOGLE_GENERATIVE_AI_BASE_URL" };
var DEFAULT_BASE = { voyage: "https://api.voyageai.com", openai: "https://api.openai.com", google: "https://generativelanguage.googleapis.com" };
function readConfig(configFile) {
  try {
    const text = readFileSync(configFile, "utf8");
    if (text.length > CONFIG_CAP_BYTES)
      return null;
    const j = JSON.parse(text);
    return j && typeof j === "object" && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}
function readEmbedder(configFile, env) {
  const cfg = readConfig(configFile);
  const model = typeof cfg?.embedding_model === "string" ? cfg.embedding_model.trim() : "";
  if (!cfg || !model)
    return { skip: "no_embedder" };
  if (cfg.embedding_disabled === true)
    return { skip: "embedding_disabled" };
  const at = model.indexOf(":");
  const provider = model.slice(0, at).toLowerCase();
  const id = model.slice(at + 1);
  if (at < 1 || !id || !EMBED_PROVIDERS.includes(provider))
    return { skip: "unsupported_provider" };
  const p = provider;
  const dims = Number.isInteger(cfg.embedding_dimensions) && cfg.embedding_dimensions > 0 ? cfg.embedding_dimensions : null;
  const urls = cfg.provider_base_urls && typeof cfg.provider_base_urls === "object" ? cfg.provider_base_urls : {};
  const envName = BASE_URL_ENV[p];
  const fromEnv = envName ? env[envName] : void 0;
  const baseUrl = fromEnv || (typeof urls[p] === "string" && urls[p] ? urls[p] : null);
  return { provider: p, id, model: `${p}:${id}`, dims, baseUrl };
}
function embedKey(provider, configFile, env) {
  if (testTransport)
    return "test";
  const [configKey, name] = KEY[provider];
  const fromEnv = env[name] || (provider === "google" ? env.GEMINI_API_KEY : void 0);
  if (fromEnv)
    return fromEnv;
  const v = readConfig(configFile)?.[configKey];
  return typeof v === "string" && v ? v : null;
}
var EmbedHttpError = class extends Error {
  status;
  constructor(status) {
    super(`embedding provider answered HTTP ${status}`);
    this.status = status;
  }
};
var VOYAGE_DIMS = /* @__PURE__ */ new Set([256, 512, 1024, 2048]);
var VOYAGE_FLEX = /^voyage-(4|4-large|4-lite|code-4|3-large|3\.5|3\.5-lite|code-3)$/;
var OPENAI_FLEX = /^text-embedding-3-(small|large)$/;
async function post(url, headers, body, signal) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal, redirect: "error" });
  if (!res.ok)
    throw new EmbedHttpError(res.status);
  return await res.json();
}
var root = (baseUrl, provider) => (baseUrl || DEFAULT_BASE[provider]).replace(/\/+$/, "").replace(/\/v1(beta)?$/, "");
async function embedTexts(req, key) {
  const vectors = testTransport ? await testTransport(req) : await embedOverHttp(req, key);
  if (!Array.isArray(vectors) || vectors.length !== req.texts.length || vectors.some((v) => !Array.isArray(v) || v.length === 0 || v.length !== vectors[0].length || v.some((x) => typeof x !== "number" || !Number.isFinite(x))))
    throw new Error("bad_reply");
  return vectors;
}
async function embedOverHttp(req, key) {
  const base = root(req.baseUrl, req.provider);
  if (req.provider === "voyage") {
    const j2 = await post(`${base}/v1/embeddings`, { authorization: `Bearer ${key}` }, {
      model: req.id,
      input: req.texts,
      input_type: req.inputType,
      ...req.dims && VOYAGE_FLEX.test(req.id) && VOYAGE_DIMS.has(req.dims) ? { output_dimension: req.dims } : {}
    }, req.signal);
    return (j2.data ?? []).slice().sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0)).map((d) => d?.embedding);
  }
  if (req.provider === "openai") {
    const j2 = await post(`${base}/v1/embeddings`, { authorization: `Bearer ${key}` }, {
      model: req.id,
      input: req.texts,
      ...req.dims && OPENAI_FLEX.test(req.id) ? { dimensions: req.dims } : {}
    }, req.signal);
    return (j2.data ?? []).slice().sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0)).map((d) => d?.embedding);
  }
  const model = encodeURIComponent(req.id);
  const j = await post(`${base}/v1beta/models/${model}:batchEmbedContents`, { "x-goog-api-key": key }, {
    requests: req.texts.map((text) => ({
      model: `models/${req.id}`,
      content: { parts: [{ text }] },
      taskType: req.inputType === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT",
      ...req.dims ? { outputDimensionality: req.dims } : {}
    }))
  }, req.signal);
  return (j.embeddings ?? []).map((e) => e?.values);
}

// dist/resolver/vectors.js
var RRF_K = 60;
var VECTOR_HARNESSES = ["claude-code", "codex"];
var VECTOR_TEXT_ID = "v1";
var VECTOR_TEXT_CHARS = 6e3;
var VECTOR_FILE_CAP_BYTES = 64 * 1024 * 1024;
var BUILD_BATCH = 64;
var BUILD_BATCH_CHARS = 6e4;
var BUILD_CONCURRENCY = 4;
var BUILD_EMBED_TIMEOUT_MS = 6e4;
var VECTOR_WAIT_MS = 1e3;
var VECTOR_DEADLINE_RESERVE_MS = 100;
var VECTOR_RETRY_MS = 10 * 6e4;
var VECTOR_RETRY_CODES = ["provider_error", "timeout", "bad_reply"];
var VECTOR_RETRY_MAX = 3;
var VECTOR_FLOOR = {
  "voyage:voyage-4": 0.26,
  "voyage:voyage-4-large": 0.22,
  "voyage:voyage-4-lite": 0.26,
  "voyage:voyage-3.5": 0.34,
  "openai:text-embedding-3-large": 0.26,
  "openai:text-embedding-3-small": 0.28,
  "google:gemini-embedding-001": 0.6,
  "google:gemini-embedding-2": 0.62
};
var floorOverride = null;
var vectorFloor = (model) => floorOverride ?? VECTOR_FLOOR[model] ?? null;
var MAGIC = "GSV1";
function skillVectorText(s) {
  return [s.name, s.description, s.whenToUse ?? "", s.triggers.join("; "), s.body].map((x) => x.split(/\s+/).filter(Boolean).join(" ")).filter(Boolean).join("\n").slice(0, VECTOR_TEXT_CHARS);
}
function unit(v) {
  let n = 0;
  for (const x of v)
    n += x * x;
  if (!(n > 0) || !Number.isFinite(n))
    throw new Error("bad_reply");
  const s = 1 / Math.sqrt(n);
  return Float32Array.from(v, (x) => x * s);
}
function vectorsHeader(catalogHash, model, dims, ids) {
  const header = Buffer.from(JSON.stringify({ v: 1, catalog_hash: catalogHash, model, dims, text: VECTOR_TEXT_ID, ids }), "utf8");
  const start = Math.ceil((8 + header.length) / 4) * 4;
  return { header, start, size: start + ids.length * dims * 4 };
}
function encodeVectors(catalogHash, model, dims, ids, vectors) {
  const { header, start, size } = vectorsHeader(catalogHash, model, dims, ids);
  const out = new Uint8Array(size);
  out.set(Buffer.from(MAGIC, "ascii"), 0);
  new DataView(out.buffer).setUint32(4, header.length, true);
  out.set(header, 8);
  const f = new Float32Array(out.buffer, start, ids.length * dims);
  vectors.forEach((v, i) => f.set(v, i * dims));
  return out;
}
function readCatalogVectors(path, catalogHash, model) {
  try {
    const b = readBounded(path, VECTOR_FILE_CAP_BYTES);
    if (b === "too_large" || b.length < 8 || b.subarray(0, 4).toString("ascii") !== MAGIC)
      return null;
    const len = b.readUInt32LE(4);
    const h = JSON.parse(b.subarray(8, 8 + len).toString("utf8"));
    if (h.v !== 1 || h.catalog_hash !== catalogHash || h.model !== model || h.text !== VECTOR_TEXT_ID || !Number.isInteger(h.dims) || !Array.isArray(h.ids))
      return null;
    const dims = h.dims;
    const ids = h.ids;
    const start = Math.ceil((8 + len) / 4) * 4;
    if (b.length !== start + ids.length * dims * 4)
      return null;
    const all = new Float32Array(b.buffer.slice(b.byteOffset + start, b.byteOffset + b.length));
    const rows = /* @__PURE__ */ new Map();
    ids.forEach((id, i) => rows.set(id, all.subarray(i * dims, (i + 1) * dims)));
    return { model, dims, rows };
  } catch {
    return null;
  }
}
function vectorsIneligible(harness, scope) {
  if (scope === "project")
    return "project_scope";
  return harness === void 0 || VECTOR_HARNESSES.includes(harness) ? null : "not_this_harness";
}
async function embedCatalog(records, catalogHash, ineligible, configFile, env) {
  if (ineligible)
    return { skipped: ineligible };
  const t = turnEmbedder(configFile, env);
  if ("skip" in t)
    return { skipped: t.skip };
  const { embedder: e, key } = t;
  if (vectorFloor(e.model) === null)
    return { skipped: "unmeasured_model" };
  if (records.length === 0)
    return { skipped: "not_needed" };
  const ids = records.map((r) => r.id);
  const tooBig = (dims) => vectorsHeader(catalogHash, e.model, dims, ids).size > VECTOR_FILE_CAP_BYTES;
  if (e.dims !== null && tooBig(e.dims))
    return { skipped: "too_many_skills" };
  const abort = new AbortController();
  let timedOut = false;
  let oversize = false, sized = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, BUILD_EMBED_TIMEOUT_MS);
  try {
    const texts = records.map(skillVectorText);
    const batches = [];
    for (let i = 0; i < texts.length; ) {
      let end = i + 1, chars = texts[i].length;
      while (end < texts.length && end - i < BUILD_BATCH && chars + texts[end].length <= BUILD_BATCH_CHARS)
        chars += texts[end++].length;
      batches.push([i, end]);
      i = end;
    }
    const out = new Array(texts.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(BUILD_CONCURRENCY, batches.length) }, async () => {
      while (next < batches.length && !abort.signal.aborted) {
        const [at, end] = batches[next++];
        try {
          const got = await embedTexts({ provider: e.provider, id: e.id, dims: e.dims, texts: texts.slice(at, end), inputType: "document", signal: abort.signal, baseUrl: e.baseUrl }, key);
          got.forEach((v, j) => {
            out[at + j] = unit(v);
          });
          if (!sized && got[0]) {
            sized = true;
            if (tooBig(got[0].length)) {
              oversize = true;
              abort.abort();
              return;
            }
          }
        } catch (err) {
          abort.abort();
          throw err;
        }
      }
    }));
    if (oversize)
      return { skipped: "too_many_skills" };
    if (abort.signal.aborted)
      return { skipped: timedOut ? "timeout" : "provider_error" };
    const dims = out[0].length;
    if (out.some((v) => v.length !== dims))
      return { skipped: "bad_reply" };
    if (tooBig(dims))
      return { skipped: "too_many_skills" };
    return { bytes: encodeVectors(catalogHash, e.model, dims, ids, out), receipt: { model: e.model, dims, count: records.length } };
  } catch (err) {
    return { skipped: oversize ? "too_many_skills" : timedOut ? "timeout" : err?.message === "bad_reply" ? "bad_reply" : "provider_error" };
  } finally {
    clearTimeout(timer);
  }
}
async function embedQuery(e, key, text, timeoutMs, cancel) {
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  if (timeoutMs < 1)
    return { ok: false, code: "timeout", ms: 0 };
  const abort = new AbortController();
  cancel?.addEventListener("abort", () => abort.abort(), { once: true });
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => {
      abort.abort();
      resolve({ ok: false, code: "timeout", ms: ms() });
    }, timeoutMs);
  });
  const call = embedTexts({ provider: e.provider, id: e.id, dims: e.dims, texts: [text], inputType: "query", signal: abort.signal, baseUrl: e.baseUrl }, key).then((v) => ({ ok: true, vector: unit(v[0]), ms: ms() })).catch((err) => ({ ok: false, code: abort.signal.aborted ? "timeout" : err?.message === "bad_reply" ? "bad_reply" : "provider_error", ms: ms() }));
  try {
    return await Promise.race([call, late]);
  } finally {
    clearTimeout(timer);
  }
}
function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++)
    s += a[i] * b[i];
  return s;
}
function turnEmbedder(configFile, env) {
  const e = readEmbedder(configFile, env);
  if ("skip" in e)
    return e;
  const key = embedKey(e.provider, configFile, env);
  return key === null ? { skip: "missing_key" } : { embedder: e, key };
}
function vectorsOutdated(receipt, now, want) {
  const v = receipt.vectors;
  if (!v || vectorsIneligible(receipt.catalog.harness ?? void 0, receipt.catalog.scope) !== null)
    return false;
  if ("skipped" in v && (v.skipped === "too_many_skills" || v.skipped === "not_needed"))
    return false;
  if ("skipped" in v && VECTOR_RETRY_CODES.includes(v.skipped) && ((v.attempts ?? 1) >= VECTOR_RETRY_MAX || now - Date.parse(receipt.build.built_at) < VECTOR_RETRY_MS))
    return false;
  const w = want();
  if (!w)
    return false;
  return "skipped" in v || v.model !== w;
}

export {
  RRF_K,
  VECTOR_WAIT_MS,
  VECTOR_DEADLINE_RESERVE_MS,
  VECTOR_RETRY_CODES,
  vectorFloor,
  readCatalogVectors,
  vectorsIneligible,
  embedCatalog,
  embedQuery,
  cosine,
  turnEmbedder,
  vectorsOutdated
};
