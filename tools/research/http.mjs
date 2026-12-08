import { validateSourceUrl } from './hygiene.mjs';

const DEFAULT_USER_AGENT = 'gskills-research/1.0';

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

const MAX_REDIRECTS = 5;

async function fetchWithValidatedRedirects(startUrl, method, { fetchImpl, timeoutMs }) {
  const headers = { 'user-agent': DEFAULT_USER_AGENT };
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(current, {
      method,
      redirect: 'manual',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const status = Number(res.status);
    if (status >= 300 && status < 400) {
      const loc = res.headers?.get?.('location');
      await cancelBody(res);
      if (!loc) return { status, finalUrl: current, invalidRedirect: null };
      let nextUrl;
      try {
        nextUrl = new URL(loc, current).href;
      } catch {
        return { status, finalUrl: current, invalidRedirect: 'malformed redirect target' };
      }
      const checked = validateSourceUrl(nextUrl);
      if (!checked.ok) {
        return { status, finalUrl: nextUrl, invalidRedirect: `redirect refused: ${checked.reason}` };
      }
      if (hop === MAX_REDIRECTS) {
        return { status, finalUrl: nextUrl, invalidRedirect: 'too many redirects' };
      }
      current = checked.url;
      continue;
    }
    const finalUrl = res.url || current;
    await cancelBody(res);
    return { status, finalUrl, invalidRedirect: null };
  }
  return { status: 0, finalUrl: current, invalidRedirect: 'too many redirects' };
}

async function probeOnce(url, { fetchImpl, timeoutMs }) {
  let out = await fetchWithValidatedRedirects(url, 'HEAD', { fetchImpl, timeoutMs });
  if (!out.invalidRedirect && (out.status === 405 || out.status === 403 || out.status === 501)) {
    out = await fetchWithValidatedRedirects(url, 'GET', { fetchImpl, timeoutMs });
  }
  return out;
}

export async function verifyUrl(
  rawUrl,
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = 8000,
    retries = 2,
    retryDelayMs = 250,
    sleepImpl = defaultSleep,
  } = {},
) {
  const checked = validateSourceUrl(rawUrl);
  if (!checked.ok) {
    return {
      url: String(rawUrl ?? ''),
      state: 'invalid_url',
      http_status: null,
      attempts: 0,
      error: checked.reason,
    };
  }
  const url = checked.url;
  const maxAttempts = Math.max(1, Number(retries) + 1);
  let lastError = null;
  let lastStatus = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const { status, finalUrl, invalidRedirect } = await probeOnce(url, { fetchImpl, timeoutMs });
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
