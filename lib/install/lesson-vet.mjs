// Offline clean-room lesson vetter ("gskills lesson vet"):
// Composes deterministic --repo symbol extraction, lib/outbound-firewall.mjs
// (+ auto-loaded 0600 redaction denylist), lib/boundary-lint.mjs, additive
// provenance.v1 validation, and offline Layer-1 safety-diff audit before
// atomically staging an inert bundle under ~/.gskills/lessons/staged/.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BOUNDARY_LINT_CODES, lintSkillBoundaries } from '../boundary-lint.mjs';
import { extractFrontmatter } from '../core/yaml.js';
import { GateError } from '../gate/cases.mjs';
import { auditLayer1 } from '../gate/safety-diff.mjs';
import {
  loadRedactionDenylist,
  normalizeDenylist,
  scanProposalBytes,
  scanProposalFilename,
  scanProposalText,
} from '../outbound-firewall.mjs';
import { GskillsError } from './errors.mjs';
import {
  isValidLessonId,
  validateLessonBlock,
} from './lesson-schema.mjs';
import { LESSON_OPS_HELP, runLessonSubcommand } from './lesson-ops.mjs';
import { assertNoSymlinkSegments, gskillsPaths, shellQuote } from './util.mjs';

export const STAGED_LESSONS_REL = path.join('lessons', 'staged');
export const PROVENANCE_SCHEMA_URL = 'https://github.com/garrytan/gskills/blob/main/docs/schemas/provenance.v1.schema.json';

const MAX_LESSON_FILES = 32;
const MAX_LESSON_FILE_BYTES = 48 * 1024;
const MAX_LESSON_TOTAL_BYTES = 256 * 1024;
const MAX_LESSON_DEPTH = 6;

const MAX_REPO_FILES = 2000;
const MAX_REPO_FILE_BYTES = 512 * 1024;
const MAX_REPO_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_REPO_DEPTH = 12;
const MAX_DENYLIST_BYTES = 256 * 1024;

const OPEN_NOFOLLOW =
  fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

const REPO_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'target',
  'vendor',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  '.gskills',
]);

const REPO_TEXT_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.go', '.rs', '.rb', '.java', '.kt', '.php', '.cs',
  '.sql', '.json', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.sh', '.md',
]);

const GENERIC_ENV_VARS = new Set([
  'HOME', 'PATH', 'PORT', 'HOST', 'HOSTNAME', 'NODE_ENV', 'TMPDIR', 'TEMP', 'TMP',
  'PWD', 'USER', 'USERNAME', 'SHELL', 'TERM', 'CI', 'DEBUG', 'TZ', 'LANG', 'LC_ALL',
  'LOG_LEVEL', 'DATABASE_URL', 'SQLITE_PATH', 'SQLITE_DB', 'DB_PATH',
]);

const PUBLIC_DOC_HOSTS = new Set([
  'localhost', '127.0.0.1', '0.0.0.0', '::1',
  'example.com', 'example.org', 'example.net',
  'github.com', 'raw.githubusercontent.com', 'docs.github.com',
  'json-schema.org', 'w3.org', 'ietf.org', 'npmjs.org', 'registry.npmjs.org',
  'nodejs.org', 'sqlite.org', 'developer.mozilla.org',
]);

const GENERIC_STOPWORDS = new Set([
  // Generic programming, SQL, HTTP, and idempotency/retry domain terms that belong in clean lessons
  'index', 'store', 'stores', 'handler', 'handlers', 'server', 'client', 'clients',
  'utils', 'util', 'helper', 'helpers', 'config', 'configs', 'tests', 'test', 'spec',
  'src', 'lib', 'app', 'api', 'apis', 'data', 'json', 'text', 'body', 'bodies', 'rawbody',
  'status', 'state', 'error', 'errors', 'result', 'results', 'value', 'values', 'item', 'items',
  'event', 'events', 'event_id', 'eventid', 'tenant', 'tenants', 'tenant_id', 'tenantid',
  'source', 'sources', 'source_id', 'sourceid', 'table', 'tables', 'column', 'columns',
  'route', 'routes', 'path', 'paths', 'header', 'headers', 'method', 'methods', 'query',
  'create', 'created', 'created_at', 'update', 'updated', 'updated_at', 'delete', 'deleted',
  'select', 'insert', 'replace', 'upsert', 'from', 'where', 'into', 'begin', 'commit',
  'committed', 'committed_at', 'rollback', 'immediate', 'pending', 'failed', 'complete',
  'completed', 'active', 'ready', 'open', 'close', 'closed', 'start', 'stop', 'init',
  'sqlite', 'sqlite3', 'database', 'databases', 'db', 'wal', 'pragma', 'journal', 'journal_mode',
  'busy', 'busy_timeout', 'timeout', 'timeouts', 'transaction', 'transactions', 'atomic',
  'unique', 'primary', 'foreign', 'reference', 'references', 'constraint', 'constraints',
  'node', 'http', 'https', 'request', 'requests', 'response', 'responses', 'webhook', 'webhooks',
  'callback', 'callbacks', 'retry', 'retries', 'retried', 'duplicate', 'duplicates', 'dedup',
  'deduplicate', 'deduplication', 'idempotent', 'idempotency', 'idempotency_key', 'inflight',
  'in_flight', 'coalesce', 'coalescing', 'downstream', 'upstream', 'worker', 'workers',
  'queue', 'queues', 'outbox', 'inbox', 'message', 'messages', 'delivery', 'deliveries',
  'deliver', 'delivered', 'record', 'records', 'row', 'rows', 'list', 'count', 'hash',
  'sha256', 'digest', 'payload', 'payloads', 'body_hash', 'version', 'versions', 'schema',
  'script', 'scripts', 'module', 'package', 'packages', 'dependencies', 'main', 'type',
  'types', 'name', 'names', 'kind', 'key', 'keys', 'id', 'ids', 'code', 'codes', 'check',
  'checks', 'verify', 'assert', 'mock', 'fixture', 'fixtures', 'sample', 'example', 'default',
  'defaults', 'option', 'options', 'param', 'params', 'input', 'inputs', 'output', 'outputs',
  'async', 'await', 'const', 'function', 'export', 'import', 'class', 'return', 'throw',
  'catch', 'finally', 'true', 'false', 'null', 'undefined', 'string', 'number', 'object',
  'array', 'boolean', 'buffer', 'promise', 'error', 'service', 'services', 'project', 'repo',
  'workspace', 'local', 'temp', 'tmp', 'work', 'file', 'files', 'dir', 'folder', 'read',
  'write', 'save', 'load', 'fetch', 'send', 'post', 'put', 'patch', 'get', 'head', 'parse',
  'format', 'build', 'run', 'exec', 'process', 'handle', 'apply', 'claim', 'mark', 'clear',
  'reset', 'clean', 'cleanup', 'flush', 'sync', 'lock', 'lease', 'guard', 'scope', 'scoped',
  'private', 'public', 'internal', 'external', 'shared', 'common', 'core', 'base', 'entry',
  'entries', 'attempt', 'attempts', 'failure', 'failures', 'fault', 'faults', 'orphan',
  'orphans', 'phantom', 'visible', 'visibility', 'concurrent', 'concurrency', 'parallel',
  'serial', 'serialized', 'race', 'races', 'side_effect', 'side_effects', 'processed_events',
  'idempotency_keys', 'dedup_keys', 'dedup_events', 'webhook_events', 'callback_events',
]);

const GENERIC_SQL_COLUMNS = new Set([
  'id', 'key', 'tenant_id', 'source_id', 'event_id', 'idempotency_key', 'delivery_id',
  'status', 'state', 'payload', 'payload_json', 'body', 'body_hash', 'data', 'metadata',
  'created_at', 'updated_at', 'committed_at', 'expires_at', 'attempts', 'attempt_count',
  'error', 'result', 'version', 'count', 'type', 'name', 'value', 'kind', 'ref_id',
]);

const SKIP_ROUTE_PREFIXES = ['/usr/', '/bin/', '/etc/', '/tmp/', '/var/', '/dev/', '/proc/', '/sys/', '/home/', '/root/', '/opt/'];
const MIME_PREFIXES = ['text/', 'application/', 'image/', 'audio/', 'video/', 'font/', 'multipart/'];

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');
const cmpPosix = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function normalizeForScan(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/\u00ad/g, '')
    .replace(/[\u2010-\u2015\u2212]/g, '-');
}

