// Which models may receive a sealed job body, over which endpoints, and the
// HTTP clients that send to them. The allow-list is checked before any
// decryption and again on every request. Response bodies are never relayed in
// an error, because a provider can echo the prompt back.
import https from 'node:https';
import { pathToFileURL } from 'node:url';
import { fail } from './paths.mjs';

export const PROVIDERS = {
  anthropic: { host: 'api.anthropic.com', endpoints: ['/v1/messages'], key: 'ANTHROPIC_API_KEY' },
  openai: { host: 'api.openai.com', endpoints: ['/v1/responses'], key: 'OPENAI_API_KEY' },
  openrouter: { host: 'openrouter.ai', endpoints: ['/api/v1/chat/completions', '/api/v1/messages'], key: 'OPENROUTER_API_KEY' },
};

// sealed: may receive a sealed body. roles: what it may do with one.
export const MODELS = {
  'anthropic/claude-opus-5-6': { provider: 'anthropic', lab: 'anthropic', api: 'claude-opus-5-6', sealed: true, roles: ['subject', 'check', 'judge'] },
  'anthropic/claude-opus-5-5': { provider: 'anthropic', lab: 'anthropic', api: 'claude-opus-5-5', sealed: true, roles: ['subject', 'check', 'judge'] },
  'anthropic/claude-fable-5-2': { provider: 'anthropic', lab: 'anthropic', api: 'claude-fable-5-2', sealed: true, roles: ['confirmation'] },
  'openai/gpt-6.2-sol': { provider: 'openai', lab: 'openai', api: 'gpt-6.2-sol', sealed: true, roles: ['subject', 'author'] },
  'openai/gpt-6.2-astra': { provider: 'openai', lab: 'openai', api: 'gpt-6.2-astra', sealed: true, roles: ['judge'] },
  'openai/gpt-6.3-astra': { provider: 'openai', lab: 'openai', api: 'gpt-6.3-astra', sealed: true, roles: ['author', 'judge'] },
  'google/gemini-4-neon': { provider: 'openrouter', lab: 'google', api: 'google/gemini-4-neon', sealed: true, roles: ['subject'], vertexOnly: true },
  'particle/particle-1': { provider: 'particle', lab: 'particle', api: 'particle-1', sealed: false, roles: ['subject'] },
};

const NEVER = /^(google|gemini)\//i;

const modelOf = (id) => (typeof id === 'string' && Object.hasOwn(MODELS, id) ? MODELS[id] : null);

export function modelFamily(id) {
  const m = modelOf(id);
  if (m) return m.lab;
  if (typeof id !== 'string') return null;
  const [prefix] = id.toLowerCase().split('/');
  return prefix === 'gemini' ? 'google' : prefix || null;
}

export function checkModel(id, { role, sealed }) {
  if (typeof id !== 'string') fail('MODEL_NEVER');
  const m = modelOf(id);
  if (NEVER.test(id) && !(m && m.provider === 'openrouter' && m.vertexOnly === true)) fail('MODEL_NEVER');
  if (!m) fail('MODEL_NOT_ALLOWED');
  if (sealed && !m.sealed) fail('SEALED_NOT_ALLOWED');
  if (!m.roles.includes(role)) fail('ROLE_NOT_ALLOWED');
  return m;
}

export const sealedAllowed = (id) => modelOf(id)?.sealed === true;

const STORING = ['background', 'previous_response_id', 'conversation', 'prompt', 'metadata'];
export const OPENROUTER_PROXY_FORBIDDEN = ['models', 'route', 'preset', 'plugins', 'web_search_options', 'service_tier', 'mcp_servers', 'background', 'prompt', 'max_price', 'modalities', 'image_config'];
const OPENROUTER_FORBIDDEN = [...OPENROUTER_PROXY_FORBIDDEN, 'fallbacks', 'previous_response_id', 'conversation', 'metadata'];

export function checkProviderPin(prov, model) {
  const m = modelOf(model);
  if (!m || m.provider !== 'openrouter') fail('MODEL_NOT_ALLOWED');
  if (!prov || typeof prov !== 'object' || Array.isArray(prov)) fail('PROVIDER_PIN_REQUIRED');
  if (!Object.hasOwn(prov, 'allow_fallbacks') || prov.allow_fallbacks !== false) fail('PROVIDER_PIN_REQUIRED');
  if (!Object.hasOwn(prov, 'data_collection') || prov.data_collection !== 'deny') fail('PROVIDER_PIN_REQUIRED');
  if (Object.hasOwn(prov, 'zdr') && prov.zdr !== true) fail('PROVIDER_PIN_REQUIRED');
  if (Object.hasOwn(prov, 'ignore') || Object.hasOwn(prov, 'order')) fail('PROVIDER_PIN_REQUIRED');
  if (m.vertexOnly) {
    if (!Object.hasOwn(prov, 'only') || !Array.isArray(prov.only) || prov.only.length !== 1 || prov.only[0] !== 'google-vertex') fail('PROVIDER_PIN_REQUIRED');
  } else if (!Object.hasOwn(prov, 'only') || !Array.isArray(prov.only) || prov.only.length === 0 || !prov.only.every((x) => typeof x === 'string' && x.length > 0)) {
    fail('PROVIDER_PIN_REQUIRED');
  }
}

