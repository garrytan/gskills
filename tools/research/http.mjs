import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isPrivateHostname, redactUrlForError, validateSourceUrl } from './hygiene.mjs';

const DEFAULT_USER_AGENT = 'gskills-research/1.0';
const MAX_REDIRECTS = 5;

function defaultSleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cancelBody(res) {
  try {
    await res?.body?.cancel?.();
  } catch {
    // Ignore body cancellation errors
  }
}

async function resolveAndValidateHost(hostname, lookupImpl) {
  const cleanHost = String(hostname || '').replace(/^\[|\]$/g, '');
  if (isPrivateHostname(cleanHost)) {
    return { ok: false, reason: 'loopback, private-network, and local hostnames are refused' };
  }
  if (!lookupImpl) {
    return { ok: true, pinned: null };
  }
  const records = await lookupImpl(cleanHost, { all: true, verbatim: true });
  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (list.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${cleanHost}`);
  }
  for (const rec of list) {
    if (isPrivateHostname(rec.address)) {
      return { ok: false, reason: 'hostname resolved to a private or loopback network address' };
    }
  }
  return { ok: true, pinned: { address: list[0].address, family: list[0].family } };
}

function pinnedNodeRequest(urlStr, method, { pinned, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(
      parsed,
      {
        method,
        headers: { 'user-agent': DEFAULT_USER_AGENT },
        timeout: timeoutMs,
        ...(pinned
          ? {
              lookup: (_host, opts, cb) => {
                if (typeof opts === 'function') {
                  opts(null, pinned.address, pinned.family);
                  return;
                }
                if (opts && opts.all) {
                  cb(null, [{ address: pinned.address, family: pinned.family }]);
                } else {
                  cb(null, pinned.address, pinned.family);
                }
              },
            }
          : {}),
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        const location = typeof res.headers.location === 'string' ? res.headers.location : null;
        res.resume();
        res.destroy();
        resolve({ status, location, finalUrl: urlStr });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.end();
  });
}

async function fetchWithValidatedRedirects(startUrl, method, { fetchImpl, lookupImpl, timeoutMs }) {
  const headers = { 'user-agent': DEFAULT_USER_AGENT };
  const usePinnedNode = fetchImpl === globalThis.fetch && !fetchImpl.__isMock;
  let current = startUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = new URL(current);
    const dnsCheck = await resolveAndValidateHost(parsed.hostname, lookupImpl);
    if (!dnsCheck.ok) {
      return {
        status: 0,
        finalUrl: redactUrlForError(current),
        invalidRedirect: dnsCheck.reason,
      };
    }

    let status;
    let location = null;
    let finalUrl = current;

    if (usePinnedNode) {
      const out = await pinnedNodeRequest(current, method, { pinned: dnsCheck.pinned, timeoutMs });
      status = out.status;
      location = out.location;
      finalUrl = out.finalUrl;
    } else {
      const res = await fetchImpl(current, {
        method,
        redirect: 'manual',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = Number(res.status);
      location = res.headers?.get?.('location') ?? null;
      finalUrl = res.url || current;
      await cancelBody(res);
    }

    if (status >= 300 && status < 400) {
      if (!location) return { status, finalUrl, invalidRedirect: null };
      let nextUrl;
      try {
        nextUrl = new URL(location, current).href;
      } catch {
        return { status, finalUrl: redactUrlForError(current), invalidRedirect: 'malformed redirect target' };
      }
      const checked = validateSourceUrl(nextUrl);
      if (!checked.ok) {
        return {
          status,
          finalUrl: redactUrlForError(nextUrl),
          invalidRedirect: `redirect refused: ${checked.reason}`,
        };
      }
      if (hop === MAX_REDIRECTS) {
        return { status, finalUrl: redactUrlForError(nextUrl), invalidRedirect: 'too many redirects' };
      }
      current = checked.url;
      continue;
    }

    return { status, finalUrl, invalidRedirect: null };
  }
  return { status: 0, finalUrl: redactUrlForError(current), invalidRedirect: 'too many redirects' };
}

async function probeOnce(url, { fetchImpl, lookupImpl, timeoutMs }) {
  let out = await fetchWithValidatedRedirects(url, 'HEAD', { fetchImpl, lookupImpl, timeoutMs });
  if (!out.invalidRedirect && (out.status === 405 || out.status === 403 || out.status === 501 || out.status === 400)) {
    out = await fetchWithValidatedRedirects(url, 'GET', { fetchImpl, lookupImpl, timeoutMs });
  }
  return out;
}

export async function verifyUrl(
  rawUrl,
  {
    fetchImpl = globalThis.fetch,
    lookupImpl = undefined,
    timeoutMs = 8000,
    retries = 2,
    retryDelayMs = 250,
    sleepImpl = defaultSleep,
  } = {},
) {
  const checked = validateSourceUrl(rawUrl);
  if (!checked.ok) {
    return {
      url: redactUrlForError(rawUrl),
      state: 'invalid_url',
      http_status: null,
      attempts: 0,
      error: checked.reason,
    };
  }
  const url = checked.url;
  const effectiveLookup =
    lookupImpl !== undefined
      ? lookupImpl
      : fetchImpl === globalThis.fetch
        ? dns.lookup
        : null;

  const maxAttempts = Math.max(1, Number(retries) + 1);
  let lastError = null;
  let lastStatus = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const { status, finalUrl, invalidRedirect } = await probeOnce(url, {
        fetchImpl,
        lookupImpl: effectiveLookup,
        timeoutMs,
      });
      if (invalidRedirect) {
        return {
          url,
          final_url: finalUrl,
          state: 'invalid_url',
          http_status: status || null,
          attempts: attempt,
          error: invalidRedirect,
        };
      }
      lastStatus = status;
      if (status === 200) {
        return {
          url,
          final_url: finalUrl,
          state: 'ok',
          http_status: 200,
          attempts: attempt,
        };
      }
      const retryableStatus = status === 429 || status >= 500;
      if (retryableStatus && attempt < maxAttempts) {
        await sleepImpl(retryDelayMs * attempt);
        continue;
      }
      return {
        url,
        final_url: finalUrl,
        state: 'dead_link',
        http_status: status,
        attempts: attempt,
        error: `HTTP ${status}`,
      };
    } catch (err) {
      lastError = err?.message || String(err);
      if (attempt < maxAttempts) {
        await sleepImpl(retryDelayMs * attempt);
        continue;
      }
      return {
        url,
        state: 'unverified_network',
        http_status: null,
        attempts: attempt,
        error: lastError,
      };
    }
  }

  return {
    url,
    state: lastStatus != null ? 'dead_link' : 'unverified_network',
    http_status: lastStatus,
    attempts: maxAttempts,
    error: lastError || (lastStatus != null ? `HTTP ${lastStatus}` : 'network verification failed'),
  };
}

export async function verifyUrlsBatch(urls, opts = {}) {
  const unique = [...new Set(urls.map((u) => String(u ?? '').trim()).filter(Boolean))];
  const concurrency = Math.max(1, Math.min(16, Number(opts.concurrency ?? 4)));
  const results = new Map();
  let cursor = 0;

  async function worker() {
    while (cursor < unique.length) {
      const idx = cursor++;
      const url = unique[idx];
      const res = await verifyUrl(url, opts);
      results.set(url, res);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, unique.length) }, () => worker());
  await Promise.all(workers);
  return results;
}
