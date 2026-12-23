const noProxy = (host, env) => String(env.no_proxy ?? env.NO_PROXY ?? '').split(/[\s,]+/).filter(Boolean)
  .some((entry) => entry === '*' || ('.' + host).endsWith('.' + entry.replace(/^\*?\./, '').replace(/:\d+$/, '').toLowerCase()));

// The proxy git goes through to reach url: where it is set, and its address
// without the user name and password, or null for none. configured is git's own
// http.proxy for the url; an empty one turns the proxy off.
export function proxyFor(url, env = process.env, configured = null) {
  let to;
  try { to = new URL(url); } catch { return null; }
  if (!['http:', 'https:'].includes(to.protocol)) return null;
  const names = to.protocol === 'https:' ? ['https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY'] : ['http_proxy', 'all_proxy', 'ALL_PROXY'];
  const name = configured === null ? names.find((n) => env[n] !== undefined) : 'git\'s http.proxy setting';
  const raw = configured ?? env[name];
  if (!raw || noProxy(to.hostname.toLowerCase(), env)) return null;
  const [, scheme = '', rest] = /^([a-z][a-z0-9+.-]*:\/\/)?(.*)$/is.exec(raw.trim());
  const host = rest.slice(rest.lastIndexOf('@') + 1).replace(/\/+$/, '');
  const address = /^[\w.:[\]-]+$/.test(host) ? scheme + host : null;
  return {
    address,
    label: 'the proxy ' + (address ? address + ' (' + name + ')' : 'in ' + name),
    fix: 'Check the address, user name and password of the proxy in ' + name + ', and that it lets you reach ' + to.hostname + '. Then run the same command again.',
    // git and curl can repeat the whole address in an error.
    hide: (text) => String(text).split(raw).join(address ?? 'the proxy').replace(/\/\/[^\s'"]*@/g, '//'),
  };
}
