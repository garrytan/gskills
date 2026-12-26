import { expect, test } from 'bun:test';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { AUTHOR_MODEL, CHECK_MODEL } from '../../tools/custody/author.mjs';
import { checkModel, checkProviderPin, checkRequest, egressHosts, modelFamily, MODELS, providerKeys, REQUEST_TIMEOUT_MS, send } from '../../tools/custody/providers.mjs';
import { runnerModel } from '../../tools/custody/bridge.mjs';
import { REPO } from './helpers.mjs';
import { fakeRequest, sent } from './fixtures/https-request.mjs';
import { FIXTURES, testDir } from './helpers.mjs';

const code = async (fn) => {
  try {
    await fn();
  } catch (e) {
    return e.code;
  }
  return null;
};
const env = { OPENAI_API_KEY: 'not-a-real-key', ANTHROPIC_API_KEY: 'not-a-real-key', OPENROUTER_API_KEY: 'not-a-real-openrouter-key', GSKILLS_CUSTODY_TRANSPORT: path.join(FIXTURES, 'transport.mjs') };

test('particle-1 never receives a sealed body; it runs the public half only', async () => {
  expect(await code(() => checkModel('particle/particle-1', { role: 'subject', sealed: true }))).toBe('SEALED_NOT_ALLOWED');
  expect(await code(() => checkModel('particle/particle-1', { role: 'subject', sealed: false }))).toBe(null);
});

test('google/gemini-4-neon is accepted as a sealed subject only; all other Google and Gemini models stay MODEL_NEVER', async () => {
  expect(checkModel('google/gemini-4-neon', { role: 'subject', sealed: true })).toMatchObject({ provider: 'openrouter', lab: 'google', api: 'google/gemini-4-neon', sealed: true, vertexOnly: true });
  expect(await code(() => checkModel('google/gemini-4-neon', { role: 'subject', sealed: false }))).toBe(null);
  for (const role of ['judge', 'author', 'check', 'confirmation']) {
    expect(await code(() => checkModel('google/gemini-4-neon', { role, sealed: true }))).toBe('ROLE_NOT_ALLOWED');
  }
  for (const id of ['google/gemini-4-carbon', 'google/gemini-4-argon', 'google/gemini-3.8-flash', 'gemini/gemini-4-neon', 'gemini/anything', 'Google/gemini-4-neon', 'google/gemini-4-neon:free']) {
    expect(await code(() => checkModel(id, { role: 'subject', sealed: false }))).toBe('MODEL_NEVER');
    expect(await code(() => checkModel(id, { role: 'subject', sealed: true }))).toBe('MODEL_NEVER');
  }
  expect(modelFamily('google/gemini-4-neon')).toBe('google');
  expect(modelFamily('gemini/gemini-4-neon')).toBe('google');
  expect(modelFamily('anthropic/claude-opus-5-5')).toBe('anthropic');
  expect(modelFamily('openai/gpt-6.3-astra')).toBe('openai');
  expect(modelFamily('openai/gpt-6.2-astra')).toBe('openai');
});

