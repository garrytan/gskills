const TRACKING = /^(?:utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid|ref_src)$/i;

export function normalizeUrl(url) {
  const u = new URL(url);
  u.hash = "";
  u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
  for (const key of [...u.searchParams.keys()]) if (TRACKING.test(key)) u.searchParams.delete(key);
  if ((u.protocol === "https:" && u.port === "443") || (u.protocol === "http:" && u.port === "80")) u.port = "";
  let s = u.href;
  if (u.pathname !== "/" && s.endsWith("/") && !u.search) s = s.slice(0, -1);
  return s;
}

const safeUrl = (url) => url.replace(/[()<>\s]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));

export function createCitations() {
  const byKey = new Map();
  const list = [];
  return {
    add(url, { title, accessed } = {}) {
      const key = normalizeUrl(url);
      const existing = byKey.get(key);
      if (existing) {
        if (title && !existing.title) existing.title = title;
        return existing.n;
      }
      const entry = { n: list.length + 1, url, title: title || "", accessed: accessed || "" };
      byKey.set(key, entry);
      list.push(entry);
      return entry.n;
    },
    entries() {
      return list.map((e) => ({ ...e }));
    },
    footnotes() {
      return list.map((e) => "[^" + e.n + "]: " + (e.title ? "[" + e.title.replace(/[\[\]]/g, "") + "](" + safeUrl(e.url) + ")" : "<" + safeUrl(e.url) + ">") + (e.accessed ? ", accessed " + e.accessed : "")).join("\n");
    },
  };
}
