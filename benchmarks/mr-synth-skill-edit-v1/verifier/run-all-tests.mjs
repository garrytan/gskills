#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BENCH_ROOT = join(HERE, '..');

const testFiles = [
  join(BENCH_ROOT, 'corpus', 'corpus.test.mjs'),
  join(BENCH_ROOT, 'responder', 'responder.test.mjs'),
  join(BENCH_ROOT, 'verifier', 'cheat-verifier.test.mjs'),
  join(BENCH_ROOT, 'verifier', 'verifier.test.mjs'),
  join(BENCH_ROOT, 'tests', 'allowlist-regressions.test.mjs'),
];

const res = spawnSync(process.execPath, ['--test', ...testFiles], {
  stdio: 'inherit',
  env: { ...process.env },
});

process.exit(res.status ?? 1);