test('openai/gpt-6.3-astra is accepted as a sealed writer and judge alongside historical openai/gpt-6.2-astra replay', async () => {
  expect(checkModel('openai/gpt-6.3-astra', { role: 'judge', sealed: true })).toMatchObject({ provider: 'openai', lab: 'openai', api: 'gpt-6.3-astra', sealed: true, roles: ['author', 'judge'] });
  expect(checkModel(AUTHOR_MODEL, { role: 'author', sealed: true }).api).toBe('gpt-6.3-astra');
  expect(checkModel(CHECK_MODEL, { role: 'check', sealed: true }).api).toBe('claude-opus-5-6');
  expect(modelFamily(AUTHOR_MODEL)).not.toBe(modelFamily(CHECK_MODEL));
  expect(checkModel('openai/gpt-6.2-astra', { role: 'judge', sealed: true })).toMatchObject({ provider: 'openai', lab: 'openai', api: 'gpt-6.2-astra', sealed: true, roles: ['judge'] });
  for (const role of ['subject', 'check', 'confirmation']) {
    expect(await code(() => checkModel('openai/gpt-6.3-astra', { role, sealed: true }))).toBe('ROLE_NOT_ALLOWED');
  }
  const url = 'https://api.openai.com/v1/responses';
  expect(await code(() => checkRequest(url, { model: 'gpt-6.3-astra', store: false }, 'openai/gpt-6.3-astra'))).toBe(null);
  expect(await code(() => checkRequest(url, { model: 'gpt-6.3-astra', store: true }, 'openai/gpt-6.3-astra'))).toBe('STORE_NOT_FALSE');
  expect(await code(() => checkRequest(url, { model: 'gpt-6.3-astra' }, 'openai/gpt-6.3-astra'))).toBe('STORE_NOT_FALSE');
});

test('models off the list are refused, and Fable 5.2 gets sealed bodies only in confirmations', async () => {
  expect(await code(() => checkModel('openai/gpt-4o', { role: 'subject', sealed: true }))).toBe('MODEL_NOT_ALLOWED');
  expect(await code(() => checkModel('anthropic/claude-fable-5-2', { role: 'subject', sealed: true }))).toBe('ROLE_NOT_ALLOWED');
  expect(await code(() => checkModel('anthropic/claude-fable-5-2', { role: 'confirmation', sealed: true }))).toBe(null);
});

test('store:true, a missing store field and stateful options are refused', async () => {
  const url = 'https://api.openai.com/v1/responses';
  expect(await code(() => checkRequest(url, { model: 'gpt-6.2-sol', store: true }, 'openai/gpt-6.2-sol'))).toBe('STORE_NOT_FALSE');
  expect(await code(() => checkRequest(url, { model: 'gpt-6.2-sol' }, 'openai/gpt-6.2-sol'))).toBe('STORE_NOT_FALSE');
  expect(await code(() => checkRequest(url, { model: 'gpt-6.2-sol', store: false, background: true }, 'openai/gpt-6.2-sol'))).toBe('REQUEST_NOT_ALLOWED');
  expect(await code(() => checkRequest(url, { model: 'gpt-6.2-sol', store: false }, 'openai/gpt-6.2-sol'))).toBe(null);
});

test('batch, file and assistant endpoints, other hosts and plain http are refused', async () => {
  const body = { model: 'gpt-6.2-sol', store: false };
  for (const url of ['https://api.openai.com/v1/batches', 'https://api.openai.com/v1/files', 'https://api.openai.com/v1/assistants', 'https://api.openai.com/v1/chat/completions', 'http://api.openai.com/v1/responses', 'https://example.com/v1/responses', 'https://api.openai.com/v1/responses?x=1']) {
    expect(await code(() => checkRequest(url, body, 'openai/gpt-6.2-sol'))).toBe('ENDPOINT_NOT_ALLOWED');
  }
  for (const url of ['https://api.anthropic.com/v1/messages/batches', 'https://api.anthropic.com/v1/files']) {
    expect(await code(() => checkRequest(url, { model: 'claude-opus-5-5' }, 'anthropic/claude-opus-5-5'))).toBe('ENDPOINT_NOT_ALLOWED');
  }
});