// Every outgoing request: https, the provider's own host, an endpoint on the
// list, for OpenAI an explicit store:false with no server-side state, and for
// OpenRouter strict zero-training provider pinning with no rerouting fields.
export function checkRequest(url, body, model) {
  const m = modelOf(model);
  const p = m && PROVIDERS[m.provider];
  if (!p) fail('MODEL_NOT_ALLOWED');
  let u;
  try {
    u = new URL(url);
  } catch {
    fail('ENDPOINT_NOT_ALLOWED');
  }
  if (u.protocol !== 'https:' || u.host !== p.host || u.username || u.password || u.search || u.hash || !p.endpoints.includes(u.pathname)) fail('ENDPOINT_NOT_ALLOWED');
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.model !== m.api) fail('REQUEST_NOT_ALLOWED');
  if (m.provider === 'openai') {
    if (body.store !== false) fail('STORE_NOT_FALSE');
    if (STORING.some((k) => Object.hasOwn(body, k))) fail('REQUEST_NOT_ALLOWED');
  }
  if (m.provider === 'anthropic' && Object.hasOwn(body, 'mcp_servers')) fail('REQUEST_NOT_ALLOWED');
  if (m.provider === 'openrouter') {
    if (OPENROUTER_FORBIDDEN.some((k) => Object.hasOwn(body, k))) fail('REQUEST_NOT_ALLOWED');
    if (Object.hasOwn(body, 'store') && body.store !== false) fail('REQUEST_NOT_ALLOWED');
    if (Array.isArray(body.tools) && body.tools.some((t) => typeof t?.type === 'string' && (t.type.startsWith('openrouter:') || t.type.startsWith('mcp_toolset')))) fail('REQUEST_NOT_ALLOWED');
    checkProviderPin(Object.hasOwn(body, 'provider') ? body.provider : null, model);
  }
}

export function egressHosts(models) {
  return [...new Set(models.map((id) => PROVIDERS[modelOf(id)?.provider]?.host).filter(Boolean))].sort();
}

export const providerKeys = (models) => [...new Set(models.map((id) => PROVIDERS[modelOf(id)?.provider]?.key).filter(Boolean))].sort();

// How long one request may take, from sending it to the last byte of the
// reply, and how long its socket may sit silent. Node's own fetch stops
// waiting for a reply's headers after 300 seconds, which a long non-streaming
// writer reply can pass, so requests go out over node:https instead.
export const REQUEST_TIMEOUT_MS = 15 * 60 * 1000;
// The largest reply read. A writer reply is bounded by its output tokens to
// well under 1 MB.
const MAX_REPLY_BYTES = 64 * 1024 * 1024;