function decodeStrictUtf8(buf) {
  if (buf.includes(0x00)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

function readRegularFileNoFollow(absPath, maxBytes) {
  let st;
  try {
    st = fs.lstatSync(absPath);
  } catch (err) {
    return { ok: false, reason: err?.code === 'ENOENT' ? 'missing' : 'unreadable', code: err?.code ?? 'EIO' };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  if (!st.isFile()) return { ok: false, reason: 'not_regular_file' };
  if (st.size > maxBytes) return { ok: false, reason: 'too_large', size: st.size };

  let fd = null;
  try {
    fd = fs.openSync(absPath, OPEN_NOFOLLOW);
  } catch (err) {
    return { ok: false, reason: err?.code === 'ELOOP' ? 'symlink' : 'unreadable', code: err?.code ?? 'EACCES' };
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return { ok: false, reason: 'not_regular_file' };
    if (fst.size > maxBytes) return { ok: false, reason: 'too_large', size: fst.size };
    const chunks = [];
    const buf = Buffer.allocUnsafe(8192);
    let total = 0;
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      total += n;
      if (total > maxBytes) return { ok: false, reason: 'too_large', size: total };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { ok: true, buf: Buffer.concat(chunks), mode: fst.mode & 0o777 };
  } catch (err) {
    return { ok: false, reason: 'unreadable', code: err?.code ?? 'EIO' };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function isDistinctiveToken(raw, minLen = 4) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (s.length < minLen || s.length > 96) return false;
  const lower = s.toLowerCase();
  if (GENERIC_STOPWORDS.has(lower)) return false;
  if (/^\d+$/.test(lower)) return false;
  if (/^[0-9a-f]{7,}$/.test(lower)) return false;
  return true;
}

function splitIdentifierParts(ident) {
  const withSpaces = String(ident ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ');
  return withSpaces.split(/\s+/).filter(Boolean);
}

/**
 * Deterministically extract source-repository symbols (package/repo name,
 * HTTP routes, SQL tables & columns, custom env vars, internal hosts, and
 * domain identifiers) without ever failing open on missing/symlinked/empty repos.
 */
export function extractRepoSymbols(repoDir, limits = {}) {
  const maxFiles = limits.maxFiles ?? MAX_REPO_FILES;
  const maxDepth = limits.maxDepth ?? MAX_REPO_DEPTH;
  const maxFileBytes = limits.maxFileBytes ?? MAX_REPO_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_REPO_TOTAL_BYTES;
  if (typeof repoDir !== 'string' || !repoDir.trim()) {
    throw new GskillsError('GSKILLS_LESSON_DENYLIST_MISSING', 'Missing mandatory --repo <project-root> for source-repository symbol extraction.', {
      side: 'none',
      fix: 'Pass --repo <project-root> pointing at the source repository where the lesson originated.',
      context: { reason: 'repo_flag_missing' },
    });
  }

  const absRepo = path.resolve(repoDir);
  let rootSt;
  try {
    rootSt = fs.lstatSync(absRepo);
  } catch (err) {
    throw new GskillsError('GSKILLS_LESSON_DENYLIST_MISSING', 'Source repository for --repo cannot be accessed (' + (err?.code ?? 'ENOENT') + ').', {
      side: 'none',
      fix: 'Pass --repo <project-root> pointing at an existing readable directory.',
      context: { reason: err?.code === 'ENOENT' ? 'repo_missing' : 'repo_unreadable' },
    });
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new GskillsError('GSKILLS_LESSON_DENYLIST_MISSING', 'Source repository for --repo must be a plain non-symlink directory.', {
      side: 'none',
      fix: 'Pass the real directory path (not a symbolic link) to --repo.',
      context: { reason: rootSt.isSymbolicLink() ? 'repo_symlink' : 'repo_not_directory' },
    });
  }

  const symbolMap = new Map();
  const addSymbol = (raw, category, minLen = 4) => {
    const clean = String(raw ?? '').trim();
    if (!clean) return;
    if (category === 'http_route' || category === 'internal_host') {
      if (clean.length < 4 || clean.length > 160) return;
    } else if (!isDistinctiveToken(clean, minLen)) {
      return;
    }
    const key = clean.toLowerCase();
    if (!symbolMap.has(key)) symbolMap.set(key, { raw: clean, categories: new Set() });
    symbolMap.get(key).categories.add(category);
  };

  const addCompoundSymbol = (ident, category) => {
    const clean = String(ident ?? '').trim();
    if (!clean) return;
    const parts = splitIdentifierParts(clean);
    const hasDistinctivePart = parts.some((p) => isDistinctiveToken(p, 5));
    if (isDistinctiveToken(clean, 4) && (parts.length === 1 ? isDistinctiveToken(clean, 5) : hasDistinctivePart)) {
      addSymbol(clean, category, 4);
    }
    for (const part of parts) {
      if (isDistinctiveToken(part, 5)) {
        addSymbol(part, category, 5);
      }
    }
  };

  // Repo directory basename (when distinctive)
  const baseName = path.basename(absRepo);
  if (isDistinctiveToken(baseName, 4) && !/^(?:tmp|temp|case|test|repo|fixture)[-_]/.test(baseName.toLowerCase())) {
    addSymbol(baseName, 'repo_name', 4);
    for (const part of splitIdentifierParts(baseName)) {
      if (isDistinctiveToken(part, 5)) addSymbol(part, 'repo_name', 5);
    }
  }

  const fileFingerprints = [];
  const incompleteReasons = new Set();
  let scannedFiles = 0;
  let scannedBytes = 0;

  const walk = (dir, depth) => {
    if (depth > maxDepth) {
      incompleteReasons.add('repo_depth_exceeded');
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmpPosix(a.name, b.name));
    } catch {
      incompleteReasons.add('repo_dir_unreadable');
      return;
    }
    for (const ent of entries) {
      if (REPO_SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        const ext = path.extname(ent.name).toLowerCase();
        const isEnvFile = ent.name === '.env' || ent.name.startsWith('.env.');
        let targetIsDir = false;
        let targetUnresolvable = false;
        let targetName = '';
        let targetExt = '';
        try {
          const tgtSt = fs.statSync(full);
          targetIsDir = tgtSt.isDirectory();
          if (!targetIsDir) {
            const realTgt = fs.realpathSync(full);
            targetName = path.basename(realTgt);
            targetExt = path.extname(targetName).toLowerCase();
          }
        } catch {
          targetUnresolvable = true;
        }
        const nameEligible = isEnvFile || REPO_TEXT_EXTS.has(ext);
        const targetEligible = targetName === '.env' || targetName.startsWith('.env.') || REPO_TEXT_EXTS.has(targetExt);
        if (targetIsDir || nameEligible || targetEligible || targetUnresolvable) {
          incompleteReasons.add('repo_symlink_entry');
        }
        continue;
      }
      if (ent.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      const isEnvFile = ent.name === '.env' || ent.name.startsWith('.env.');
      if (!isEnvFile && !REPO_TEXT_EXTS.has(ext)) continue;

      if (scannedFiles >= maxFiles) {
        incompleteReasons.add('repo_file_limit_exceeded');
        return;
      }
      const rd = readRegularFileNoFollow(full, maxFileBytes);
      if (!rd.ok) {
        incompleteReasons.add(rd.reason === 'too_large' ? 'repo_file_too_large' : 'repo_file_unreadable');
        continue;
      }
      if (scannedBytes + rd.buf.length > maxTotalBytes) {
        incompleteReasons.add('repo_total_bytes_exceeded');
        return;
      }
      const text = decodeStrictUtf8(rd.buf);
      if (text === null) {
        incompleteReasons.add('repo_file_invalid_utf8');
        continue;
      }

      const rel = path.relative(absRepo, full).split(path.sep).join('/');
      scannedFiles += 1;
      scannedBytes += rd.buf.length;
      fileFingerprints.push(rel + '\0' + sha256Hex(rd.buf));

      // 1. package.json / manifest metadata
      if (ent.name === 'package.json') {
        try {
          const pkg = JSON.parse(text);
          if (typeof pkg?.name === 'string' && pkg.name.trim()) {
            const rawPkg = pkg.name.trim();
            addSymbol(rawPkg, 'repo_name', 4);
            const stripped = rawPkg.replace(/^@/, '');
            for (const seg of stripped.split('/')) {
              if (isDistinctiveToken(seg, 4)) addSymbol(seg, 'repo_name', 4);
              for (const part of splitIdentifierParts(seg)) {
                if (isDistinctiveToken(part, 5)) addSymbol(part, 'repo_name', 5);
              }
            }
          }
        } catch {}
      }

      // 2. .env* keys (names only, never values)
      if (isEnvFile) {
        for (const line of text.split(/\r?\n/)) {
          const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]{3,})\s*=/.exec(line);
          if (m && !GENERIC_ENV_VARS.has(m[1])) addSymbol(m[1], 'env_var', 4);
        }
        continue;
      }

      // 3. Custom env var references in source
      for (const re of [
        /\bprocess\.env\.([A-Z][A-Z0-9_]{3,})\b/g,
        /\bprocess\.env\[['"]([A-Z][A-Z0-9_]{3,})['"]\]/g,
        /\bBun\.env\.([A-Z][A-Z0-9_]{3,})\b/g,
        /\bDeno\.env\.get\(['"]([A-Z][A-Z0-9_]{3,})['"]\)/g,
        /\bos\.(?:environ\.get|getenv)\(['"]([A-Z][A-Z0-9_]{3,})['"]/g,
        /\bos\.environ\[['"]([A-Z][A-Z0-9_]{3,})['"]\]/g,
      ]) {
        let m;
        while ((m = re.exec(text)) !== null) {
          if (!GENERIC_ENV_VARS.has(m[1])) addSymbol(m[1], 'env_var', 4);
        }
      }

      // 4. HTTP route paths (2+ segments)
      const routeRe = /['"`](\/[a-z][a-z0-9._-]*(?:\/[a-z0-9._:-]+)+)['"`?]/gi;
      let rm;
      while ((rm = routeRe.exec(text)) !== null) {
        const route = rm[1];
        const lowerRoute = route.toLowerCase();
        if (SKIP_ROUTE_PREFIXES.some((p) => lowerRoute.startsWith(p))) continue;
        if (MIME_PREFIXES.some((p) => lowerRoute.slice(1).startsWith(p))) continue;
        if (/\.(?:m?js|cjs|ts|tsx|jsx|json|md|txt|sql|css|html|png|svg)$/i.test(lowerRoute)) continue;
        addSymbol(route, 'http_route');
        for (const seg of route.split('/').filter(Boolean)) {
          if (seg.startsWith(':') || /^v\d+$/i.test(seg)) continue;
          if (isDistinctiveToken(seg, 5)) addSymbol(seg, 'http_route', 5);
          for (const part of splitIdentifierParts(seg)) {
            if (isDistinctiveToken(part, 5)) addSymbol(part, 'http_route', 5);
          }
        }
      }

      // 5. Internal/private hostnames & non-public URL hosts
      const privHostRe = /\b([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:internal|local|corp|lan|intranet|private|ts\.net|home\.arpa|svc\.cluster\.local))\b/gi;
      let hm;
      while ((hm = privHostRe.exec(text)) !== null) {
        addSymbol(hm[1].toLowerCase(), 'internal_host');
      }
      const urlRe = /\bhttps?:\/\/([a-z0-9][a-z0-9.-]*\.[a-z]{2,})(?::\d+)?\b/gi;
      let um;
      while ((um = urlRe.exec(text)) !== null) {
        const host = um[1].toLowerCase();
        if (!PUBLIC_DOC_HOSTS.has(host) && !host.endsWith('.example.com') && !host.endsWith('.example.org') && !host.endsWith('.example.net')) {
          addSymbol(host, 'internal_host');
        }
      }

      // 6. SQL tables & columns
      const tblRe = /\b(?:CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?|INSERT\s+(?:OR\s+\w+\s+)?INTO\s+|UPDATE\s+(?:OR\s+\w+\s+)?|DELETE\s+FROM\s+|FROM\s+|JOIN\s+|REFERENCES\s+)["'`\[]?([a-z_][a-z0-9_]{2,})["'`\]]?/gi;
      let tm;
      while ((tm = tblRe.exec(text)) !== null) {
        const tbl = tm[1];
        if (isDistinctiveToken(tbl, 4)) addCompoundSymbol(tbl, 'sql_table');
      }
      const createTableRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`\[]?([a-z_][a-z0-9_]*)["'`\]]?\s*\(([^;]{1,4000})\)/gi;
      let ctm;
      while ((ctm = createTableRe.exec(text)) !== null) {
        if (isDistinctiveToken(ctm[1], 4)) addCompoundSymbol(ctm[1], 'sql_table');
        const body = ctm[2];
        for (const rawLine of body.split(/\r?\n|,/)) {
          const colMatch = /^\s*["'`\[]?([a-z][a-z0-9_]{2,})["'`\]]?\s+(?:TEXT|INTEGER|INT|REAL|BLOB|NUMERIC|BOOLEAN|VARCHAR|UUID|TIMESTAMP|BIGINT|SERIAL|JSONB?)\b/i.exec(rawLine);
          if (colMatch) {
            const col = colMatch[1];
            if (!GENERIC_SQL_COLUMNS.has(col.toLowerCase()) && isDistinctiveToken(col, 4)) {
              addCompoundSymbol(col, 'sql_column');
            }
          }
        }
      }

      // 7. Declared / exported code identifiers and distinctive snake_case / camelCase symbols
      const declRe = /\b(?:export\s+(?:default\s+)?)?(?:async\s+function|function|class|const|let|var|def|fn)\s+([A-Za-z_][A-Za-z0-9_]{3,})\b/g;
      let dm;
      while ((dm = declRe.exec(text)) !== null) {
        addCompoundSymbol(dm[1], 'code_identifier');
      }
      const snakeRe = /\b([a-z][a-z0-9]*_[a-z0-9_]{2,})\b/g;
      let sm;
      while ((sm = snakeRe.exec(text)) !== null) {
        const sym = sm[1];
        if (!GENERIC_SQL_COLUMNS.has(sym.toLowerCase())) addCompoundSymbol(sym, 'code_identifier');
      }
      const camelRe = /\b([a-z]{2,}[A-Z][A-Za-z0-9]{2,})\b/g;
      let cm;
      while ((cm = camelRe.exec(text)) !== null) {
        addCompoundSymbol(cm[1], 'code_identifier');
      }
    }
  };

  walk(absRepo, 0);

  if (incompleteReasons.size > 0) {
    const reasons = [...incompleteReasons].sort(cmpPosix);
    throw new GskillsError(
      'GSKILLS_LESSON_DENYLIST_MISSING',
      'Source repository symbol extraction was incomplete (' + reasons.join(', ') + '); refusing partial denylist.',
      {
        side: 'none',
        fix: 'Pass --repo pointing at a readable source directory within scan limits (no unreadable, oversized, or symlinked eligible source entries) and retry.',
        context: { reasons, scanned_files: scannedFiles },
      },
    );
  }

  if (scannedFiles === 0) {
    throw new GskillsError('GSKILLS_LESSON_DENYLIST_MISSING', 'Source repository for --repo contains 0 readable source/config files.', {
      side: 'none',
      fix: 'Pass --repo <project-root> pointing at a non-empty source repository.',
      context: { reason: 'repo_empty' },
    });
  }

  const originDigest = sha256Hex('gskills-lesson-origin/v1\n' + fileFingerprints.sort(cmpPosix).join('\n'));
  const symbols = [...symbolMap.entries()]
    .map(([key, info]) => ({
      key,
      raw: info.raw,
      categories: [...info.categories].sort(cmpPosix),
      isPathLike: info.raw.includes('/') || info.raw.includes('.'),
    }))
    .sort((a, b) => b.key.length - a.key.length || cmpPosix(a.key, b.key));

  return {
    scannedFiles,
    originDigest,
    symbols,
  };
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lineMatchesSymbol(rawLine, lowerLine, sym) {
  if (!lowerLine.includes(sym.key)) return false;
  if (sym.isPathLike) {
    const escaped = escapeRegExp(sym.key);
    return new RegExp('(?<![a-z0-9])' + escaped + '(?![a-z0-9])', 'i').test(lowerLine);
  }
  const escaped = escapeRegExp(sym.key);
  // 1. Word / hyphen / underscore boundary match (case-insensitive)
  if (new RegExp('(?:^|[^a-z0-9])' + escaped + '(?=$|[^a-z0-9])', 'i').test(lowerLine)) return true;
  if (new RegExp('(?:^|[_-])' + escaped + '(?=$|[_-])', 'i').test(lowerLine)) return true;
  // 2. CamelCase / PascalCase / underscore compound boundary match (case-aware to prevent unrelated word prefix/suffix collisions)
  const lowerEsc = escapeRegExp(sym.key);
  const capEsc = escapeRegExp(sym.key[0].toUpperCase() + sym.key.slice(1));
  const upperEsc = escapeRegExp(sym.key.toUpperCase());
  const rawEsc = escapeRegExp(sym.raw);
  const forms = [...new Set([lowerEsc, capEsc, upperEsc, rawEsc])].join('|');
  // Preceded by lowercase/digit/acronym and starts with Uppercase: myStripe, myStripeId, WALBilling
  if (new RegExp('(?:[a-z0-9]|[A-Z]{2,})(?:' + capEsc + '|' + upperEsc + ')(?=$|[^a-z])').test(rawLine)) return true;
  // Preceded by underscore/hyphen or start of identifier, followed by Uppercase/digit/underscore/end: stripeEventId, billingV2, _stripe, my_stripeEventId
  if (new RegExp('(?:^|[^A-Za-z0-9]|_)(?:' + forms + ')(?=$|[^A-Za-z0-9]|[A-Z0-9_])').test(rawLine)) return true;
  return false;
}

/**
 * Scan text against extracted source-repository symbols.
 * Never returns or echoes raw matched symbol strings in findings.
 */
export function findRepoSymbolLeaks(text, symbols, { file = null } = {}) {
  if (!Array.isArray(symbols) || symbols.length === 0) return [];
  const norm = normalizeForScan(text);
  const lines = norm.split(/\r?\n/);
  const findings = [];
  const seen = new Set();

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (!rawLine) continue;
    const lowerLine = rawLine.toLowerCase();
    for (const sym of symbols) {
      if (!lineMatchesSymbol(rawLine, lowerLine, sym)) continue;
      const cat = sym.categories[0] ?? 'source';
      const dedupeKey = (i + 1) + ':' + cat;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        findings.push({
          ...(file ? { file } : {}),
          line: i + 1,
          kind: 'repo-symbol:' + cat,
          label: 'a source-repository ' + cat.replace(/_/g, ' ') + ' identifier',
        });
      }
    }
  }
  return findings;
}

/**
 * Load an explicit --denylist <file> fail-closed: must exist, be a non-symlink
 * regular file with mode 0600 (no group/other bits), <= 256 KiB, valid UTF-8.
 */
export function loadExplicitDenylist(filePath) {
  const absPath = path.resolve(filePath);
  const parentDir = path.dirname(absPath);
  try {
    const pSt = fs.lstatSync(parentDir);
    if (pSt.isSymbolicLink() || !pSt.isDirectory()) {
      return { ok: false, missing: false, reason: 'denylist_symlink', path: parentDir, terms: [] };
    }
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: false, missing: true, reason: 'denylist_missing', path: absPath, terms: [] };
    }
    return { ok: false, missing: false, reason: 'denylist_unreadable', path: parentDir, terms: [] };
  }

  let st;
  try {
    st = fs.lstatSync(absPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: false, missing: true, reason: 'denylist_missing', path: absPath, terms: [] };
    }
    return { ok: false, missing: false, reason: 'denylist_unreadable', path: absPath, terms: [] };
  }
  if (st.isSymbolicLink()) return { ok: false, missing: false, reason: 'denylist_symlink', path: absPath, terms: [] };
  if (!st.isFile()) return { ok: false, missing: false, reason: 'denylist_not_regular_file', path: absPath, terms: [] };
  if ((st.mode & 0o077) !== 0) {
    return { ok: false, missing: false, reason: 'denylist_permissions', mode: st.mode & 0o777, path: absPath, terms: [] };
  }

  const rd = readRegularFileNoFollow(absPath, MAX_DENYLIST_BYTES);
  if (!rd.ok) {
    const reason = rd.reason === 'symlink'
      ? 'denylist_symlink'
      : rd.reason === 'too_large'
        ? 'denylist_too_large'
        : rd.reason === 'not_regular_file'
          ? 'denylist_not_regular_file'
          : 'denylist_unreadable';
    return { ok: false, missing: false, reason, path: absPath, terms: [] };
  }
  if ((rd.mode & 0o077) !== 0) {
    return { ok: false, missing: false, reason: 'denylist_permissions', mode: rd.mode, path: absPath, terms: [] };
  }
  const raw = decodeStrictUtf8(rd.buf);
  if (raw === null) {
    return { ok: false, missing: false, reason: 'denylist_unreadable', path: absPath, terms: [] };
  }
  const terms = raw
    .split(/\r\n|\r|\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  return { ok: true, missing: false, path: absPath, terms };
}

/**
 * Compute deterministic canonical SHA-256 over a lesson content map
 * (excluding provenance.json so provenance.json can pin content_sha256).
 */
export function computeCanonicalLessonDigest(filesMap) {
  const hash = createHash('sha256');
  hash.update('gskills-lesson-tree/v1\n', 'utf8');
  const keys = Object.keys(filesMap).filter((k) => k !== 'provenance.json').sort(cmpPosix);
  for (const rel of keys) {
    const entry = filesMap[rel];
    const buf = Buffer.isBuffer(entry)
      ? entry
      : Buffer.isBuffer(entry?.buf)
        ? entry.buf
        : Buffer.from(String(entry?.text ?? entry), 'utf8');
    hash.update(rel + '\0' + String(buf.length) + '\0', 'utf8');
    hash.update(buf);
    hash.update('\n', 'utf8');
  }
  return hash.digest('hex');
}

function readCandidateLessonSnapshot(lessonDir) {
  if (typeof lessonDir !== 'string' || !lessonDir.trim()) {
    throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Missing lesson directory path.', {
      side: 'none',
      fix: 'Pass a lesson folder containing SKILL.md to "gskills lesson vet <dir> --repo <project-root> ...".',
    });
  }
  const absDir = path.resolve(lessonDir);
  let rootSt;
  try {
    rootSt = fs.lstatSync(absDir);
  } catch (err) {
    throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Lesson directory cannot be accessed (' + (err?.code ?? 'ENOENT') + ').', {
      side: 'none',
      fix: 'Verify the lesson folder exists and is a readable non-symlink directory.',
      context: { reason: err?.code === 'ENOENT' ? 'lesson_dir_missing' : 'lesson_dir_unreadable' },
    });
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Lesson directory must be a plain non-symlink directory.', {
      side: 'none',
      fix: 'Replace symbolic link with a regular lesson directory and retry.',
      context: { reason: rootSt.isSymbolicLink() ? 'lesson_dir_symlink' : 'lesson_dir_not_directory' },
    });
  }

  const files = Object.create(null);
  let fileCount = 0;
  let totalBytes = 0;

  const walk = (dir, depth) => {
    if (depth > MAX_LESSON_DEPTH) {
      throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Lesson directory exceeds maximum nesting depth (' + MAX_LESSON_DEPTH + ').', {
        side: 'none',
        fix: 'Flatten nested directories inside the lesson folder and retry.',
      });
    }
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmpPosix(a.name, b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.')) {
        throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Hidden files or directories (such as dotfiles or .git) are refused inside a vetted lesson folder.', {
          side: 'none',
          fix: 'Remove hidden files/directories from the lesson folder and retry.',
        });
      }
      const full = path.join(dir, ent.name);
      const rel = path.relative(absDir, full).split(path.sep).join('/');
      if (ent.isSymbolicLink()) {
        throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Symbolic links are refused inside a vetted lesson folder.', {
          side: 'none',
          fix: 'Remove all symbolic links from the lesson folder and retry.',
          context: { reason: 'lesson_symlink' },
        });
      }
      if (ent.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!ent.isFile()) {
        throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Special non-regular files are refused inside a vetted lesson folder.', {
          side: 'none',
          fix: 'Keep only regular UTF-8 text files inside the lesson folder.',
          context: { reason: 'lesson_special_file' },
        });
      }
      fileCount += 1;
      if (fileCount > MAX_LESSON_FILES) {
        throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Lesson folder exceeds maximum file count (' + MAX_LESSON_FILES + ').', {
          side: 'none',
          fix: 'Trim the lesson folder to <= ' + MAX_LESSON_FILES + ' regular UTF-8 files and retry.',
        });
      }
      const rd = readRegularFileNoFollow(full, MAX_LESSON_FILE_BYTES);
      if (!rd.ok) {
        throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Refused lesson file (' + rd.reason + ').', {
          side: 'none',
          fix: 'Ensure every lesson file is a regular non-symlink UTF-8 file <= ' + (MAX_LESSON_FILE_BYTES / 1024) + ' KiB.',
          context: { reason: rd.reason },
        });
      }
      totalBytes += rd.buf.length;
      if (totalBytes > MAX_LESSON_TOTAL_BYTES) {
        throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Lesson folder exceeds total size cap (' + (MAX_LESSON_TOTAL_BYTES / 1024) + ' KiB).', {
          side: 'none',
          fix: 'Keep the total lesson folder size <= ' + (MAX_LESSON_TOTAL_BYTES / 1024) + ' KiB and retry.',
        });
      }
      const text = decodeStrictUtf8(rd.buf);
      if (text === null) {
        throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Binary or non-UTF-8 files are refused inside a vetted lesson folder.', {
          side: 'none',
          fix: 'Remove binary files and save all lesson files as plain UTF-8.',
          context: { reason: 'lesson_binary_or_invalid_utf8' },
        });
      }
      files[rel] = { buf: rd.buf, text, sha256: sha256Hex(rd.buf) };
    }
  };

  walk(absDir, 0);

  if (!Object.hasOwn(files, 'SKILL.md') || !files['SKILL.md'].text.trim()) {
    throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Lesson folder is missing a non-empty regular SKILL.md entrypoint.', {
      side: 'none',
      fix: 'Add a valid SKILL.md with frontmatter name and description, then retry.',
    });
  }
  return { absDir, files };
}