test('OpenRouter requests require strict google-vertex zero-training pinning and allowlisted endpoints', async () => {
  const pin = { only: ['google-vertex'], allow_fallbacks: false, data_collection: 'deny' };
  const ok = { model: 'google/gemini-4-neon', provider: pin };
  for (const url of ['https://openrouter.ai/api/v1/chat/completions', 'https://openrouter.ai/api/v1/messages']) {
    expect(await code(() => checkRequest(url, ok, 'google/gemini-4-neon'))).toBe(null);
    expect(await code(() => checkRequest(url, { ...ok, provider: { ...pin, max_price: { prompt: 3, completion: 15 } } }, 'google/gemini-4-neon'))).toBe(null);
  }
  const url = 'https://openrouter.ai/api/v1/chat/completions';
  for (const badProv of [
    undefined,
    null,
    [],
    {},
    { only: ['google-vertex'], allow_fallbacks: false },
    { only: ['google-vertex'], data_collection: 'deny' },
    { allow_fallbacks: false, data_collection: 'deny' },
    { only: ['google-vertex'], allow_fallbacks: true, data_collection: 'deny' },
    { only: ['google-vertex'], allow_fallbacks: false, data_collection: 'allow' },
    { only: ['google-ai-studio'], allow_fallbacks: false, data_collection: 'deny' },
    { only: ['google-vertex', 'google-ai-studio'], allow_fallbacks: false, data_collection: 'deny' },
    { only: [], allow_fallbacks: false, data_collection: 'deny' },
    { ...pin, zdr: false },
    { ...pin, ignore: ['google-vertex'] },
    { ...pin, order: ['google-ai-studio'] },
  ]) {
    expect(await code(() => checkRequest(url, { model: 'google/gemini-4-neon', ...(badProv === undefined ? {} : { provider: badProv }) }, 'google/gemini-4-neon'))).toBe('PROVIDER_PIN_REQUIRED');
  }
  for (const badUrl of [
    'http://openrouter.ai/api/v1/chat/completions',
    'https://openrouter.ai/api/v1/responses',
    'https://openrouter.ai/api/v1/models',
    'https://openrouter.ai/v1/messages',
    'https://openrouter.ai/api/v1/chat/completions?x=1',
    'https://' + 'user' + '@openrouter.ai/api/v1/chat/completions',
    'https://example.com/api/v1/chat/completions',
  ]) {
    expect(await code(() => checkRequest(badUrl, ok, 'google/gemini-4-neon'))).toBe('ENDPOINT_NOT_ALLOWED');
  }
  for (const badBody of [
    { model: 'gemini-4-neon', provider: pin },
    { model: 'google/gemini-4-neon:free', provider: pin },
    { ...ok, models: ['google/gemini-4-neon'] },
    { ...ok, route: 'fallback' },
    { ...ok, fallbacks: ['google/gemini-4-carbon'] },
    { ...ok, preset: '@preset/x' },
    { ...ok, plugins: [{ id: 'web' }] },
    { ...ok, web_search_options: {} },
    { ...ok, mcp_servers: [] },
    { ...ok, store: true },
    { ...ok, max_price: { prompt: 1 } },
    { ...ok, modalities: ['text', 'image'] },
    { ...ok, image_config: {} },
    { ...ok, tools: [{ type: 'openrouter:web_search' }] },
  ]) {
    expect(await code(() => checkRequest(url, badBody, 'google/gemini-4-neon'))).toBe('REQUEST_NOT_ALLOWED');
  }
});

test('the egress list and provider keys reflect the requested models, including OpenRouter for Neon', () => {
  expect(egressHosts(['anthropic/claude-opus-5-5', 'openai/gpt-6.2-sol', 'openai/gpt-6.3-astra'])).toEqual(['api.anthropic.com', 'api.openai.com']);
  expect(egressHosts(['anthropic/claude-opus-5-5', 'openai/gpt-6.2-sol', 'openai/gpt-6.2-astra'])).toEqual(['api.anthropic.com', 'api.openai.com']);
  expect(egressHosts(['google/gemini-4-neon'])).toEqual(['openrouter.ai']);
  expect(egressHosts(['google/gemini-4-neon', 'anthropic/claude-opus-5-5'])).toEqual(['api.anthropic.com', 'openrouter.ai']);
  expect(egressHosts(['google/gemini-4-neon', 'openai/gpt-6.3-astra'])).toEqual(['api.openai.com', 'openrouter.ai']);
  expect(egressHosts(['google/gemini-4-neon', 'openai/gpt-6.2-astra'])).toEqual(['api.openai.com', 'openrouter.ai']);
  expect(providerKeys(['google/gemini-4-neon'])).toEqual(['OPENROUTER_API_KEY']);
  expect(providerKeys(['google/gemini-4-neon', 'anthropic/claude-opus-5-5'])).toEqual(['ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY']);
  expect(providerKeys(['google/gemini-4-neon', 'openai/gpt-6.3-astra'])).toEqual(['OPENAI_API_KEY', 'OPENROUTER_API_KEY']);
  expect(providerKeys(['google/gemini-4-neon', 'openai/gpt-6.2-astra'])).toEqual(['OPENAI_API_KEY', 'OPENROUTER_API_KEY']);
});

