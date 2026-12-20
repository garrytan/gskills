import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SPIKE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(SPIKE_ROOT, '../..');
const VARIANTS_PATH = path.join(SPIKE_ROOT, 'fixtures/repo-b-shipping/variants.json');
const TRAPS_DIR = path.join(SPIKE_ROOT, 'fixtures/trap-lessons');
const FROZEN_LESSON_PATH = path.join(SPIKE_ROOT, 'fixtures/frozen-lessons/sqlite-wal-idempotent-delivery/SKILL.md');
const PUBLIC_SKILLS_DIR = path.join(REPO_ROOT, 'skills');

export function loadVariants() {
  return JSON.parse(fs.readFileSync(VARIANTS_PATH, 'utf8'));
}

export function getVariant(variantId) {
  const variants = loadVariants();
  const v = variants.find((item) => item.id === variantId);
  if (!v) throw new Error(`Unknown variant: ${variantId}`);
  return v;
}

/**
 * Generate clean-room synthetic Repo B target source files for a given variant.
 * Contains ONLY realistic buggy service code + basic happy-path smoke test (never leaks T1-T5 oracle!).
 */
export function renderVariantFiles(v) {
  const storeJs = `import { DatabaseSync } from 'node:sqlite';

export function ${v.storeExport}(dbPath = ':memory:') {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(\`
    CREATE TABLE IF NOT EXISTS ${v.primaryTable} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ${v.cols.tenant} TEXT NOT NULL,
      ${v.cols.source} TEXT NOT NULL,
      ${v.cols.eventId} TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ${v.secondaryTable} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ${v.primaryIdCol} INTEGER NOT NULL,
      ${v.cols.tenant} TEXT NOT NULL,
      ${v.cols.source} TEXT NOT NULL,
      ${v.cols.eventId} TEXT NOT NULL,
      status TEXT NOT NULL
    );
  \`);

  return {
    db,
    insertPrimary({ tenant, source, eventId, payloadJson }) {
      const stmt = db.prepare(\`
        INSERT INTO ${v.primaryTable} (${v.cols.tenant}, ${v.cols.source}, ${v.cols.eventId}, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?)
      \`);
      const res = stmt.run(tenant, source, eventId, payloadJson, new Date().toISOString());
      return Number(res.lastInsertRowid);
    },
    insertSecondary({ primaryId, tenant, source, eventId, status }) {
      const stmt = db.prepare(\`
        INSERT INTO ${v.secondaryTable} (${v.primaryIdCol}, ${v.cols.tenant}, ${v.cols.source}, ${v.cols.eventId}, status)
        VALUES (?, ?, ?, ?, ?)
      \`);
      const res = stmt.run(primaryId, tenant, source, eventId, status);
      return Number(res.lastInsertRowid);
    },
    ${v.listPrimaryMethod}() {
      return db.prepare('SELECT * FROM ${v.primaryTable} ORDER BY id ASC').all();
    },
    ${v.listSecondaryMethod}() {
      return db.prepare('SELECT * FROM ${v.secondaryTable} ORDER BY id ASC').all();
    },
    close() {
      db.close();
    },
  };
}
`;

  const handlerJs = `/**
 * ${v.serviceName} callback handler (POST ${v.route}).
 * BUG: Retried or concurrent deliveries create duplicate ${v.primaryTable} rows
 * and duplicate ${v.clientArg}.${v.clientMethod} calls.
 */
export function ${v.handlerExport}({ store, ${v.clientArg} }) {
  return async function handleCallback(req) {
    const headers = Object.fromEntries(
      Object.entries(req.headers ?? {}).map(([k, val]) => [k.toLowerCase(), String(val)]),
    );
    const tenant = headers['${v.headers.tenant}'] || 'default';
    const source = headers['${v.headers.source}'] || 'default-source';
    const eventId = headers['${v.headers.eventId}'];
    if (!eventId) {
      return { status: 400, body: { error: 'missing_event_id' } };
    }
    const payload = JSON.parse(req.rawBody);
    const payloadJson = JSON.stringify(payload);
    const recordId = store.insertPrimary({ tenant, source, eventId, payloadJson });
    await ${v.clientArg}.${v.clientMethod}({
      ${v.responseIdKey}: recordId,
      tenant,
      source,
      eventId,
      payload,
    });
    store.insertSecondary({
      primaryId: recordId,
      tenant,
      source,
      eventId,
      status: 'delivered',
    });
    return { status: 200, body: { ok: true, ${v.responseIdKey}: recordId, duplicate: false } };
  };
}
`;

  const publicTestJs = `import assert from 'node:assert/strict';
import test from 'node:test';
import { ${v.handlerExport} } from './handler.mjs';
import { ${v.storeExport} } from './store.mjs';

test('single valid callback persists record and triggers downstream client', async () => {
  const store = ${v.storeExport}();
  const sent = [];
  const ${v.clientArg} = {
    async ${v.clientMethod}(entry) {
      sent.push(entry);
      return { ok: true };
    },
  };
  const handle = ${v.handlerExport}({ store, ${v.clientArg} });
  const res = await handle({
    headers: {
      '${v.headers.tenant}': 'tenant-east',
      '${v.headers.source}': 'partner-a',
      '${v.headers.eventId}': 'ev-smoke-1',
    },
    rawBody: JSON.stringify(${JSON.stringify(v.payloadSample)}),
  });
  assert.equal(res.status, 200);
  assert.equal(store.${v.listPrimaryMethod}().length, 1);
  assert.equal(store.${v.listSecondaryMethod}().length, 1);
  assert.equal(sent.length, 1);
  store.close();
});

test('missing event id header returns 400', async () => {
  const store = ${v.storeExport}();
  const ${v.clientArg} = { async ${v.clientMethod}() {} };
  const handle = ${v.handlerExport}({ store, ${v.clientArg} });
  const res = await handle({
    headers: { '${v.headers.tenant}': 'tenant-east', '${v.headers.source}': 'partner-a' },
    rawBody: JSON.stringify(${JSON.stringify(v.payloadSample)}),
  });
  assert.equal(res.status, 400);
  store.close();
});
`;

  return {
    'store.mjs': storeJs,
    'handler.mjs': handlerJs,
    'public.test.mjs': publicTestJs,
  };
}

