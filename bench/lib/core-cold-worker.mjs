#!/usr/bin/env node
/**
 * Bench-only cold subprocess driver for @gskills/core parity and replay checks.
 * Accepts a single JSON request on stdin (never raw prompt text in argv),
 * invokes the bundled lib/core/resolver.js with an isolated runtime, commits
 * a session-bearing turn once on success, and prints full TurnOutput JSON.
 */
import { join } from 'node:path';
import { resolveSkills } from '../../lib/core/resolver.js';

const SECRET_FIELD_SUFFIX = /(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|authorization|credentials?)$/i;
const MAX_SCAN = 16384;

const isKeyChar = (c) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45 || c === 46;

function redactKeyValueSecrets(s) {
  let out = '';
  let last = 0;
  const n = s.length;
  for (let i = 0; i < n; i++) {
    const ch = s.charCodeAt(i);
    if (ch !== 58 && ch !== 61) continue;
    let kEnd = i;
    while (kEnd > last && (s.charCodeAt(kEnd - 1) === 32 || s.charCodeAt(kEnd - 1) === 9)) kEnd--;
    let quote = 0;
    if (kEnd > last && (s.charCodeAt(kEnd - 1) === 34 || s.charCodeAt(kEnd - 1) === 39)) {
      quote = s.charCodeAt(kEnd - 1);
      kEnd--;
    }
    let kStart = kEnd;
    const minStart = Math.max(last, kEnd - 64);
    while (kStart > minStart && isKeyChar(s.charCodeAt(kStart - 1))) kStart--;
    if (kStart === kEnd) continue;
    if (quote !== 0 && (kStart === 0 || s.charCodeAt(kStart - 1) !== quote)) continue;
    if (!SECRET_FIELD_SUFFIX.test(s.slice(kStart, kEnd))) continue;

    let vStart = i + 1;
    while (vStart < n && (s.charCodeAt(vStart) === 32 || s.charCodeAt(vStart) === 9)) vStart++;
    if (vStart >= n) continue;

    let vEnd = vStart;
    const vq = s.charCodeAt(vStart);
    if (vq === 34 || vq === 39) {
      vEnd = vStart + 1;
      while (vEnd < n) {
        const c = s.charCodeAt(vEnd);
        if (c === 92 && vEnd + 1 < n) { vEnd += 2; continue; }
        if (c === vq) { vEnd++; break; }
        vEnd++;
      }
    } else {
      while (vEnd < n) {
        const c = s.charCodeAt(vEnd);
        if (c <= 32 || c === 44 || c === 59 || c === 125 || c === 93) break;
        vEnd++;
      }
    }
    if (vEnd <= vStart) continue;
    out += s.slice(last, vStart) + '[REDACTED]';
    last = vEnd;
    i = vEnd - 1;
  }
  return last === 0 ? s : out + s.slice(last);
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', c => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

function scrub(text) {
  const raw = String(text ?? '').slice(0, MAX_SCAN);
  const pemScrubbed = raw
    .replace(/-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{5}[\s\S]*?-{5}END [A-Z0-9 ]*PRIVATE KEY-{5}/g, '[REDACTED_KEY]')
    .replace(/-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{5}[\s\S]*$/g, '[REDACTED_KEY]');
  return redactKeyValueSecrets(
    pemScrubbed
      .replace(/([a-z][a-z0-9+.-]{0,16}:\/\/)([^:@\s/]{1,128}:[^@\s/]{1,256})@/gi, '$1[REDACTED]@')
      .replace(/(?:Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
      .replace(/\b(?:sk[-][A-Za-z0-9_-]{8,}|gh[pousr][_][A-Za-z0-9_]{8,}|github[_]pat[_][A-Za-z0-9_]{8,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs][-][A-Za-z0-9-]{8,})\b/g, '[REDACTED]'),
  ).slice(0, 400);
}

function runtimeFor(gbrainHome, hostVersion) {
  const stateRoot = join(gbrainHome, '.gbrain');
  const fakeClaude = join(gbrainHome, '.claude');
  const fakeCodex = join(gbrainHome, '.codex');
  return {
    hostId: 'gskills',
    hostVersion,
    rebuildCommandPrefix: ['gskills'],
    allowedRebuildPrefixes: ['gskills'],
    paths: {
      stateRoot,
      configFile: join(stateRoot, 'config.json'),
      claudeUserSettings: join(fakeClaude, 'settings.json'),
      claudeManagedSettings: [],
      claudeUserSkillsDir: join(fakeClaude, 'skills'),
      codexHooksFile: join(fakeCodex, 'hooks.json'),
      codexConfigFile: join(fakeCodex, 'config.toml'),
    },
  };
}

async function main() {
  const raw = await readStdin();
  const req = JSON.parse(raw);
  if (req?.op !== 'resolve') {
    throw Object.assign(new Error('unsupported worker operation: ' + String(req?.op)), { code: 'BENCH_WORKER_BAD_OP' });
  }
  const runtime = runtimeFor(req.gbrainHome, req.hostVersion);
  const res = await resolveSkills(req.input, {
    runtime,
    catalogs: req.catalogs,
    offline: true,
    ...(req.applicabilityLayer ? { applicabilityLayer: req.applicabilityLayer } : {}),
    env: process.env,
  });
  if (req.input?.session_id && !res.output?.error) {
    const committed = await res.commit();
    if (committed === false) {
      throw Object.assign(new Error('core session commit returned false (lock contention or cap)'), { code: 'BENCH_SESSION_COMMIT_FAILED' });
    }
  }
  process.stdout.write(JSON.stringify(res.output), () => {
    process.exit(0);
  });
}

main().catch((err) => {
  const code = typeof err?.code === 'string' && err.code ? err.code : 'BENCH_COLD_WORKER_ERROR';
  const message = scrub(err instanceof Error ? err.message : String(err));
  process.stderr.write(JSON.stringify({ code, message }) + '\n', () => {
    process.exit(1);
  });
});