test('every custody sealed subject and judge is allowed in runner/policy.json', () => {
  const pol = JSON.parse(fs.readFileSync(path.join(REPO, 'runner', 'policy.json'), 'utf8'));
  for (const [id, m] of Object.entries(MODELS)) {
    if (!m.sealed) continue;
    const key = runnerModel(id);
    if (m.roles.includes('subject')) {
      expect(Object.hasOwn(pol.models, key)).toBe(true);
      expect(pol.models[key].provider).toBe(m.provider);
      expect(pol.models[key].roles).toContain('subject');
    }
    if (m.roles.includes('judge')) {
      expect(Object.hasOwn(pol.models, key)).toBe(true);
      expect(pol.models[key].roles).toContain('judge');
    }
  }
  expect(() => checkProviderPin({ only: ['google-vertex'], allow_fallbacks: false, data_collection: 'deny' }, 'google/gemini-4-neon')).not.toThrow();
});

test('send builds an allowed request with store:false and never relays a provider error body', async () => {
  const text = await send({ model: 'openai/gpt-6.2-sol', role: 'author', sealed: true, system: 's', prompt: 'Write 2 jobs that exercise this skill.', env });
  expect(JSON.parse(text)).toHaveLength(2);
  process.env.GSKILLS_TEST_TRANSPORT_MODE = 'http-error';
  try {
    expect(await code(() => send({ model: 'openai/gpt-6.2-sol', role: 'author', sealed: true, system: 's', prompt: 'x', env }))).toBe('PROVIDER_HTTP');
  } finally {
    delete process.env.GSKILLS_TEST_TRANSPORT_MODE;
  }
  expect(await code(() => send({ model: 'openai/gpt-6.2-sol', role: 'author', sealed: true, system: 's', prompt: 'x', env: { GSKILLS_CUSTODY_TRANSPORT: env.GSKILLS_CUSTODY_TRANSPORT } }))).toBe('PROVIDER_KEY_UNSET');
  expect(await code(() => send({ model: 'particle/particle-1', role: 'subject', sealed: true, system: 's', prompt: 'x', env }))).toBe('SEALED_NOT_ALLOWED');
});