// A POST over node:https that answers like fetch with redirect: 'manual'. It
// follows no redirect, reads the body of a 2xx reply only, up to
// MAX_REPLY_BYTES, and closes any other reply unread. It fails on a timeout, a
// broken connection, a request that closes with no reply or a reply too large.
// Headers are set on the request after it is made, never passed in its
// options, which NODE_DEBUG=https prints with the API key. request is
// https.request outside tests.
export function httpsPost(url, { headers, body }, { request = https.request, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let replied = false;
    let req;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const stop = (e) => {
      settle(reject, e);
      req?.destroy(e);
    };
    const timer = setTimeout(() => stop(new Error('timeout')), timeoutMs);
    try {
      req = request(url, { method: 'POST', timeout: timeoutMs }, onReply);
    } catch (e) {
      return stop(e);
    }
    req.on('timeout', () => stop(new Error('timeout')));
    req.on('error', (e) => settle(reject, e));
    req.on('close', () => replied || settle(reject, new Error('closed')));
    try {
      for (const [k, v] of Object.entries({ ...headers, 'content-length': Buffer.byteLength(body) })) req.setHeader(k, v);
    } catch (e) {
      return stop(e);
    }
    req.end(body);
    function onReply(res) {
      replied = true;
      const status = res.statusCode;
      const ok = status >= 200 && status < 300;
      res.on('error', (e) => settle(reject, e));
      res.on('close', () => settle(reject, new Error('closed')));
      if (!ok) {
        settle(resolve, { status, ok, json: () => Promise.reject(new Error('no body')) });
        return res.destroy();
      }
      const chunks = [];
      let bytes = 0;
      res.on('data', (c) => {
        chunks.push(c);
        bytes += c.length;
        if (bytes > MAX_REPLY_BYTES) stop(new Error('too large'));
      });
      res.on('end', () => settle(resolve, { status, ok, json: async () => JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    }
  });
}

// GSKILLS_CUSTODY_TRANSPORT swaps httpsPost for an in-process stand-in in
// tests; every check above still runs. A custodian never sets it.
async function transport(env) {
  if (!env.GSKILLS_CUSTODY_TRANSPORT) return httpsPost;
  return (await import(pathToFileURL(env.GSKILLS_CUSTODY_TRANSPORT).href)).default;
}

// The reasons each provider documents for a reply that stopped early. Only
// these are reported; anything else a provider sends is reported as other.
const STOPS = {
  anthropic: ['max_tokens', 'refusal', 'pause_turn', 'tool_use', 'model_context_window_exceeded'],
  openai: ['max_output_tokens', 'content_filter'],
  openrouter: ['length', 'content_filter', 'tool_calls', 'refusal', 'error'],
};
const reasonOf = (provider, r) => (STOPS[provider].includes(r) ? r : 'other');

// usage, when given, adds up the input and output tokens each reply reports.
export async function send({ model, role, sealed, system, prompt, maxTokens = 8000, effort, usage, env = process.env }) {
  const m = checkModel(model, { role, sealed });
  const p = PROVIDERS[m.provider];
  if (!p) fail('MODEL_NOT_ALLOWED');
  const key = env[p.key];
  if (!key) fail('PROVIDER_KEY_UNSET');
  let url, body, headers;
  if (m.provider === 'anthropic') {
    url = 'https://' + p.host + '/v1/messages';
    body = { model: m.api, max_tokens: maxTokens, system, messages: [{ role: 'user', content: prompt }] };
    headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
  } else if (m.provider === 'openrouter') {
    if (!m.vertexOnly) fail('PROVIDER_PIN_REQUIRED');
    url = 'https://' + p.host + '/api/v1/chat/completions';
    body = {
      model: m.api,
      max_tokens: maxTokens,
      messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }],
      provider: { only: ['google-vertex'], allow_fallbacks: false, data_collection: 'deny' },
      ...(effort ? { reasoning: { effort } } : {}),
    };
    headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };
  } else {
    url = 'https://' + p.host + '/v1/responses';
    body = { model: m.api, store: false, instructions: system, input: prompt, max_output_tokens: maxTokens, ...(effort ? { reasoning: { effort } } : {}) };
    headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };
  }
  checkRequest(url, body, model);
  let res, data;
  try {
    res = await (await transport(env))(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual' });
  } catch {
    fail('PROVIDER_UNREACHABLE');
  }
  if (res.redirected || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) fail('PROVIDER_REDIRECT');
  if (!res.ok) fail('PROVIDER_HTTP', { status: res.status });
  try {
    data = await res.json();
  } catch {
    fail('PROVIDER_REPLY');
  }
  if (usage) {
    if (m.provider === 'openrouter') {
      if (Number.isSafeInteger(data?.usage?.prompt_tokens)) usage.input_tokens += data.usage.prompt_tokens;
      if (Number.isSafeInteger(data?.usage?.completion_tokens)) usage.output_tokens += data.usage.completion_tokens;
    } else {
      for (const k of ['input_tokens', 'output_tokens']) if (Number.isSafeInteger(data?.usage?.[k])) usage[k] += data.usage[k];
    }
  }
  if (m.provider === 'anthropic' && data?.stop_reason !== 'end_turn' && data?.stop_reason !== 'stop_sequence') fail('PROVIDER_INCOMPLETE', { reason: reasonOf('anthropic', data?.stop_reason) });
  if (m.provider === 'openai' && data?.status !== 'completed') fail('PROVIDER_INCOMPLETE', { reason: reasonOf('openai', data?.incomplete_details?.reason) });
  if (m.provider === 'openrouter') {
    const choice = data?.choices?.[0];
    if (choice?.message?.refusal) fail('PROVIDER_INCOMPLETE', { reason: 'refusal' });
    if (choice?.finish_reason !== 'stop') fail('PROVIDER_INCOMPLETE', { reason: reasonOf('openrouter', choice?.finish_reason) });
  }
  const text =
    m.provider === 'anthropic'
      ? (data?.content ?? []).filter((c) => c?.type === 'text').map((c) => c.text).join('')
      : m.provider === 'openrouter'
        ? data?.choices?.[0]?.message?.content
        : data?.output_text ?? (data?.output ?? []).flatMap((o) => o?.content ?? []).filter((c) => c?.type === 'output_text').map((c) => c.text).join('');
  if (typeof text !== 'string' || !text) fail('PROVIDER_REPLY');
  return text;
}