function stageBundleAtomically(gskillsHome, lessonId, rev, contentFiles, provenanceText) {
  const stagedRootTarget = path.join(gskillsHome, STAGED_LESSONS_REL);
  assertNoSymlinkSegments(gskillsHome, stagedRootTarget, {
    makeError: (info) => new GskillsError('GSKILLS_LESSON_BUNDLE_WRITE_FAILED', 'Refused symbolic link while preparing staged lessons directory.', {
      side: 'none',
      fix: 'Replace symbolic link at ' + shellQuote(info?.path ?? stagedRootTarget) + ' with a plain user-owned directory and retry.',
      context: { reason: info?.reason === 'escape' ? 'staged_dir_escape' : 'staged_dir_symlink' },
    }),
  });

  // Allow symlinked dotfiles GSKILLS_HOME (assertNoSymlinkSegments already refuses dangling root symlinks and all symlinks below it),
  // but refuse non-directory GSKILLS_HOME.
  try {
    const hSt = fs.statSync(gskillsHome);
    if (!hSt.isDirectory()) {
      throw new GskillsError('GSKILLS_LESSON_BUNDLE_WRITE_FAILED', 'GSKILLS_HOME must be a directory.', {
        side: 'none',
        fix: 'Ensure ' + shellQuote(gskillsHome) + ' is a directory and retry.',
        context: { reason: 'gskills_home_invalid' },
      });
    }
  } catch (err) {
    if (err instanceof GskillsError) throw err;
    if (err?.code !== 'ENOENT') {
      throw new GskillsError('GSKILLS_LESSON_BUNDLE_WRITE_FAILED', 'Cannot inspect GSKILLS_HOME (' + (err?.code ?? 'EIO') + ').', {
        side: 'none',
        fix: 'Check permissions on ' + shellQuote(gskillsHome) + ' and retry.',
      });
    }
  }

  const lessonsDir = path.join(gskillsHome, 'lessons');
  const stagedRoot = path.join(gskillsHome, STAGED_LESSONS_REL);
  try {
    fs.mkdirSync(gskillsHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(lessonsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(stagedRoot, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(lessonsDir, 0o700); } catch {}
    try { fs.chmodSync(stagedRoot, 0o700); } catch {}
  } catch (err) {
    throw new GskillsError('GSKILLS_LESSON_BUNDLE_WRITE_FAILED', 'Could not create staged lessons directory under ~/.gskills/lessons/staged.', {
      side: 'none',
      cause: err,
      fix: 'Verify write permissions on ' + shellQuote(gskillsHome) + ' and retry.',
    });
  }

  // Re-verify stagedRoot after mkdir (race-safe)
  const srSt = fs.lstatSync(stagedRoot);
  if (srSt.isSymbolicLink() || !srSt.isDirectory()) {
    throw new GskillsError('GSKILLS_LESSON_BUNDLE_WRITE_FAILED', 'Staged lessons directory is not a plain directory.', {
      side: 'none',
      fix: 'Replace symbolic link at ' + shellQuote(stagedRoot) + ' with a plain directory and retry.',
    });
  }

  const destName = lessonId + '-' + rev;
  const destDir = path.join(stagedRoot, destName);
  const tmpDir = path.join(stagedRoot, '.tmp-' + destName + '-' + randomBytes(6).toString('hex'));
  let backupDir = null;

  try {
    fs.mkdirSync(tmpDir, { mode: 0o700 });
    const sortedKeys = Object.keys(contentFiles).filter((k) => k !== 'provenance.json').sort(cmpPosix);
    for (const rel of sortedKeys) {
      const target = path.join(tmpDir, rel);
      const parent = path.dirname(target);
      if (parent !== tmpDir) fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, contentFiles[rel].buf, { flag: 'wx', mode: 0o600 });
      try { fs.chmodSync(target, 0o600); } catch {}
    }
    const provTarget = path.join(tmpDir, 'provenance.json');
    fs.writeFileSync(provTarget, provenanceText, { flag: 'wx', mode: 0o600 });
    try { fs.chmodSync(provTarget, 0o600); } catch {}

    // Check existing destination
    let destExists = false;
    try {
      const dSt = fs.lstatSync(destDir);
      if (dSt.isSymbolicLink() || !dSt.isDirectory()) {
        throw new GskillsError('GSKILLS_LESSON_BUNDLE_WRITE_FAILED', 'Existing staged destination is a symbolic link or non-directory.', {
          side: 'none',
          fix: 'Remove ' + shellQuote(destDir) + ' and retry.',
        });
      }
      destExists = true;
    } catch (err) {
      if (err instanceof GskillsError) throw err;
      if (err?.code !== 'ENOENT') throw err;
    }

    if (destExists) {
      backupDir = path.join(stagedRoot, '.bak-' + destName + '-' + randomBytes(6).toString('hex'));
      fs.renameSync(destDir, backupDir);
      try {
        fs.renameSync(tmpDir, destDir);
      } catch (swapErr) {
        try { fs.renameSync(backupDir, destDir); } catch {}
        throw swapErr;
      }
      try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
    } else {
      fs.renameSync(tmpDir, destDir);
    }

    return destDir;
  } catch (err) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    if (err instanceof GskillsError) throw err;
    throw new GskillsError('GSKILLS_LESSON_BUNDLE_WRITE_FAILED', 'Failed to atomically stage lesson bundle under ~/.gskills/lessons/staged.', {
      side: 'none',
      cause: err,
      fix: 'Check permissions and free disk space on ' + shellQuote(stagedRoot) + ', then retry.',
    });
  }
}

