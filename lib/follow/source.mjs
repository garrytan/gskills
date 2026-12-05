import os from 'node:os';
import path from 'node:path';
import { GskillsError } from '../install/errors.mjs';
import { sha256 } from '../install/util.mjs';

// The forms gskills follow accepts, in the order the help lists them.
export const FORMS = '<owner>/<repo> (GitHub), https://<host>/<owner>/<repo>, https://github.com/<owner>/<repo>/tree/<ref>/<path>, or a local folder starting with ./, ../, / or ~';

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,99})$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}$/;
const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const SAFE_PATH = /^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/;

// Refuses without ever putting the text it was given into the message, the
// fix or the context: a source can carry a token.
function invalid(reason, message, fix = 'Give the source as ' + FORMS + '. For a private GitHub repository, add --auth gh instead of putting a token in the address.') {
  return new GskillsError('GSKILLS_FOLLOW_SOURCE_INVALID', message + ' Nothing was fetched or saved.', { fix, context: { reason } });
}

export function checkRef(ref) {
  if (ref === undefined || ref === null || ref === '') return undefined;
  const r = String(ref);
  if (!SAFE_PATH.test(r) || r.startsWith('-') || r.includes('..') || r.includes('@{') || /(?:\.lock|\.)$/.test(r) || r.split('/').some((s) => s.startsWith('.'))) throw invalid('ref', 'The ref is not a branch, tag or commit name gskills accepts: it may use letters, digits and . _ - / @ +, and may not start with - or hold .. or a part starting with a dot.', 'Pass --ref <branch, tag or commit>, for example --ref main.');
  return r;
}

export function checkPath(p) {
  if (p === undefined || p === null || p === '' || p === '.' || p === './') return undefined;
  const s = String(p).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!SAFE_PATH.test(s) || s.split('/').some((seg) => seg === '.' || seg === '..' || seg.startsWith('-'))) throw invalid('path', 'The path inside the repository must be relative and stay inside it: letters, digits and . _ - @ + separated by /, with no . or .. parts.', 'Pass --path <folder in the repository>, for example --path skills.');
  return s;
}

// Parses a source into its canonical identity before anything else runs:
// https://<host>/<owner>/<repo> or an absolute folder. Only that identity is
// stored, printed or passed to git.
export function parseSource(input, { ref, path: subpath, auth, cwd = process.cwd(), home = os.homedir() } = {}) {
  const text = typeof input === 'string' ? input : '';
  if (!text) throw invalid('empty', 'No source was given.');
  if (/[\x00-\x20\x7f\\]/.test(text) || /[\u0080-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(text)) throw invalid('characters', 'The source holds spaces, control characters, backslashes or hidden characters.');
  if (text.startsWith('-')) throw invalid('dash', 'The source starts with -, so git could read it as an option.');
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(text)) throw invalid('transport', 'The source names a git transport such as ext::, which can run a command. gskills fetches over HTTPS or from a local folder only.');
  if (auth !== undefined && auth !== 'gh') throw invalid('auth', 'The only sign-in gskills uses for a source is --auth gh.', 'Run it again with --auth gh, or without --auth for a public source.');
  let out;
  if (text === '~' || /^(?:\.{1,2}\/|\/|~\/)/.test(text)) {
    if (auth) throw invalid('auth', 'A local folder needs no sign-in, so --auth gh does not apply to it.', 'Run it again without --auth.');
    const abs = path.resolve(cwd, text === '~' ? home : text.startsWith('~/') ? path.join(home, text.slice(2)) : text);
    out = { kind: 'local', host: null, owner: null, repo: path.basename(abs), identity: abs, url: abs, machineLocal: true };
  } else if (/^https:\/\//i.test(text)) {
    const rest = text.slice(8);
    const slash = rest.indexOf('/');
    const authority = slash < 0 ? rest : rest.slice(0, slash);
    if (authority.includes('@') || /[?#]/.test(text)) throw invalid('credentials', 'The address carries a user name, password, token, query or fragment, so gskills did not use it and will not repeat it.');
    if (!HOST.test(authority.toLowerCase())) throw invalid('host', 'The address does not name a host gskills accepts (a name such as github.com, with no port).');
    const segs = (slash < 0 ? '' : rest.slice(slash + 1)).replace(/\/+$/, '').split('/');
    if (segs.some((s) => s === '' || s === '.' || s === '..' || s.includes('%'))) throw invalid('traversal', 'The address has empty, . or .. parts or encoded characters, so gskills can not tell which repository it names.');
    const host = authority.toLowerCase();
    let owner; let repo; let tref; let tpath;
    if (segs.length === 2) [owner, repo] = segs;
    else if (host === 'github.com' && segs.length >= 4 && segs[2] === 'tree') { [owner, repo, , tref] = segs; tpath = segs.slice(4).join('/') || undefined; }
    else throw invalid('form', 'The address is not https://<host>/<owner>/<repo>, or a GitHub /tree/<ref>/<path> address.');
    out = remote(host, owner, repo);
    if (tref !== undefined) {
      if (ref !== undefined && ref !== tref) throw invalid('ref', 'The address names one ref and --ref another.', 'Give the ref once: in the address or with --ref.');
      if (subpath !== undefined && tpath !== undefined && checkPath(subpath) !== checkPath(tpath)) throw invalid('path', 'The address names one path and --path another.', 'Give the path once: in the address or with --path.');
      ref = tref; subpath = subpath ?? tpath;
    }
  } else if (/^[^/:@]+\/[^/:@]+$/.test(text)) {
    const [owner, repo] = text.split('/');
    if ([owner, repo].some((s) => /^\.+$/.test(s))) throw invalid('traversal', 'The source has a . or .. part, so gskills can not tell which repository it names.');
    out = remote('github.com', owner, repo);
  } else throw invalid('form', 'The source is not one of the forms gskills follows. Plain http, ssh, git@, git:// and file:// addresses are refused.');
  return { ...out, ref: checkRef(ref), path: checkPath(subpath), auth: auth ?? null, id: sha256(out.identity).slice(0, 24) };
}

function remote(host, owner, rawRepo) {
  const repo = rawRepo.replace(/\.git$/, '');
  if (!OWNER.test(owner) || !REPO.test(repo) || /^\.+$/.test(repo) || owner.startsWith('.')) throw invalid('name', 'The owner or repository name holds characters a repository name can not have.');
  const identity = 'https://' + host + '/' + owner + '/' + repo;
  return { kind: host === 'github.com' ? 'github' : 'https', host, owner, repo, identity, url: identity, machineLocal: false };
}

// The parsed parts the listing prints, so a person sees what gskills will fetch.
export function describeSource(s) {
  const where = s.kind === 'local' ? 'local folder ' + s.identity + ' (this machine only)' : 'host ' + s.host + ', owner ' + s.owner + ', repository ' + s.repo;
  return where + ', ref ' + (s.ref ?? 'the default branch') + ', path ' + (s.path ?? 'the repository root');
}

// A location found inside fetched files (a marketplace's plugin source), shown
// without any user name, password, query or fragment it may carry.
export function redactLocation(value) {
  if (typeof value !== 'string') return '(not a text address)';
  try {
    const u = new URL(value);
    return (u.host ? u.protocol + '//' + u.host + u.pathname : u.protocol + u.pathname).replace(/[\x00-\x1f\x7f-\x9f]/g, '?').slice(0, 200);
  } catch {
    return value.includes('@') ? '(not a readable address)' : value.replace(/[?#].*$/, '').replace(/[\x00-\x1f\x7f-\x9f]/g, '?').slice(0, 200);
  }
}
