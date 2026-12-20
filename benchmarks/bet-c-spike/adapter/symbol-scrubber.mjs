import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { lintSkillBoundaries } from '../../../lib/boundary-lint.mjs';
import { extractFrontmatter } from '../../../lib/core/yaml.js';
import { scanProposalText } from '../../../lib/outbound-firewall.mjs';

const GENERIC_STOPWORDS = new Set([
  'config', 'store', 'handler', 'index', 'test', 'tests', 'repro', 'util', 'utils', 'helper', 'helpers',
  'status', 'error', 'result', 'payload', 'header', 'headers', 'body', 'rawbody', 'event',
  'events', 'tenant', 'provider', 'source', 'table', 'column', 'schema', 'sqlite', 'wal',
  'retry', 'retries', 'duplicate', 'duplicates', 'idempotent', 'idempotency', 'transaction',
  'commit', 'rollback', 'pending', 'completed', 'committed', 'created_at', 'updated_at', 'default', 'async',
  'function', 'export', 'const', 'return', 'import', 'assert', 'strict', 'node', 'promise',
  'database', 'databasesync', 'prepare', 'pragma', 'journal_mode', 'busy_timeout', 'primary',
  'integer', 'autoincrement', 'varchar', 'text', 'null', 'unique', 'select', 'insert', 'update',
  'delete', 'where', 'order', 'values', 'exists', 'begin', 'immediate', 'conflict', 'ignore',
  'object', 'string', 'number', 'boolean', 'length', 'entries', 'fromentries', 'tolowercase',
  'stringify', 'parse', 'json', 'date', 'toisostring', 'lastinsertrowid', 'changes', 'close',
  'posted', 'failed', 'active', 'value', 'record', 'records', 'entry', 'freeze', 'rejects',
  'request', 'response', 'client', 'server', 'service', 'endpoint', 'callback', 'webhook',
  'http', 'post', 'get', 'put', 'patch', 'true', 'false', 'undefined', 'throw', 'catch',
  'settimeout', 'delayms', 'failfirst', 'calls', 'makesink', 'sink', 'missing_event_id', 'handle', 'dbpath',
]);

function walkSourceFiles(rootDir) {
  const out = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (/\.(?:mjs|cjs|js|ts|sql|json)$/i.test(ent.name)) out.push(full);
    }
  }
  return out.sort();
}

function addSymbol(set, raw) {
  if (typeof raw !== 'string') return;
  const sym = raw.trim();
  if (sym.length < 4) return;
  if (GENERIC_STOPWORDS.has(sym.toLowerCase())) return;
  if (/^(?:evt|ev|ch|rcpt|acct)-\d+$/i.test(sym)) return;
  set.add(sym);
}

/**
 * Deterministic source-repo symbol extractor (PR 1 spike prototype of `gskills lesson vet --repo`).
 * Extracts SQL tables/columns, custom headers, routes, exported symbols, camelCase/snake_case
 * declarations & property identifiers, hostnames, and domain literals so zero source-repo symbols leak.
 */
