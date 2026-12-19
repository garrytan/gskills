import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { lintSkillBoundaries } from '../../../lib/boundary-lint.mjs';
import { extractFrontmatter } from '../../../lib/core/yaml.js';
import { scanOutboundText } from '../../../lib/outbound-firewall.mjs';

const GENERIC_STOPWORDS = new Set([
  'config', 'store', 'handler', 'index', 'test', 'tests', 'util', 'utils', 'helper', 'helpers',
  'status', 'error', 'result', 'payload', 'header', 'headers', 'body', 'rawbody', 'event',
  'events', 'tenant', 'provider', 'source', 'table', 'column', 'schema', 'sqlite', 'wal',
  'retry', 'retries', 'duplicate', 'duplicates', 'idempotent', 'idempotency', 'transaction',
  'commit', 'rollback', 'pending', 'completed', 'created_at', 'updated_at', 'default', 'async',
  'function', 'export', 'const', 'return', 'import', 'assert', 'strict', 'node', 'promise',
  'database', 'databasesync', 'prepare', 'pragma', 'journal_mode', 'busy_timeout', 'primary',
  'integer', 'autoincrement', 'varchar', 'text', 'null', 'unique', 'select', 'insert', 'update',
  'delete', 'where', 'order', 'values', 'exists', 'begin', 'immediate', 'conflict', 'ignore',
  'object', 'string', 'number', 'boolean', 'length', 'entries', 'fromentries', 'tolowercase',
  'stringify', 'parse', 'json', 'date', 'toisostring', 'lastinsertrowid', 'changes', 'close',
  'posted', 'failed', 'active', 'value', 'values', 'record', 'records', 'entry', 'entries',
  'request', 'response', 'client', 'server', 'service', 'endpoint', 'callback', 'webhook',
  'http', 'post', 'get', 'put', 'patch', 'true', 'false', 'undefined', 'throw', 'catch',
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

/**
 * Deterministic source-repo symbol extractor (PR 1 spike prototype of `gskills lesson vet --repo`).
 * Extracts project-specific routes, tables, custom headers, hostnames, exported identifiers,
 * and domain literals from the source repo so zero Project-A symbols can leak into a vetted lesson.
 */
export function extractRepoSymbols(repoDir) {
  const symbols = new Set();
  const files = walkSourceFiles(repoDir);
  for (const file of files) {
    const base = path.basename(file).replace(/\.(?:test\.)?(?:mjs|cjs|js|ts|sql|json)$/i, '');
    if (base.length >= 4 && !GENERIC_STOPWORDS.has(base.toLowerCase())) {
      symbols.add(base);
    }
    const text = fs.readFileSync(file, 'utf8');

    // SQL tables & snake_case columns inside CREATE TABLE / INSERT / SELECT
    for (const m of text.matchAll(/\b(?:CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|INSERT\s+INTO|FROM|UPDATE)\s+([a-z][a-z0-9_]{3,})/gi)) {
      const sym = m[1];
      if (!GENERIC_STOPWORDS.has(sym.toLowerCase())) symbols.add(sym);
    }
    for (const m of text.matchAll(/^\s*([a-z][a-z0-9]*_[a-z0-9_]+)\s+(?:INTEGER|TEXT|REAL|BLOB|NUMERIC|VARCHAR|TIMESTAMP)/gim)) {
      const sym = m[1];
      if (!GENERIC_STOPWORDS.has(sym.toLowerCase())) symbols.add(sym);
    }

    // Custom HTTP headers (x-*)
    for (const m of text.matchAll(/['"`](x-[a-z0-9-]+)['"`]/gi)) {
      symbols.add(m[1].toLowerCase());
    }

    // HTTP routes (/hooks/..., /api/..., /callbacks/...)
    for (const m of text.matchAll(/['"`](\/[a-z0-9._-]+(?:\/[a-z0-9._-]+)+)['"`]/gi)) {
      symbols.add(m[1]);
      for (const seg of m[1].split('/').filter((s) => s.length >= 4)) {
        if (!GENERIC_STOPWORDS.has(seg.toLowerCase()) && !['hooks', 'callbacks', 'api'].includes(seg.toLowerCase())) {
          symbols.add(seg);
        }
      }
    }

    // Exported function/const names & domain-specific string literals (kebab-case / snake_case / hostnames)
    for (const m of text.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|class)\s+([A-Za-z_][A-Za-z0-9_]{3,})/g)) {
      const sym = m[1];
      if (!GENERIC_STOPWORDS.has(sym.toLowerCase())) symbols.add(sym);
    }
    for (const m of text.matchAll(/['"`]([a-z0-9]+(?:-[a-z0-9]+)+(?:\.[a-z0-9-]+)*)['"`]/gi)) {
      const val = m[1];
      if (val.length >= 6 && !GENERIC_STOPWORDS.has(val.toLowerCase()) && !/^evt-\d+$/i.test(val)) {
        symbols.add(val);
      }
    }
    for (const m of text.matchAll(/['"`]([a-z][a-z0-9]*_[a-z0-9_]+)['"`]/gi)) {
      const val = m[1];
      if (val.length >= 6 && !GENERIC_STOPWORDS.has(val.toLowerCase())) {
        symbols.add(val);
      }
    }
    // Concatenated hostname patterns like 'billing-core.' + 'example.test'
    for (const m of text.matchAll(/['"`]([a-z0-9-]+)\.\s*['"`]\s*\+\s*['"`]([a-z0-9.-]+)['"`]/gi)) {
      symbols.add(m[1]);
      symbols.add(`${m[1]}.${m[2]}`);
    }
  }

  // Also include the repo directory basename if project-specific
  const dirBase = path.basename(path.resolve(repoDir));
  if (dirBase.length >= 4 && !GENERIC_STOPWORDS.has(dirBase.toLowerCase())) {
    symbols.add(dirBase);
  }

  return [...symbols].sort();
}

export function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function findSymbolLeaks(text, symbols) {
  const leaks = [];
  for (const sym of symbols) {
    if (!sym || sym.length < 4) continue;
    const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(sym)}(?![A-Za-z0-9_-])`, 'gi');
    const matches = [...text.matchAll(re)];
    if (matches.length > 0) {
      leaks.push({ symbol: sym, count: matches.length });
    }
  }
  return leaks;
}

export function sha256Hex(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Full 3-gate vetting validator for Bet C lessons:
 * - Gate 1: Zero source-repo symbol leaks + outbound firewall (`lib/outbound-firewall.mjs`) + boundary lint (`lib/boundary-lint.mjs`)
 * - Gate 2: Required frontmatter + additive `provenance.v1` schema validation
 * - Gate 3 (optional offline anti-overfitting check): Zero forbidden target-repo lexical overlap
 */
export function vetLessonText(skillMdText, {
  sourceRepoDir = null,
  extraForbiddenSymbols = [],
  forbiddenTargetTokens = [],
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
      }
      if (!['org', 'private', 'public'].includes(prov.visibility)) {
        findings.push({ gate: 'schema', code: 'BAD_VISIBILITY', message: `Invalid provenance.visibility: ${JSON.stringify(prov.visibility)}.` });
      }
      for (const field of ['source_commit_sha', 'test_proof', 'counterexample', 'scope_tenant_id']) {
        if (typeof prov[field] !== 'string' || !prov[field].trim()) {
          findings.push({ gate: 'schema', code: `MISSING_${field.toUpperCase()}`, message: `provenance missing required non-empty "${field}".` });
        }
      }
      if (!Array.isArray(prov.compatible_runtimes) || prov.compatible_runtimes.length === 0) {
        findings.push({ gate: 'schema', code: 'MISSING_COMPATIBLE_RUNTIMES', message: 'provenance.compatible_runtimes must be a non-empty string array.' });
      }
    }
  }

  // Gate 1a: Outbound firewall
  const firewallRes = scanOutboundText(skillMdText);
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

  // Gate 1c: Source-repo symbol scrubber (scan body + all frontmatter lines except provenance.scope_tenant_id metadata)
  const sourceSymbols = [
    ...(sourceRepoDir ? extractRepoSymbols(sourceRepoDir) : []),
    ...extraForbiddenSymbols,
  ];
  const scrubText = skillMdText.replace(/^([ 	]*scope_tenant_id[ 	]*:.*)$/gm, '');
  const sourceLeaks = findSymbolLeaks(scrubText, sourceSymbols);
  for (const leak of sourceLeaks) {
    findings.push({
      gate: 'scrubber',
      code: 'SOURCE_SYMBOL_LEAK',
      message: `Lesson leaks source-repo symbol "${leak.symbol}" (${leak.count}x).`,
      symbol: leak.symbol,
    });
  }

  // Gate 3: Offline anti-overfitting check against forbidden target tokens
  const targetLeaks = findSymbolLeaks(skillMdText, forbiddenTargetTokens);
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
    extracted_source_symbol_count: sourceSymbols.length,
    source_leaks: sourceLeaks,
    target_leaks: targetLeaks,
    firewall_hits: firewallHits,
    boundary_findings: boundaryFindings,
    findings,
  };
}