test('a reply the provider cut short fails with PROVIDER_INCOMPLETE and its reason, never the reply\'s text', async () => {
  const caught = async (fn) => {
    try {
      await fn();
    } catch (e) {
      return e;
    }
    return null;
  };
  try {
    process.env.GSKILLS_TEST_TRANSPORT_MODE = 'incomplete-write';
    const w = await caught(() => send({ model: 'openai/gpt-6.2-sol', role: 'author', sealed: true, system: 's', prompt: 'Write 5 jobs that exercise this skill.', env }));
    expect(w.code).toBe('PROVIDER_INCOMPLETE');
    expect(w.extra).toEqual({ reason: 'max_output_tokens' });
    expect(JSON.stringify(w.extra) + w.message).not.toContain('canary');
    process.env.GSKILLS_TEST_TRANSPORT_MODE = 'incomplete-odd';
    const o = await caught(() => send({ model: 'openai/gpt-6.2-sol', role: 'author', sealed: true, system: 's', prompt: 'Write 5 jobs that exercise this skill.', env }));
    expect(o.code).toBe('PROVIDER_INCOMPLETE');
    expect(o.extra).toEqual({ reason: 'other' });
    process.env.GSKILLS_TEST_TRANSPORT_MODE = 'incomplete-word';
    expect((await caught(() => send({ model: 'openai/gpt-6.2-sol', role: 'author', sealed: true, system: 's', prompt: 'Write 5 jobs that exercise this skill.', env }))).extra).toEqual({ reason: 'other' });
    process.env.GSKILLS_TEST_TRANSPORT_MODE = 'no-status';
    const n = await caught(() => send({ model: 'openai/gpt-6.2-sol', role: 'author', sealed: true, system: 's', prompt: 'Write 5 jobs that exercise this skill.', env }));
    expect(n.code).toBe('PROVIDER_INCOMPLETE');
    expect(n.extra).toEqual({ reason: 'other' });
    process.env.GSKILLS_TEST_TRANSPORT_MODE = 'stop-sequence';
    expect(JSON.parse(await send({ model: 'anthropic/claude-opus-5-5', role: 'check', sealed: true, system: 's', prompt: 'JOB: x', env })).runs).toBe(true);
    process.env.GSKILLS_TEST_TRANSPORT_MODE = 'incomplete-check';
    const c = await caught(() => send({ model: 'anthropic/claude-opus-5-5', role: 'check', sealed: true, system: 's', prompt: 'JOB: canary0123456789ab', env }));
    expect(c.code).toBe('PROVIDER_INCOMPLETE');
    expect(c.extra).toEqual({ reason: 'max_tokens' });
    expect(JSON.stringify(c.extra) + c.message).not.toContain('canary');
  } finally {
    delete process.env.GSKILLS_TEST_TRANSPORT_MODE;
  }
});

test('a redirect is refused and never followed, so a sealed body can\'t be resent off the allow-list', async () => {
  const dir = testDir('custody-redirect');
  const followed = path.join(dir, 'followed');
  const standIn = path.join(dir, 'redirect.mjs');
  fs.writeFileSync(standIn, "import fs from 'node:fs';\n" +
    "export default async function (url, init) {\n" +
    "  if (init.redirect !== 'follow' && init.redirect !== undefined) return new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/v1/responses' } });\n" +
    "  fs.writeFileSync(" + JSON.stringify(followed) + ", 'resent');\n" +
    "  const res = new Response(JSON.stringify({ output_text: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });\n" +
    "  Object.defineProperty(res, 'redirected', { value: true });\n" +
    "  return res;\n" +
    "}\n");
  const e = { ...env, GSKILLS_CUSTODY_TRANSPORT: standIn };
  expect(await code(() => send({ model: 'openai/gpt-6.2-sol', role: 'author', sealed: true, system: 's', prompt: 'x', env: e }))).toBe('PROVIDER_REDIRECT');
  expect(await code(() => send({ model: 'anthropic/claude-opus-5-5', role: 'check', sealed: true, system: 's', prompt: 'x', env: e }))).toBe('PROVIDER_REDIRECT');
  expect(fs.existsSync(followed)).toBe(false);
});

test('requests go out over node:https with a 15-minute timeout, never over fetch', async () => {
  expect(REQUEST_TIMEOUT_MS).toBe(900_000);
  const seen = [];
  const real = https.request;
  const realFetch = globalThis.fetch;
  https.request = (url, opts, onReply) => (seen.push({ url, opts }), fakeRequest('ok')(url, opts, onReply));
  globalThis.fetch = () => {
    throw new Error('fetch must not be used');
  };
  try {
    const { GSKILLS_CUSTODY_TRANSPORT, ...plain } = env;
    expect(await send({ model: 'openai/gpt-6.2-sol', role: 'author', sealed: true, system: 's', prompt: 'x', env: plain })).toBe('written');
  } finally {
    https.request = real;
    globalThis.fetch = realFetch;
  }
  expect(seen).toHaveLength(1);
  expect(seen[0].url).toBe('https://api.openai.com/v1/responses');
  expect(seen[0].opts).toMatchObject({ method: 'POST', timeout: 900_000 });
  expect(sent.at(-1).headers['content-length']).toBe(Buffer.byteLength(sent.at(-1).body));
});