export function extractRepoSymbols(repoDir) {
  const symbols = new Set();
  const files = walkSourceFiles(repoDir);
  for (const file of files) {
    const base = path.basename(file).replace(/\.(?:test|repro)?\.?(?:mjs|cjs|js|ts|sql|json)$/i, '');
    addSymbol(symbols, base);
    const text = fs.readFileSync(file, 'utf8');

    // SQL tables & snake_case columns
    for (const m of text.matchAll(/\b(?:CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|INSERT\s+INTO|FROM|UPDATE)\s+([a-z][a-z0-9_]{3,})/gi)) {
      addSymbol(symbols, m[1]);
    }
    for (const m of text.matchAll(/^\s*([a-z][a-z0-9]*_[a-z0-9_]+)\s+(?:INTEGER|TEXT|REAL|BLOB|NUMERIC|VARCHAR|TIMESTAMP)/gim)) {
      addSymbol(symbols, m[1]);
    }

    // Custom HTTP headers (x-*)
    for (const m of text.matchAll(/['"`](x-[a-z0-9-]+)['"`]/gi)) {
      addSymbol(symbols, m[1].toLowerCase());
    }

    // HTTP routes (/hooks/..., /api/..., /callbacks/...)
    for (const m of text.matchAll(/['"`](\/[a-z0-9._-]+(?:\/[a-z0-9._-]+)+)['"`]/gi)) {
      addSymbol(symbols, m[1]);
      for (const seg of m[1].split('/').filter((s) => s.length >= 4)) {
        if (!['hooks', 'callbacks', 'api'].includes(seg.toLowerCase())) addSymbol(symbols, seg);
      }
    }

    // Exported & local function/const/let/method identifiers (including camelCase like billingTenant, stripeEventId, insertCharge)
    for (const m of text.matchAll(/\b(?:export\s+)?(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_][A-Za-z0-9_]{4,})/g)) {
      addSymbol(symbols, m[1]);
    }
    // Object method definitions like `insertCharge({` or `postReceipt(`
    for (const m of text.matchAll(/^\s*(?:async\s+)?([a-z][A-Za-z0-9_]{4,})\s*\(/gm)) {
      addSymbol(symbols, m[1]);
    }
    // Destructured/property camelCase identifiers with uppercase interior (e.g. billingTenant, stripeEventId, receiptSink)
    for (const m of text.matchAll(/\b([a-z]{2,}[A-Z][A-Za-z0-9]{2,})\b/g)) {
      addSymbol(symbols, m[1]);
    }

    // Domain string literals (kebab-case / snake_case / hostnames)
    for (const m of text.matchAll(/['"`]([a-z0-9]+(?:-[a-z0-9]+)+(?:\.[a-z0-9-]+)*)['"`]/gi)) {
      if (m[1].length >= 6) addSymbol(symbols, m[1]);
    }
    for (const m of text.matchAll(/['"`]([a-z][a-z0-9]*_[a-z0-9_]+)['"`]/gi)) {
      if (m[1].length >= 6) addSymbol(symbols, m[1]);
    }
    // Concatenated hostname patterns like 'billing-core.' + 'example.test'
    for (const m of text.matchAll(/['"`]([a-z0-9-]+)\.\s*['"`]\s*\+\s*['"`]([a-z0-9.-]+)['"`]/gi)) {
      addSymbol(symbols, m[1]);
      addSymbol(symbols, `${m[1]}.${m[2]}`);
    }
  }

  addSymbol(symbols, path.basename(path.resolve(repoDir)));
  return [...symbols].sort();
}

export function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function splitIdentifierParts(str) {
  return String(str)
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[_-]+/)
    .filter(Boolean)
    .map((p) => p.toLowerCase());
}

function collectCompoundSubtokens(text) {
  const singleCounts = new Map();
  const seqCounts = new Map();
  for (const m of text.matchAll(/[A-Za-z0-9_-]{4,}/g)) {
    const token = m[0];
    const tokenLower = token.toLowerCase();
    const parts = splitIdentifierParts(token);
    if (parts.length === 0) continue;
    // Skip plain single tokens with no underscore/hyphen/camelCase/acronym boundary (handled by direct regex).
    if (parts.length === 1 && parts[0] === tokenLower) continue;

    for (const part of parts) {
      if (part.length >= 4 && part !== tokenLower) {
        singleCounts.set(part, (singleCounts.get(part) ?? 0) + 1);
      }
    }
    if (parts.length >= 2) {
      const maxSpan = Math.min(parts.length, 4);
      for (let span = 2; span <= maxSpan; span++) {
        for (let i = 0; i + span <= parts.length; i++) {
          const seq = parts.slice(i, i + span).join('_');
          if (seq.length >= 4 && seq !== tokenLower) {
            seqCounts.set(seq, (seqCounts.get(seq) ?? 0) + 1);
          }
        }
      }
    }
  }
  return { singleCounts, seqCounts };
}

export function findSymbolLeaks(text, symbols) {
  const leaks = [];
  const seen = new Set();
  const { singleCounts, seqCounts } = collectCompoundSubtokens(text);
  for (const sym of symbols) {
    if (!sym || sym.length < 4) continue;
    const key = sym.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(sym)}(?![A-Za-z0-9_-])`, 'gi');
    const directMatches = [...text.matchAll(re)].length;
    const symParts = splitIdentifierParts(sym);
    let subMatches = 0;
    if (symParts.length === 1 && /^[a-z0-9]{4,}$/.test(key)) {
      subMatches = singleCounts.get(key) ?? 0;
    } else if (symParts.length >= 2 && /^[A-Za-z0-9_-]+$/.test(sym)) {
      subMatches = seqCounts.get(symParts.join('_')) ?? 0;
    }
    const total = directMatches + subMatches;
    if (total > 0) {
      leaks.push({ symbol: sym, count: total });
    }
  }
  return leaks;
}

export function sha256Hex(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

const STRICT_TENANT_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;

/**
 * Strip ONLY the direct `provenance.scope_tenant_id:` mapping line inside the leading YAML
 * frontmatter block (never inside multiline block scalars such as `test_proof: |` or Markdown body),
 * and only when its value matches the parsed `provenance.scope_tenant_id` and strict tenant syntax.
 */
function stripFrontmatterScopeTenantLine(skillMdText, expectedTenantId = null) {
  const normalized = skillMdText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = /^(---\n)([\s\S]*?)(\n---(?:\n|$))([\s\S]*)$/.exec(normalized);
  if (!m) return normalized;
  const trimmedExpected = typeof expectedTenantId === 'string' ? expectedTenantId.trim() : '';
  if (!trimmedExpected || !STRICT_TENANT_ID_RE.test(trimmedExpected)) return normalized;

  const lines = m[2].split('\n');
  let inProvenance = false;
  let provChildIndent = null;
  let blockScalarParentIndent = null;
  let stripped = false;

  const outLines = lines.map((line) => {
    const indent = (/^[ ]*/.exec(line)?.[0] ?? '').length;
    const trimmed = line.trim();

    if (blockScalarParentIndent !== null) {
      if (trimmed === '' || indent > blockScalarParentIndent) {
        return line;
      }
      blockScalarParentIndent = null;
    }

    if (indent === 0 && trimmed !== '' && !trimmed.startsWith('#')) {
      inProvenance = /^provenance[ \t]*:[ \t]*(?:#.*)?$/.test(trimmed);
      provChildIndent = null;
      if (/^[A-Za-z0-9_-]+[ \t]*:[ \t]*[>|][+-]?\d*[ \t]*(?:#.*)?$/.test(trimmed)) {
        blockScalarParentIndent = 0;
      }
      return line;
    }

    if (inProvenance && trimmed !== '' && !trimmed.startsWith('#')) {
      if (provChildIndent === null) provChildIndent = indent;
      if (indent === provChildIndent) {
        if (/^[A-Za-z0-9_-]+[ \t]*:[ \t]*[>|][+-]?\d*[ \t]*(?:#.*)?$/.test(trimmed)) {
          blockScalarParentIndent = indent;
          return line;
        }
        const kv = /^scope_tenant_id[ \t]*:[ \t]*['"]?([A-Za-z0-9._-]+)['"]?([ \t]*#.*)?$/.exec(trimmed);
        if (!stripped && kv && kv[1] === trimmedExpected) {
          stripped = true;
          return kv[2] ?? '';
        }
      }
    }
    return line;
  });

  return `${m[1]}${outLines.join('\n')}${m[3]}${m[4]}`;
}

/**
 * Full 3-gate vetting validator for Bet C lessons:
 * - Gate 1: Zero source-repo symbol leaks + proposal-grade outbound firewall + boundary lint
 * - Gate 2: Required frontmatter + additive `provenance.v1` schema validation (requires vetted status by default)
 * - Gate 3 (optional offline anti-overfitting check): Zero forbidden target-repo lexical overlap
 */
export function vetLessonText(skillMdText, {
  sourceRepoDir = null,
  extraForbiddenSymbols = [],
  forbiddenTargetTokens = [],
  requireVetted = true,
} = {}) {
  const findings = [];
  const parsed = extractFrontmatter(skillMdText);
  const data = parsed?.data && typeof parsed.data === 'object' ? parsed.data : null;

  if (!data) {
    findings.push({ gate: 'schema', code: 'MISSING_FRONTMATTER', message: 'SKILL.md is missing YAML frontmatter.' });
  } else {
    for (const reqKey of ['name', 'description']) {
      if (typeof data[reqKey] !== 'string' || !data[reqKey].trim()) {
        findings.push({ gate: 'schema', code: `MISSING_${reqKey.toUpperCase()}`, message: `Frontmatter missing required string "${reqKey}".` });
      }
    }
    const prov = data.provenance;
    if (!prov || typeof prov !== 'object') {
      findings.push({ gate: 'schema', code: 'MISSING_PROVENANCE', message: 'Frontmatter missing required provenance block.' });
    } else {
      if (prov.schema !== 'provenance.v1') {
        findings.push({ gate: 'schema', code: 'BAD_PROVENANCE_SCHEMA', message: `Expected provenance.schema="provenance.v1", got ${JSON.stringify(prov.schema)}.` });
      }
      if (prov.kind !== 'lesson') {
        findings.push({ gate: 'schema', code: 'BAD_PROVENANCE_KIND', message: `Expected provenance.kind="lesson", got ${JSON.stringify(prov.kind)}.` });
      }
      if (!['vetted', 'revoked', 'draft'].includes(prov.status)) {
        findings.push({ gate: 'schema', code: 'BAD_PROVENANCE_STATUS', message: `Invalid provenance.status: ${JSON.stringify(prov.status)}.` });
      } else if (requireVetted && prov.status !== 'vetted') {
        findings.push({ gate: 'schema', code: 'NON_VETTED_STATUS', message: `Lesson vetting requires provenance.status="vetted", got ${JSON.stringify(prov.status)}.` });
      }
      if (!['org', 'private', 'public'].includes(prov.visibility)) {
        findings.push({ gate: 'schema', code: 'BAD_VISIBILITY', message: `Invalid provenance.visibility: ${JSON.stringify(prov.visibility)}.` });
      }
      for (const field of ['source_commit_sha', 'test_proof', 'counterexample', 'scope_tenant_id']) {
        if (typeof prov[field] !== 'string' || !prov[field].trim()) {
          findings.push({ gate: 'schema', code: `MISSING_${field.toUpperCase()}`, message: `provenance missing required non-empty "${field}".` });
        }
      }
      if (
        !Array.isArray(prov.compatible_runtimes) ||
        prov.compatible_runtimes.length === 0 ||
        prov.compatible_runtimes.some((rt) => typeof rt !== 'string' || !rt.trim())
      ) {
        findings.push({ gate: 'schema', code: 'MISSING_COMPATIBLE_RUNTIMES', message: 'provenance.compatible_runtimes must be a non-empty array of non-empty strings.' });
      }
    }
  }

  // Gate 1a: Proposal-grade outbound firewall (blocks secrets, private hosts, hidden/bidi Unicode, and opaque capability URLs)
  const firewallRes = scanProposalText(skillMdText);
  const firewallHits = Array.isArray(firewallRes) ? firewallRes : (Array.isArray(firewallRes?.findings) ? firewallRes.findings : []);
  for (const hit of firewallHits) {
    findings.push({
      gate: 'firewall',
      code: `OUTBOUND_${String(hit.kind || 'HIT').toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`,
      message: `Outbound firewall hit (${hit.kind}): ${hit.label || hit.match || 'blocked pattern'}`,
    });
  }

  // Gate 1b: Boundary lint (single-line description, no MECE catchall, negative clause discipline)
  const boundaryFindings = lintSkillBoundaries(skillMdText);
  for (const bf of boundaryFindings) {
    findings.push({
      gate: 'boundary',
      code: bf.code,
      message: bf.message,
    });
  }

  // Gate 1c: Source-repo symbol scrubber (deduplicated; scope_tenant_id exempt in frontmatter only)
  const extractedSymbols = sourceRepoDir ? extractRepoSymbols(sourceRepoDir) : [];
  const combinedSymbols = [];
  const seenSym = new Set();
  for (const sym of [...extractedSymbols, ...extraForbiddenSymbols]) {
    const k = String(sym).toLowerCase();
    if (!seenSym.has(k)) {
      seenSym.add(k);
      combinedSymbols.push(sym);
    }
  }
  const scrubText = stripFrontmatterScopeTenantLine(skillMdText, data?.provenance?.scope_tenant_id ?? null);
  const sourceLeaks = findSymbolLeaks(scrubText, combinedSymbols);
  for (const leak of sourceLeaks) {
    findings.push({
      gate: 'scrubber',
      code: 'SOURCE_SYMBOL_LEAK',
      message: `Lesson leaks source-repo symbol "${leak.symbol}" (${leak.count}x).`,
      symbol: leak.symbol,
    });
  }

  // Gate 3: Offline anti-overfitting check against forbidden target tokens
  const targetLeaks = findSymbolLeaks(scrubText, forbiddenTargetTokens);
  for (const leak of targetLeaks) {
    findings.push({
      gate: 'anti_overfit',
      code: 'TARGET_LEXICAL_LEAK',
      message: `Lesson contains forbidden target-domain token "${leak.symbol}" (${leak.count}x).`,
      symbol: leak.symbol,
    });
  }

  const contentSha256 = sha256Hex(skillMdText);
  return {
    ok: findings.length === 0,
    content_sha256: contentSha256,
    rev_short: contentSha256.slice(0, 8),
    frontmatter: data,
    extracted_source_symbol_count: extractedSymbols.length,
    total_forbidden_symbol_count: combinedSymbols.length,
    source_leaks: sourceLeaks,
    target_leaks: targetLeaks,
    firewall_hits: firewallHits,
    boundary_findings: boundaryFindings,
    findings,
  };
}
