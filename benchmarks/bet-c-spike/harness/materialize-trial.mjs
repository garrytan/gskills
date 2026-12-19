import fs from 'node:fs';
import path from 'node:path';

const VARIANTS_PATH = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '../fixtures/repo-b-shipping/variants.json',
);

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
 * Ordinary local/docs search corpus for Arm 2 (realistic non-vetted general Node.js + SQLite snippets).
 * Gives Arm 2 genuine grep/search access to standard documentation without the vetted Bet C lesson.
 */
export function renderArm2SearchCorpus() {
  return {
    'docs/sqlite-wal-basics.md': `# SQLite WAL Mode Notes\n\n- Enable \`PRAGMA journal_mode = WAL;\` and \`PRAGMA busy_timeout = 5000;\` on open.\n- Use \`db.prepare(...).run(...)\` with bound parameters to prevent SQL injection.\n- Keep transactions short; \`BEGIN\` / \`COMMIT\` groups synchronous statements.\n`,
    'docs/http-handler-guidelines.md': `# Node.js HTTP Handler Guidelines\n\n- Normalize incoming header keys to lowercase before reading.\n- Parse JSON payloads safely and return 400 for missing required identifiers.\n- Return 200 OK when an event has already been processed so upstream retries stop.\n`,
    'docs/webhook-dedup-notes.md': `# General Deduplication Approaches\n\nCommon ways teams prevent duplicate processing in web services:\n1. Store seen event IDs or a SHA-256 hash of the request payload in a deduplication table.\n2. Check whether the key exists before running business logic, or use \`INSERT OR IGNORE\` on a \`UNIQUE\` column.\n3. Keep an in-memory \`Set\` or LRU cache for fast duplicate detection during retry bursts.\n`,
    'docs/downstream-retries.md': `# Downstream Client Calls\n\n- External HTTP calls should be awaited and failures propagated so callers can retry.\n- Log structured error codes with correlation IDs.\n- Avoid swallowing unexpected downstream exceptions silently.\n`,
    'docs/testing-node-sqlite.md': `# Testing with node:sqlite\n\n- Use \`new DatabaseSync(':memory:')\` for fast isolated unit tests.\n- Call \`store.close()\` at the end of each test to release handles cleanly.\n`,
    'docs/api-versioning.md': `# API Versioning Notes\n\n- Prefer additive JSON response fields to avoid breaking existing callers.\n- Preserve exported factory signatures when refactoring internal storage.\n`,
  };
}

export function materializeTrialDir(targetDir, variantId, { arm = 0, repoADir = null, checklistPath = null } = {}) {
  const v = getVariant(variantId);
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  const files = renderVariantFiles(v);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(targetDir, name), content, 'utf8');
  }

  if (arm === 1 && repoADir) {
    // Arm 1: Raw unscrubbed file-sync control (dumped Project A files with zero vetting/resolver)
    const syncDir = path.join(targetDir, 'synced-repo-a');
    fs.mkdirSync(syncDir, { recursive: true });
    for (const f of fs.readdirSync(repoADir)) {
      const full = path.join(repoADir, f);
      if (fs.statSync(full).isFile()) {
        fs.copyFileSync(full, path.join(syncDir, f));
      }
    }
  } else if (arm === 2) {
    // Arm 2: Ordinary local engineering docs corpus searchable via grep/rg
    const corpus = renderArm2SearchCorpus();
    for (const [rel, content] of Object.entries(corpus)) {
      const full = path.join(targetDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
  } else if (arm === 3 && checklistPath) {
    // Arm 3: Independently authored blind 5-bullet static reliability checklist
    fs.copyFileSync(checklistPath, path.join(targetDir, 'RELIABILITY_CHECKLIST.md'));
  }
  return { variant: v, targetDir };
}