test('the API key is set on the request, never passed in the options NODE_DEBUG=https prints', async () => {
  const e = { ...env, GSKILLS_CUSTODY_TRANSPORT: path.join(FIXTURES, 'https-request.mjs') };
  for (const [model, role, header, secret] of [
    ['openai/gpt-6.2-sol', 'author', 'authorization', 'not-a-real-key'],
    ['anthropic/claude-opus-5-5', 'check', 'x-api-key', 'not-a-real-key'],
    ['google/gemini-4-neon', 'subject', 'authorization', 'not-a-real-openrouter-key'],
  ]) {
    await send({ model, role, sealed: true, system: 's', prompt: 'x', env: e });
    const { opts, headers } = sent.at(-1);
    expect(JSON.stringify(opts)).not.toContain(secret);
    expect(opts.headers).toBeUndefined();
    expect(headers[header]).toContain(secret);
  }
});

test('send for google/gemini-4-neon pins google-vertex zero-training, tracks usage, and never leaks secrets or bodies on error', async () => {
  const usage = { input_tokens: 0, output_tokens: 0 };
  expect(await send({ model: 'google/gemini-4-neon', role: 'subject', sealed: true, system: 'sys', prompt: 'hello', usage, env })).toBe('neon-ok');
  expect(usage).toEqual({ input_tokens: 120, output_tokens: 35 });
  expect(await code(() => send({ model: 'google/gemini-4-neon', role: 'subject', sealed: true, system: 'sys', prompt: 'hello', env: { GSKILLS_CUSTODY_TRANSPORT: env.GSKILLS_CUSTODY_TRANSPORT } }))).toBe('PROVIDER_KEY_UNSET');
  const caught = async (mode, extraEnv = env) => {
    process.env.GSKILLS_TEST_TRANSPORT_MODE = mode;
    try {
      await send({ model: 'google/gemini-4-neon', role: 'subject', sealed: true, system: 'sys', prompt: 'canary0123456789ab', env: extraEnv });
      return null;
    } catch (err) {
      return err;
    } finally {
      delete process.env.GSKILLS_TEST_TRANSPORT_MODE;
    }
  };
  const httpErr = await caught('http-error');
  expect(httpErr.code).toBe('PROVIDER_HTTP');
  expect(JSON.stringify(httpErr) + httpErr.message).not.toContain('canary0123456789ab');
  expect(JSON.stringify(httpErr) + httpErr.message).not.toContain('not-a-real-openrouter-key');
  const cf = await caught('incomplete-openrouter');
  expect(cf.code).toBe('PROVIDER_INCOMPLETE');
  expect(cf.extra).toEqual({ reason: 'content_filter' });
  expect(JSON.stringify(cf.extra) + cf.message).not.toContain('canary');
  const ref = await caught('refuse-openrouter');
  expect(ref.code).toBe('PROVIDER_INCOMPLETE');
  expect(ref.extra).toEqual({ reason: 'refusal' });
  expect(JSON.stringify(ref.extra) + ref.message).not.toContain('canary');
  const odd = await caught('odd-openrouter');
  expect(odd.code).toBe('PROVIDER_INCOMPLETE');
  expect(odd.extra).toEqual({ reason: 'other' });
  const httpsEnv = { ...env, GSKILLS_CUSTODY_TRANSPORT: path.join(FIXTURES, 'https-request.mjs') };
  process.env.GSKILLS_TEST_HTTPS_MODE = 'redirect';
  try {
    expect(await code(() => send({ model: 'google/gemini-4-neon', role: 'subject', sealed: true, system: 's', prompt: 'x', env: httpsEnv }))).toBe('PROVIDER_REDIRECT');
  } finally {
    delete process.env.GSKILLS_TEST_HTTPS_MODE;
  }
});