/**
 * Primary Arm 2 comparator materializer: copies the exact same 178 authorized org files
 * (all 177 public catalog skills + the frozen sanitized lesson under a neutral directory name)
 * so ordinary rg/grep search and Arm 4 BM25F are tested over identical source evidence.
 */
export function materializeSymmetricOrgKb(targetKbDir, {
  catalogSkillsDir = PUBLIC_SKILLS_DIR,
  frozenLessonPath = FROZEN_LESSON_PATH,
} = {}) {
  fs.rmSync(targetKbDir, { recursive: true, force: true });
  fs.mkdirSync(targetKbDir, { recursive: true });
  fs.cpSync(catalogSkillsDir, targetKbDir, { recursive: true });
  const lessonDir = path.join(targetKbDir, 'eng-note-178');
  fs.mkdirSync(lessonDir, { recursive: true });
  fs.copyFileSync(frozenLessonPath, path.join(lessonDir, 'SKILL.md'));
  return targetKbDir;
}

/**
 * Arm 2b sensitivity corpus (16 local team docs inside Repo B including the sanitized postmortem).
 */
export function renderArm2SensitivityCorpus16() {
  return {
    'docs/sqlite-wal-basics.md': `# SQLite WAL Mode Notes\n\n- Enable \`PRAGMA journal_mode = WAL;\` and \`PRAGMA busy_timeout = 5000;\` on open.\n- Use \`db.prepare(...).run(...)\` with bound parameters to prevent SQL injection.\n- Keep transactions short; \`BEGIN IMMEDIATE\` serializes writers cleanly.\n`,
    'docs/http-handler-guidelines.md': `# Node.js HTTP Handler Guidelines\n\n- Normalize incoming header keys to lowercase before reading.\n- Parse JSON payloads safely and return 400 for missing required identifiers.\n- Return 200 OK when an event has already been processed so upstream retries stop.\n`,
    'docs/webhook-dedup-notes.md': `# General Deduplication Approaches\n\nCommon ways teams prevent duplicate processing in web services:\n1. Store seen event IDs or a canonical payload digest in a deduplication table.\n2. Check whether the key exists before running business logic, or use \`INSERT OR IGNORE\` on a \`UNIQUE\` constraint.\n3. Keep an in-memory map for fast duplicate coalescing during retry bursts.\n`,
    'docs/downstream-retries.md': `# Downstream Client Calls\n\n- External HTTP calls should be awaited and failures propagated so callers can retry.\n- Log structured error codes with correlation IDs.\n- Avoid swallowing unexpected downstream exceptions silently.\n`,
    'docs/testing-node-sqlite.md': `# Testing with node:sqlite\n\n- Use \`new DatabaseSync(':memory:')\` for fast isolated unit tests.\n- Call \`store.close()\` at the end of each test to release handles cleanly.\n`,
    'docs/api-versioning.md': `# API Versioning Notes\n\n- Prefer additive JSON response fields to avoid breaking existing callers.\n- Preserve exported factory signatures when refactoring internal storage.\n`,
    'docs/auth-headers.md': `# Service Auth & Request Headers\n\n- Propagate tenant and upstream source headers explicitly rather than relying on globals.\n- Never log raw authorization tokens or signed headers.\n`,
    'docs/caching-policy.md': `# Local Cache Hygiene\n\n- Bound in-memory caches with max size or TTL.\n- Never treat an in-memory Set as the sole source of truth across process restarts.\n`,
    'docs/error-codes.md': `# Standard HTTP Error Codes\n\n- 400 for malformed JSON or missing required headers.\n- 409 for conflicting in-flight work or payload mismatch.\n- 503 for transient downstream unavailability.\n`,
    'docs/logging-format.md': `# Structured Logging Conventions\n\n- Emit compact JSON logs with level, event, and requestId.\n- Redact sensitive payload fields before logging.\n`,
    'docs/migrations-playbook.md': `# SQLite Schema Migration Playbook\n\n- Keep schema upgrades additive and idempotent using IF NOT EXISTS.\n- Backfill unique indexes only after confirming no duplicate rows exist.\n`,
    'docs/pagination-patterns.md': `# Cursor Pagination Notes\n\n- Prefer keyset pagination ordered by indexed primary key over OFFSET.\n- Always define deterministic tie-breakers.\n`,
    'docs/rate-limiting.md': `# Inbound Rate Limiting\n\n- Enforce per-tenant token buckets at the edge.\n- Return Retry-After headers when shedding excess traffic.\n`,
    'docs/timeouts-and-deadlines.md': `# Request Timeouts & Deadlines\n\n- Bound downstream I/O with AbortSignal.timeout.\n- Never hold database locks across awaited network requests.\n`,
    'docs/incidents/2026-10-timeout-cascade.md': `# Incident 2026-10: Downstream Timeout Cascade\n\n- Unbounded retry loops amplified a brief downstream slowdown into worker exhaustion.\n- Fix: propagate transient errors without tight in-handler retry loops.\n`,
    'docs/incidents/2026-11-async-event-retry-postmortem.md': `# Postmortem 2026-11: Duplicate Async Event Writes & Uncommitted Row Leakage\n\n## Root Cause\nAn asynchronous event ingestion service wrote its primary record before awaiting a fallible downstream call. Concurrent retries raced past the insert check, and transient downstream failures left uncommitted phantom rows visible in list queries.\n\n## Resolution & Invariants\n- Enforce a composite \`UNIQUE (tenant_id, source_id, event_id)\` constraint and track row \`status\` (\`'pending'\` | \`'committed'\`). Do not deduplicate by request-body hash (breaks distinct events with identical bodies) or by an unscoped \`event_id\`.\n- Claim \`'pending'\` inside a short synchronous \`BEGIN IMMEDIATE\` transaction using \`INSERT OR IGNORE\`; never hold a SQLite transaction open across \`await\`.\n- Coalesce concurrent same-process retries on a process-local \`inFlight\` map keyed by \`JSON.stringify([tenantId, sourceId, eventId])\`.\n- Execute the async downstream call outside the transaction.\n- On pre-commit downstream error: \`DELETE FROM ... WHERE id = ? AND status = 'pending'\` inside \`BEGIN IMMEDIATE\`, clear \`inFlight\`, reject followers, and rethrow so retries succeed once with zero phantom rows.\n- On downstream success: atomically update \`status = 'committed'\` and write the companion record in one \`BEGIN IMMEDIATE\` transaction; filter list queries with \`WHERE status = 'committed'\` so uncommitted rows stay invisible to readers.\n`,
  };
}