function todayUtcDate(nowUtc = new Date()) {
  const d = nowUtc instanceof Date ? nowUtc : new Date(nowUtc);
  return [
    String(d.getUTCFullYear()).padStart(4, '0'),
    String(d.getUTCMonth() + 1).padStart(2, '0'),
    String(d.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

function splitListArg(values) {
  const out = [];
  for (const raw of values) {
    for (const part of String(raw ?? '').split(',')) {
      const t = part.trim();
      if (t) out.push(t);
    }
  }
  return [...new Set(out)];
}

/**
 * Core offline vetting pipeline for a clean-room lesson directory.
 */
export function vetLessonDir(lessonDir, options = {}) {
  const {
    repoDir,
    visibility,
    allowTenants = [],
    allowRepos = [],
    requires = [],
    incompatibleWhen = [],
    invariant = null,
    counterexample = null,
    doNotUseWhen = [],
    vettedBy = null,
    sourceReceiptSha256 = null,
    denylistPath = null,
    dryRun = false,
    gskillsHome = gskillsPaths(process.env).gskills,
    nowUtc = new Date(),
  } = options;

  // 1. Fail-closed source-repo symbol extraction (NEVER fails open!)
  const repoScan = extractRepoSymbols(repoDir);

  // 2. Auto-load global 0600 ~/.gskills/private/redaction-terms.txt (+ optional explicit --denylist)
  const globalDeny = loadRedactionDenylist(gskillsHome);
  if (!globalDeny.ok) {
    const fix = globalDeny.reason === 'denylist_permissions'
      ? 'chmod 600 ' + shellQuote(globalDeny.path)
      : globalDeny.reason === 'denylist_symlink'
        ? 'Replace symbolic link at ' + shellQuote(globalDeny.path) + ' with a plain 0600 file/0700 directory (or remove it) and retry.'
        : 'Check permissions and size of ' + shellQuote(globalDeny.path) + ' (<= 256 KiB, regular 0600 UTF-8 file) and retry.';
    throw new GskillsError('GSKILLS_LESSON_PRIVACY_BLOCKED', 'Refused to load private redaction denylist (' + globalDeny.reason + ').', {
      side: 'none',
      fix,
      context: { reason: globalDeny.reason, path: globalDeny.path },
    });
  }

  let explicitTerms = [];
  if (denylistPath !== null && denylistPath !== undefined) {
    if (!String(denylistPath).trim()) {
      throw new GskillsError('GSKILLS_LESSON_DENYLIST_MISSING', 'Configured --denylist path must not be empty.', {
        side: 'none',
        fix: 'Pass a valid 0600 file path to --denylist or omit the flag.',
        context: { reason: 'denylist_empty_path' },
      });
    }
    const exp = loadExplicitDenylist(String(denylistPath));
    if (!exp.ok) {
      if (exp.missing) {
        throw new GskillsError('GSKILLS_LESSON_DENYLIST_MISSING', 'Configured --denylist file does not exist.', {
          side: 'none',
          fix: 'Create a regular 0600 UTF-8 denylist file at the requested path or omit --denylist.',
          context: { reason: exp.reason },
        });
      }
      const fix = exp.reason === 'denylist_permissions'
        ? 'chmod 600 ' + shellQuote(exp.path)
        : 'Ensure --denylist points at a regular non-symlink 0600 UTF-8 file (<= 256 KiB) and retry.';
      throw new GskillsError('GSKILLS_LESSON_PRIVACY_BLOCKED', 'Refused to load explicit --denylist file (' + exp.reason + ').', {
        side: 'none',
        fix,
        context: { reason: exp.reason },
      });
    }
    explicitTerms = exp.terms;
  }

  const denylist = [...globalDeny.terms, ...explicitTerms];
  const denylistNormalized = normalizeDenylist(denylist);

  // 3. Single-snapshot bounded read of candidate lesson folder (zero TOCTOU)
  const snap = readCandidateLessonSnapshot(lessonDir);

  // Parse optional existing provenance.json seed (without skipping privacy/symbol scans!)
  let seedProv = null;
  if (Object.hasOwn(snap.files, 'provenance.json')) {
    try {
      seedProv = JSON.parse(snap.files['provenance.json'].text);
    } catch {
      throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Existing provenance.json inside lesson folder is not valid JSON.', {
        side: 'none',
        fix: 'Fix JSON syntax in provenance.json or remove it and pass metadata via CLI flags.',
      });
    }
  }
  const seedLesson = seedProv && typeof seedProv === 'object' && seedProv.lesson && typeof seedProv.lesson === 'object'
    ? seedProv.lesson
    : null;

  // 4. Deterministic filename redaction map ([redacted-file-#N]) — masks BOTH firewall and Repo-A symbol hits!
  const redactedFileMap = new Map();
  let redactedFileCounter = 0;
  const privacyFindings = [];
  const maskFile = (rel) => {
    if (!rel) return '<unknown>';
    return redactedFileMap.get(rel) ?? rel;
  };
  const allRelPaths = Object.keys(snap.files).sort(cmpPosix);
  for (const rel of allRelPaths) {
    const fnFirewall = scanProposalFilename(rel, { denylist, denylistNormalized });
    const fnRepo = findRepoSymbolLeaks(rel, repoScan.symbols);
    if (!fnFirewall.ok || fnRepo.length > 0) {
      const alias = '[redacted-file-#' + (++redactedFileCounter) + ']';
      redactedFileMap.set(rel, alias);
      for (const h of fnFirewall.findings) {
        privacyFindings.push({ file: alias, line: 0, kind: h.kind, label: h.label });
      }
      for (const h of fnRepo) {
        privacyFindings.push({ file: alias, line: 0, kind: h.kind, label: h.label });
      }
    }
  }

  // 5. Gate 1 — Outbound privacy firewall + Repo-A symbol scan over ALL candidate files (raw bytes + UTF-8)
  for (const rel of allRelPaths) {
    const displayFile = maskFile(rel);
    const entry = snap.files[rel];
    const byteScan = scanProposalBytes(displayFile, entry.buf, { denylist, denylistNormalized });
    if (!byteScan.ok) {
      for (const h of byteScan.findings) {
        privacyFindings.push({ file: displayFile, line: h.line, kind: h.kind, label: h.label });
      }
    }
    const repoHits = findRepoSymbolLeaks(entry.text, repoScan.symbols, { file: displayFile });
    for (const h of repoHits) privacyFindings.push(h);
  }

  // Resolve metadata values (CLI flags override optional seed provenance.json)
  const fm = extractFrontmatter(snap.files['SKILL.md'].text);
  const fmData = fm.data && typeof fm.data === 'object' ? fm.data : Object.create(null);
  const lessonId = typeof fmData.name === 'string' ? fmData.name.trim() : '';
  const effVisibility = visibility ?? seedLesson?.access_scope?.visibility ?? null;
  const effTenants = allowTenants.length > 0
    ? splitListArg(allowTenants)
    : Array.isArray(seedLesson?.access_scope?.allowed_tenants)
      ? [...seedLesson.access_scope.allowed_tenants]
      : [];
  const effRepos = allowRepos.length > 0
    ? splitListArg(allowRepos)
    : Array.isArray(seedLesson?.access_scope?.allowed_repos)
      ? [...seedLesson.access_scope.allowed_repos]
      : [];
  const effRequires = requires.length > 0
    ? splitListArg(requires)
    : Array.isArray(seedLesson?.compatibility?.requires)
      ? [...seedLesson.compatibility.requires]
      : [];
  const effIncompatible = incompatibleWhen.length > 0
    ? splitListArg(incompatibleWhen)
    : Array.isArray(seedLesson?.compatibility?.incompatible_when)
      ? [...seedLesson.compatibility.incompatible_when]
      : [];
  const effInvariant = invariant ?? seedLesson?.invariant ?? '';
  const effCounterexample = counterexample ?? seedLesson?.counterexample ?? '';
  const effDoNotUseWhen = doNotUseWhen.length > 0
    ? doNotUseWhen.map((s) => String(s).trim()).filter(Boolean)
    : Array.isArray(seedProv?.do_not_use_when)
      ? [...seedProv.do_not_use_when]
      : [];
  const effVettedBy = vettedBy ?? seedLesson?.vetted_by ?? 'human';
  const effReceiptSha = sourceReceiptSha256 ?? seedLesson?.source_receipt_sha256 ?? null;

  // Scan ALL metadata fields through firewall + Repo-A symbol scanner too (zero bypass via CLI flags!)
  const metaFieldsToScan = [
    ['<lesson_id>', lessonId],
    ['<vetted_by>', effVettedBy],
    ['<invariant>', effInvariant],
    ['<counterexample>', effCounterexample],
    ...effDoNotUseWhen.map((v, i) => ['<do_not_use_when[' + i + ']>', v]),
    ...effRequires.map((v, i) => ['<requires[' + i + ']>', v]),
    ...effIncompatible.map((v, i) => ['<incompatible_when[' + i + ']>', v]),
    ...effTenants.map((v, i) => ['<allow_tenant[' + i + ']>', v]),
    ...effRepos.map((v, i) => ['<allow_repo[' + i + ']>', v]),
  ];
  for (const [labelName, val] of metaFieldsToScan) {
    if (typeof val !== 'string' || !val) continue;
    const fwRes = scanProposalText(val, { denylist, denylistNormalized, file: labelName, stripLeadingBom: false });
    if (!fwRes.ok) {
      for (const h of fwRes.findings) privacyFindings.push({ file: labelName, line: h.line, kind: h.kind, label: h.label });
    }
    const symRes = findRepoSymbolLeaks(val, repoScan.symbols, { file: labelName });
    for (const h of symRes) privacyFindings.push(h);
  }

  if (privacyFindings.length > 0) {
    const kinds = [...new Set(privacyFindings.map((f) => f.kind))].sort(cmpPosix);
    throw new GskillsError(
      'GSKILLS_LESSON_PRIVACY_BLOCKED',
      'Lesson vetting blocked ' + privacyFindings.length + ' privacy or source-repo symbol finding(s) (' + kinds.join(', ') + ').',
      {
        side: 'none',
        fix: 'Remove or generalize the flagged source-repository identifiers, filenames, or sensitive material and retry.',
        context: {
          finding_count: privacyFindings.length,
          findings: privacyFindings.slice(0, 25),
        },
      },
    );
  }

  // 6. Gate 2 — Frontmatter, lib/boundary-lint.mjs, and additive provenance.v1 lesson schema
  const schemaErrors = [];
  if (!isValidLessonId(lessonId)) {
    schemaErrors.push({
      field: 'SKILL.md:name',
      message: 'SKILL.md frontmatter name must be a valid lowercase slug (^[a-z0-9][a-z0-9-]{0,63}$)',
    });
  }
  if (typeof fmData.description !== 'string' || !fmData.description.trim()) {
    schemaErrors.push({
      field: 'SKILL.md:description',
      message: 'SKILL.md frontmatter requires a non-empty single-line description',
    });
  }

  const boundaryFindings = lintSkillBoundaries(snap.files['SKILL.md'].text, {
    surface: 'ci',
    slug: lessonId || 'lesson',
  });
  for (const bf of boundaryFindings) {
    if (bf.severity === 'error' || bf.code === BOUNDARY_LINT_CODES.MECE_CATCHALL) {
      schemaErrors.push({
        field: 'SKILL.md:' + bf.rule,
        code: bf.code,
        line: bf.line,
        message: bf.message,
      });
    }
  }

  const contentSha256 = computeCanonicalLessonDigest(snap.files);
  const rev = contentSha256.slice(0, 8);
  const vettedAt = todayUtcDate(nowUtc);

  const provenance = {
    $schema: PROVENANCE_SCHEMA_URL,
    schema_version: 1,
    authored_by: effVettedBy,
    updated_at: vettedAt,
    ...(effDoNotUseWhen.length > 0 ? { do_not_use_when: effDoNotUseWhen } : {}),
    lesson: {
      lesson_id: lessonId,
      content_sha256: contentSha256,
      origin_digest: repoScan.originDigest,
      vetted_by: effVettedBy,
      vetted_at: vettedAt,
      ...(effReceiptSha !== null ? { source_receipt_sha256: effReceiptSha } : {}),
      invariant: effInvariant,
      counterexample: effCounterexample,
      compatibility: {
        requires: effRequires,
        ...(effIncompatible.length > 0 ? { incompatible_when: effIncompatible } : {}),
      },
      access_scope: {
        visibility: effVisibility,
        ...(effTenants.length > 0 ? { allowed_tenants: effTenants } : {}),
        ...(effRepos.length > 0 ? { allowed_repos: effRepos } : {}),
      },
    },
  };

  if (effDoNotUseWhen.length > 16) {
    schemaErrors.push({
      field: 'do_not_use_when',
      message: 'do_not_use_when must contain at most 16 entries (got ' + effDoNotUseWhen.length + ')',
    });
  } else if (effDoNotUseWhen.length > 0) {
    const rawWhen = fmData.when_to_use ?? fmData['when-to-use'];
    const normWhen = typeof rawWhen === 'string' && rawWhen.trim() ? rawWhen.trim().replace(/\s+/g, ' ').toLowerCase() : null;
    const seenDnu = new Set();
    for (let i = 0; i < effDoNotUseWhen.length; i++) {
      const item = effDoNotUseWhen[i];
      if (/[\r\n\x00-\x1f\x7f-\x9f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/.test(item)) {
        schemaErrors.push({ field: 'do_not_use_when[' + i + ']', message: 'do_not_use_when[' + i + '] must be a single-line string without control or bidi characters' });
        continue;
      }
      if (item.length < 8 || item.length > 240) {
        schemaErrors.push({ field: 'do_not_use_when[' + i + ']', message: 'do_not_use_when[' + i + '] length must be 8-240 characters' });
      }
      const normItem = item.replace(/\s+/g, ' ').toLowerCase();
      if (seenDnu.has(normItem)) {
        schemaErrors.push({ field: 'do_not_use_when[' + i + ']', message: 'do_not_use_when[' + i + '] duplicates an earlier entry' });
      }
      seenDnu.add(normItem);
      if (normWhen && normItem === normWhen) {
        schemaErrors.push({ field: 'do_not_use_when[' + i + ']', message: 'do_not_use_when[' + i + '] overlaps SKILL.md when_to_use' });
      }
    }
  }

  const lessonValidation = validateLessonBlock(provenance.lesson, {
    expectedSlug: lessonId || null,
    expectedContentSha256: contentSha256,
    nowUtc,
  });
  if (!lessonValidation.ok) {
    for (const e of lessonValidation.errors) {
      schemaErrors.push({ field: e.field, code: e.code, message: e.message });
    }
  }

  if (schemaErrors.length > 0) {
    throw new GskillsError(
      'GSKILLS_LESSON_SCHEMA_INVALID',
      'Lesson failed frontmatter, boundary lint, or provenance.v1 schema validation (' + schemaErrors.length + ' error(s)).',
      {
        side: 'none',
        fix: 'Fix the flagged SKILL.md frontmatter/boundary issues or pass valid --visibility, --allow-tenant, --requires, --invariant, and --counterexample flags.',
        context: {
          error_count: schemaErrors.length,
          errors: schemaErrors.slice(0, 20),
        },
      },
    );
  }

  // Final defense-in-depth scan over rendered provenance.json:
  // Scan all user/metadata leaf values against both denylist and repo symbols without
  // misclassifying trusted generated schema keys (e.g. content_sha256, origin_digest) as repo leaks,
  // and scan the serialized JSON text for secrets, private URLs, hidden Unicode, or digest spoofs.
  const provenanceText = JSON.stringify(provenance, null, 2) + '\n';
  const sidecarHits = [];
  const sidecarStructFw = scanProposalText(provenanceText, {
    denylist: [],
    denylistNormalized: [],
    file: 'provenance.json',
    stripLeadingBom: false,
  });
  if (!sidecarStructFw.ok) {
    for (const h of sidecarStructFw.findings) {
      sidecarHits.push({ file: 'provenance.json', line: h.line, kind: h.kind, label: h.label });
    }
  }
  const sidecarLeafValues = [
    ['provenance.json:authored_by', provenance.authored_by],
    ...(provenance.do_not_use_when ?? []).map((v, i) => ['provenance.json:do_not_use_when[' + i + ']', v]),
    ['provenance.json:lesson.lesson_id', provenance.lesson.lesson_id],
    ['provenance.json:lesson.vetted_by', provenance.lesson.vetted_by],
    ['provenance.json:lesson.invariant', provenance.lesson.invariant],
    ['provenance.json:lesson.counterexample', provenance.lesson.counterexample],
    ...(provenance.lesson.compatibility.requires ?? []).map((v, i) => ['provenance.json:lesson.compatibility.requires[' + i + ']', v]),
    ...(provenance.lesson.compatibility.incompatible_when ?? []).map((v, i) => ['provenance.json:lesson.compatibility.incompatible_when[' + i + ']', v]),
    ...(provenance.lesson.access_scope.allowed_tenants ?? []).map((v, i) => ['provenance.json:lesson.access_scope.allowed_tenants[' + i + ']', v]),
    ...(provenance.lesson.access_scope.allowed_repos ?? []).map((v, i) => ['provenance.json:lesson.access_scope.allowed_repos[' + i + ']', v]),
  ];
  for (const [labelName, val] of sidecarLeafValues) {
    if (typeof val !== 'string' || !val) continue;
    const fw = scanProposalText(val, { denylist, denylistNormalized, file: labelName, stripLeadingBom: false });
    if (!fw.ok) {
      for (const h of fw.findings) sidecarHits.push({ file: labelName, line: h.line, kind: h.kind, label: h.label });
    }
    const sym = findRepoSymbolLeaks(val, repoScan.symbols, { file: labelName });
    for (const h of sym) sidecarHits.push({ file: labelName, line: h.line, kind: h.kind, label: h.label });
  }
  if (sidecarHits.length > 0) {
    throw new GskillsError('GSKILLS_LESSON_PRIVACY_BLOCKED', 'Final provenance.json sidecar scan blocked restricted content.', {
      side: 'none',
      fix: 'Remove source-repository identifiers or sensitive data from lesson metadata and retry.',
      context: { finding_count: sidecarHits.length, findings: sidecarHits.slice(0, 20) },
    });
  }

  // 7. Gate 3 — Offline Layer-1 safety-diff audit over the complete lesson content tree
  const contentTextMap = Object.create(null);
  for (const rel of allRelPaths) {
    if (rel === 'provenance.json') continue;
    contentTextMap[rel] = snap.files[rel].text;
  }
  let layer1;
  try {
    layer1 = auditLayer1(Object.create(null), contentTextMap);
  } catch (err) {
    if (err instanceof GateError || err?.name === 'GateError') {
      throw new GskillsError('GSKILLS_LESSON_SCHEMA_INVALID', 'Offline Layer-1 safety check rejected lesson tree.', {
        side: 'none',
        cause: err,
        fix: 'Verify all lesson files are valid regular UTF-8 text within limits and retry.',
      });
    }
    throw err;
  }
  const mappedLayer1 = (layer1?.findings ?? []).map((f) => ({
    rule: f.rule,
    category: f.category,
    kind: f.kind,
    file: maskFile(f.file),
    lines: Array.isArray(f.lines) ? f.lines : [],
  }));
  const hardPrivacyLayer1 = mappedLayer1.filter((f) => f.category === 'hidden_instruction' || f.rule === 'exfiltration/secret_added');
  if (hardPrivacyLayer1.length > 0) {
    throw new GskillsError(
      'GSKILLS_LESSON_PRIVACY_BLOCKED',
      'Offline Layer-1 gate blocked restricted content (' + [...new Set(hardPrivacyLayer1.map((f) => f.rule))].join(', ') + ').',
      {
        side: 'none',
        fix: 'Remove hidden instructions or secrets from the lesson bundle and retry.',
        context: { findings: hardPrivacyLayer1 },
      },
    );
  }
  if (mappedLayer1.length > 0) {
    throw new GskillsError(
      'GSKILLS_LESSON_SAFETY_BLOCKED',
      'Offline Layer-1 safety audit blocked lesson bundle (' + [...new Set(mappedLayer1.map((f) => f.rule))].join(', ') + ').',
      {
        side: 'none',
        fix: 'Remove the flagged script capabilities, outbound hosts, or unsafe patterns from the lesson bundle and retry.',
        context: { findings: mappedLayer1 },
      },
    );
  }

  // 8. Inert staging under ~/.gskills/lessons/staged/<lesson_id>-<sha8>/ (or 0-byte --dry-run)
  const contentRelFiles = allRelPaths.filter((k) => k !== 'provenance.json');
  if (dryRun) {
    return {
      ok: true,
      status: 'dry_run',
      staged: false,
      shared: false,
      lesson_id: lessonId,
      rev,
      content_sha256: contentSha256,
      origin_digest: repoScan.originDigest,
      visibility: effVisibility,
      allowed_tenants: effTenants,
      allowed_repos: effRepos,
      staged_dir: null,
      files: [...contentRelFiles, 'provenance.json'].sort(cmpPosix),
      repo_files_scanned: repoScan.scannedFiles,
      provenance,
    };
  }

  const stagedDir = stageBundleAtomically(gskillsHome, lessonId, rev, snap.files, provenanceText);
  return {
    ok: true,
    status: 'staged',
    staged: true,
    shared: false,
    lesson_id: lessonId,
    rev,
    content_sha256: contentSha256,
    origin_digest: repoScan.originDigest,
    visibility: effVisibility,
    allowed_tenants: effTenants,
    allowed_repos: effRepos,
    staged_dir: stagedDir,
    files: [...contentRelFiles, 'provenance.json'].sort(cmpPosix),
    repo_files_scanned: repoScan.scannedFiles,
    provenance,
  };
}

const LESSON_HELP =
  'gskills lesson — offline clean-room vetting and staging for reusable lessons\n\n' +
  'Usage:\n' +
  '  gskills lesson vet <dir> --repo <project-root> --visibility <private|scoped|public>\n' +
  '                     [--allow-tenant <id>...] [--allow-repo <id>...]\n' +
  '                     [--requires <tag>...] [--incompatible-when <tag>...]\n' +
  '                     [--invariant <text>] [--counterexample <text>]\n' +
  '                     [--do-not-use-when <text>...] [--vetted-by <id>]\n' +
  '                     [--source-receipt-sha256 <sha256>] [--denylist <file>]\n' +
  '                     [--dry-run] [--json]\n\n' +
  'Notes:\n' +
  '  - Runs 100% offline with zero network calls.\n' +
  '  - Always requires --repo <project-root> for deterministic source-symbol extraction\n' +
  '    and auto-loads 0600 ~/.gskills/private/redaction-terms.txt when present.\n' +
  '  - Stages vetted bundles inertly under ~/.gskills/lessons/staged/ (not shared\n' +
  '    and invisible to legacy @gskills/core catalogs).\n\n' +
  LESSON_OPS_HELP;

function parseLessonVetArgs(args) {
  const out = {
    lessonDir: null,
    repoDir: null,
    visibility: null,
    allowTenants: [],
    allowRepos: [],
    requires: [],
    incompatibleWhen: [],
    invariant: null,
    counterexample: null,
    doNotUseWhen: [],
    vettedBy: null,
    sourceReceiptSha256: null,
    denylistPath: null,
    dryRun: false,
    json: false,
    help: false,
  };

  const needValue = (flag, idx) => {
    if (idx + 1 >= args.length) {
      throw new GskillsError('GSKILLS_USAGE', 'Option ' + flag + ' requires a value.', {
        side: 'none',
        fix: 'Run "gskills lesson --help" to see valid options.',
      });
    }
    return args[idx + 1];
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--dry-run') { out.dryRun = true; continue; }
    if (a === '--json') { out.json = true; continue; }
    if (a === '--repo') { out.repoDir = needValue(a, i++); continue; }
    if (a.startsWith('--repo=')) { out.repoDir = a.slice('--repo='.length); continue; }
    if (a === '--visibility') { out.visibility = needValue(a, i++); continue; }
    if (a.startsWith('--visibility=')) { out.visibility = a.slice('--visibility='.length); continue; }
    if (a === '--allow-tenant') { out.allowTenants.push(needValue(a, i++)); continue; }
    if (a.startsWith('--allow-tenant=')) { out.allowTenants.push(a.slice('--allow-tenant='.length)); continue; }
    if (a === '--allow-repo') { out.allowRepos.push(needValue(a, i++)); continue; }
    if (a.startsWith('--allow-repo=')) { out.allowRepos.push(a.slice('--allow-repo='.length)); continue; }
    if (a === '--requires') { out.requires.push(needValue(a, i++)); continue; }
    if (a.startsWith('--requires=')) { out.requires.push(a.slice('--requires='.length)); continue; }
    if (a === '--incompatible-when') { out.incompatibleWhen.push(needValue(a, i++)); continue; }
    if (a.startsWith('--incompatible-when=')) { out.incompatibleWhen.push(a.slice('--incompatible-when='.length)); continue; }
    if (a === '--invariant') { out.invariant = needValue(a, i++); continue; }
    if (a.startsWith('--invariant=')) { out.invariant = a.slice('--invariant='.length); continue; }
    if (a === '--counterexample') { out.counterexample = needValue(a, i++); continue; }
    if (a.startsWith('--counterexample=')) { out.counterexample = a.slice('--counterexample='.length); continue; }
    if (a === '--do-not-use-when') { out.doNotUseWhen.push(needValue(a, i++)); continue; }
    if (a.startsWith('--do-not-use-when=')) { out.doNotUseWhen.push(a.slice('--do-not-use-when='.length)); continue; }
    if (a === '--vetted-by') { out.vettedBy = needValue(a, i++); continue; }
    if (a.startsWith('--vetted-by=')) { out.vettedBy = a.slice('--vetted-by='.length); continue; }
    if (a === '--source-receipt-sha256') { out.sourceReceiptSha256 = needValue(a, i++); continue; }
    if (a.startsWith('--source-receipt-sha256=')) { out.sourceReceiptSha256 = a.slice('--source-receipt-sha256='.length); continue; }
    if (a === '--denylist') { out.denylistPath = needValue(a, i++); continue; }
    if (a.startsWith('--denylist=')) { out.denylistPath = a.slice('--denylist='.length); continue; }
    if (a.startsWith('-')) {
      throw new GskillsError('GSKILLS_USAGE', 'Unknown option for gskills lesson vet: ' + a, {
        side: 'none',
        fix: 'Run "gskills lesson --help" to see valid options.',
      });
    }
    if (out.lessonDir === null) {
      out.lessonDir = a;
    } else {
      throw new GskillsError('GSKILLS_USAGE', 'Unexpected extra positional argument: ' + a, {
        side: 'none',
        fix: 'Pass exactly one lesson directory to "gskills lesson vet <dir> ...".',
      });
    }
  }
  return out;
}

export async function lessonCommand(args, { paths = gskillsPaths(process.env), env = process.env, json = false, log = (s) => process.stdout.write(s + '\n') } = {}) {
  const sub = args[0];
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    log(LESSON_HELP.trimEnd());
    return 0;
  }
  if (sub !== 'vet') {
    const handled = await runLessonSubcommand(sub, args.slice(1), { paths, env, json, log });
    if (handled !== null) return handled;
    throw new GskillsError('GSKILLS_USAGE', 'Unknown gskills lesson subcommand: ' + sub, {
      side: 'none',
      fix: 'Run "gskills lesson --help" to see supported subcommands (vet, admit, bind, revoke, unrevoke, refresh-revocations, status, read).',
    });
  }

  const parsed = parseLessonVetArgs(args.slice(1));
  if (parsed.help) {
    log(LESSON_HELP.trimEnd());
    return 0;
  }
  const emitJson = Boolean(json || parsed.json);
  try {
    const result = vetLessonDir(parsed.lessonDir, {
      repoDir: parsed.repoDir,
      visibility: parsed.visibility,
      allowTenants: parsed.allowTenants,
      allowRepos: parsed.allowRepos,
      requires: parsed.requires,
      incompatibleWhen: parsed.incompatibleWhen,
      invariant: parsed.invariant,
      counterexample: parsed.counterexample,
      doNotUseWhen: parsed.doNotUseWhen,
      vettedBy: parsed.vettedBy,
      sourceReceiptSha256: parsed.sourceReceiptSha256,
      denylistPath: parsed.denylistPath,
      dryRun: parsed.dryRun,
      gskillsHome: paths.gskills,
    });
    if (emitJson) {
      log(JSON.stringify(result));
    } else if (result.status === 'dry_run') {
      log('gskills lesson vet: dry-run clean (not staged, not shared)');
      log('  lesson:     ' + result.lesson_id + '@' + result.rev);
      log('  sha256:     ' + result.content_sha256);
      log('  visibility: ' + result.visibility + (result.allowed_tenants.length ? ' (tenants: ' + result.allowed_tenants.join(', ') + ')' : ''));
      log('  files:      ' + result.files.join(', '));
    } else {
      log('gskills lesson vet: staged (not shared)');
      log('  lesson:     ' + result.lesson_id + '@' + result.rev);
      log('  sha256:     ' + result.content_sha256);
      log('  visibility: ' + result.visibility + (result.allowed_tenants.length ? ' (tenants: ' + result.allowed_tenants.join(', ') + ')' : ''));
      log('  staged_dir: ' + result.staged_dir);
      log('  note:       Inert local staging only; invisible to legacy @gskills/core catalogs.');
    }
    return 0;
  } catch (err) {
    if (err instanceof GskillsError) throw err;
    throw new GskillsError('GSKILLS_LESSON_UNEXPECTED', 'Unexpected error while vetting lesson.', {
      side: parsed.dryRun ? 'none' : 'unknown',
      cause: err,
      fix: 'Inspect the scrubbed error detail or trace file and retry.',
    });
  }
}