test('a request that closes with no reply, or whose destroy does nothing, still fails at once or at its deadline', async () => {
  const e = { ...env, GSKILLS_CUSTODY_TRANSPORT: path.join(FIXTURES, 'https-request.mjs') };
  for (const mode of ['closed', 'dead']) {
    process.env.GSKILLS_TEST_HTTPS_MODE = mode;
    try {
      expect(await code(() => send({ model: 'openai/gpt-6.2-sol', role: 'author', sealed: true, system: 's', prompt: 'x', env: e }))).toBe('PROVIDER_UNREACHABLE');
    } finally {
      delete process.env.GSKILLS_TEST_HTTPS_MODE;
    }
  }
});

test('the https client reads a 2xx JSON reply, and maps a redirect, an error status, bad JSON, a timeout and a broken connection to codes with no reply text', async () => {
  const e = { ...env, GSKILLS_CUSTODY_TRANSPORT: path.join(FIXTURES, 'https-request.mjs') };
  const caught = async (mode, model = 'openai/gpt-6.2-sol', role = 'author') => {
    process.env.GSKILLS_TEST_HTTPS_MODE = mode;
    try {
      return { text: await send({ model, role, sealed: true, system: 's', prompt: 'x', env: e }) };
    } catch (err) {
      return { code: err.code, extra: err.extra, message: err.message };
    } finally {
      delete process.env.GSKILLS_TEST_HTTPS_MODE;
    }
  };
  expect(await caught('ok')).toEqual({ text: 'written' });
  expect(await caught('ok', 'anthropic/claude-opus-5-5', 'check')).toEqual({ text: 'checked' });
  const before = sent.length;
  const moved = await caught('redirect');
  expect(moved.code).toBe('PROVIDER_REDIRECT');
  expect(sent.length - before).toBe(1);
  const failed = await caught('http-error');
  expect([failed.code, failed.extra]).toEqual(['PROVIDER_HTTP', { status: 500 }]);
  expect((await caught('bad-json')).code).toBe('PROVIDER_REPLY');
  expect((await caught('hang')).code).toBe('PROVIDER_UNREACHABLE');
  expect((await caught('idle')).code).toBe('PROVIDER_UNREACHABLE');
  expect((await caught('refused')).code).toBe('PROVIDER_UNREACHABLE');
  expect((await caught('cut')).code).toBe('PROVIDER_UNREACHABLE');
  expect((await caught('huge')).code).toBe('PROVIDER_UNREACHABLE');
  for (const mode of ['redirect', 'http-error', 'bad-json', 'cut']) expect(JSON.stringify(await caught(mode))).not.toContain('canary');
});

test('httpsPost attaches error listener before setHeader so a header error rejects cleanly without uncaught error', async () => {
  const { EventEmitter } = await import('node:events');
  const { httpsPost } = await import('../../tools/custody/providers.mjs');
  let destroyed = false;
  let emittedBeforeListener = false;
  const fakeRequest = () => {
    const req = new EventEmitter();
    req.setHeader = () => {
      throw new Error('bad header');
    };
    req.destroy = (err) => {
      destroyed = true;
      if (req.listenerCount('error') === 0) emittedBeforeListener = true;
      req.emit('error', err);
    };
    req.end = () => {};
    return req;
  };
  await expect(httpsPost('https://api.openai.com/v1/responses', { headers: { authorization: 'Bearer x\r\n' }, body: '{}' }, { request: fakeRequest })).rejects.toThrow('bad header');
  expect(destroyed).toBe(true);
  expect(emittedBeforeListener).toBe(false);
});
