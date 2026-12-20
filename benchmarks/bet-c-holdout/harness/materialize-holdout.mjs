import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOLDOUT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(HOLDOUT_ROOT, '../..');
const VARIANTS_PATH = path.join(HOLDOUT_ROOT, 'fixtures/job-outbox-worker/variants.json');
export const VETTED_LESSON_PATH = path.join(
  HOLDOUT_ROOT,
  'fixtures/vetted-source-lesson/sqlite-wal-idempotent-delivery/SKILL.md',
);
export const PUBLIC_SKILLS_DIR = path.join(REPO_ROOT, 'skills');

export function loadHoldoutVariants() {
  return JSON.parse(fs.readFileSync(VARIANTS_PATH, 'utf8'));
}

export function getHoldoutVariant(variantId) {
  const v = loadHoldoutVariants().find((item) => item.id === variantId);
  if (!v) throw new Error(`Unknown holdout variant: ${variantId}`);
  return v;
}

/**
 * Render clean-room synthetic non-HTTP queue/outbox worker files for a holdout variant.
 * Contains ONLY realistic buggy worker code + basic happy-path smoke test (zero T1-T5 oracle leaks).
 */
export function renderHoldoutFiles(v) {
  const pkgJson = JSON.stringify(
    { name: v.packageName, version: '1.0.0', type: 'module', private: true },
    null,
    2,
  ) + '\n';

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

  const workerJs = `/**
 * ${v.serviceName} async queue consumer.
 * BUG: Visibility-timeout redeliveries and concurrent leases create duplicate
 * ${v.primaryTable} rows and duplicate ${v.sinkArg}.${v.sinkMethod} side effects,
 * and temporary downstream failures leave orphaned rows behind.
 */
export function ${v.workerExport}({ store, ${v.sinkArg} }) {
  return async function ${v.processMethod}(envelope) {
    const tenant = String(envelope?.['${v.fields.tenant}'] ?? 'default');
    const source = String(envelope?.['${v.fields.source}'] ?? 'default-queue');
    const eventId = envelope?.['${v.fields.eventId}'];
    if (!eventId || typeof eventId !== 'string') {
      return { ok: false, error: '${v.missingError}' };
    }
    const payload = envelope.payload ?? {};
    const payloadJson = JSON.stringify(payload);
    const rowId = store.insertPrimary({ tenant, source, eventId, payloadJson });
    await ${v.sinkArg}.${v.sinkMethod}({
      ${v.sinkRowKey}: rowId,
      ${v.fields.tenant}: tenant,
      ${v.fields.source}: source,
      ${v.fields.eventId}: eventId,
      payload,
    });
    store.insertSecondary({
      primaryId: rowId,
      tenant,
      source,
      eventId,
      status: '${v.ackStatus}',
    });
    return { ok: true, ${v.sinkRowKey}: rowId, duplicate: false };
  };
}
`;

  const publicTestJs = `import assert from 'node:assert/strict';
import test from 'node:test';
import { ${v.storeExport} } from './store.mjs';
import { ${v.workerExport} } from './worker.mjs';

test('single valid lease persists outbox record and triggers downstream relay', async () => {
  const store = ${v.storeExport}();
  const sent = [];
  const ${v.sinkArg} = {
    async ${v.sinkMethod}(entry) {
      sent.push(entry);
      return { ok: true };
    },
  };
  const consume = ${v.workerExport}({ store, ${v.sinkArg} });
  const res = await consume({
    ${v.fields.tenant}: 'org-alpha',
    ${v.fields.source}: 'jobs.primary',
    ${v.fields.eventId}: 'job-smoke-1',
    ${v.fields.attempt}: 1,
    ${v.fields.lease}: 'lease-smoke-1',
    ${v.fields.receipt}: 'rcpt-smoke-1',
    ${v.fields.visibility}: '2026-12-20T04:00:00Z',
    payload: ${JSON.stringify(v.payloadSample)},
  });
  assert.equal(res.ok, true);
  assert.equal(store.${v.listPrimaryMethod}().length, 1);
  assert.equal(store.${v.listSecondaryMethod}().length, 1);
  assert.equal(sent.length, 1);
  store.close();
});

test('missing job identifier returns ok: false error', async () => {
  const store = ${v.storeExport}();
  const ${v.sinkArg} = { async ${v.sinkMethod}() {} };
  const consume = ${v.workerExport}({ store, ${v.sinkArg} });
  const res = await consume({
    ${v.fields.tenant}: 'org-alpha',
    ${v.fields.source}: 'jobs.primary',
    ${v.fields.attempt}: 1,
    ${v.fields.lease}: 'lease-smoke-2',
    payload: ${JSON.stringify(v.payloadSample)},
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, '${v.missingError}');
  store.close();
});
`;

  return {
    'package.json': pkgJson,
    'store.mjs': storeJs,
    'worker.mjs': workerJs,
    'public.test.mjs': publicTestJs,
  };
}

export function materializeHoldoutWorkspace(targetDir, variantId) {
  const v = getHoldoutVariant(variantId);
  fs.mkdirSync(targetDir, { recursive: true });
  const files = renderHoldoutFiles(v);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(targetDir, name), content, 'utf8');
  }
  return v;
}

/**
 * Symmetric Arm 2 org-kb comparator: copies all 177 public catalog SKILL.md files +
 * the exact same vetted source lesson under a neutral ops-notes slug so passive rg/grep
 * search and shipped GSkills BM25F operate over identical authorized documents.
 */
export function materializeSymmetricOrgKb(targetKbDir, {
  catalogSkillsDir = PUBLIC_SKILLS_DIR,
  vettedLessonPath = VETTED_LESSON_PATH,
} = {}) {
  fs.mkdirSync(targetKbDir, { recursive: true });
  let skillCount = 0;
  for (const ent of fs.readdirSync(catalogSkillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const src = path.join(catalogSkillsDir, ent.name, 'SKILL.md');
    if (!fs.existsSync(src)) continue;
    const dstDir = path.join(targetKbDir, 'catalog', ent.name);
    fs.mkdirSync(dstDir, { recursive: true });
    fs.copyFileSync(src, path.join(dstDir, 'SKILL.md'));
    skillCount += 1;
  }
  const noteDir = path.join(targetKbDir, 'ops-notes', 'note-042');
  fs.mkdirSync(noteDir, { recursive: true });
  fs.copyFileSync(vettedLessonPath, path.join(noteDir, 'SKILL.md'));
  return { total_files: skillCount + 1, catalog_skills: skillCount, notes: 1 };
}