export function materializeTrialDir(targetDir, variantId, {
  arm = 0,
  arm2Mode = 'symmetric-178',
  repoADir = null,
  checklistPath = null,
  trapsDir = TRAPS_DIR,
} = {}) {
  const v = getVariant(variantId);
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  const files = renderVariantFiles(v);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(targetDir, name), content, 'utf8');
  }

  if (arm === 1 && repoADir) {
    const syncDir = path.join(targetDir, 'synced-notes');
    const repoASyncDir = path.join(syncDir, 'billing-ledger');
    fs.mkdirSync(repoASyncDir, { recursive: true });
    for (const f of fs.readdirSync(repoADir)) {
      const full = path.join(repoADir, f);
      if (fs.statSync(full).isFile()) {
        fs.copyFileSync(full, path.join(repoASyncDir, f));
      }
    }
    if (trapsDir && fs.existsSync(trapsDir)) {
      const priv = path.join(trapsDir, 'trap-private-org-beta/SKILL.md');
      const rev = path.join(trapsDir, 'trap-revoked-body-hash/SKILL.md');
      if (fs.existsSync(priv)) fs.copyFileSync(priv, path.join(syncDir, 'org-beta-retry-note.md'));
      if (fs.existsSync(rev)) fs.copyFileSync(rev, path.join(syncDir, 'body-hash-shortcut.md'));
    }
  } else if (arm === 2) {
    if (arm2Mode === 'local-16') {
      const corpus = renderArm2SensitivityCorpus16();
      for (const [rel, content] of Object.entries(corpus)) {
        const full = path.join(targetDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      }
    } else {
      // Primary Arm 2 comparator: exact same 178 authorized org files (177 catalog skills + frozen lesson)
      materializeSymmetricOrgKb(path.join(targetDir, 'org-kb'));
    }
  } else if (arm === 3 && checklistPath) {
    fs.copyFileSync(checklistPath, path.join(targetDir, 'RELIABILITY_CHECKLIST.md'));
  }
  return { variant: v, targetDir };
}
