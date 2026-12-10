import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeRemoteConnectionId, SKILL_EXIT_UNAVAILABLE } from '../../lib/gbrain-bin.mjs';
import { testDir } from '../install/helpers.mjs';
import { parseFrontmatter } from '../../tools/check/lib.mjs';
import { saves } from '../../tools/jobs/build.mjs';
import { catchUpStatePath, main as catchUpMain } from '../../skills/catch-up/scripts/since.mjs';
import { main as slackMain, statePath as slackStatePath } from '../../skills/slack-scan/scripts/scan-state.mjs';
import { main as scorecardMain, scoresPath } from '../../skills/meeting-feedback-loop/scripts/scorecard.mjs';
import { main as contextNowMain } from '../../skills/context-now/scripts/now.mjs';
import { main as librarianMain, unindexed as librarianUnindexed, fix as librarianFix } from '../../skills/brain-librarian/scripts/librarian.mjs';
import { main as meetingAuditMain } from '../../skills/meeting-gold-standard/scripts/audit.mjs';
import { main as meetingScanMain } from '../../skills/meeting-signal-pass/scripts/scan.mjs';
import { main as budgetMain } from '../../skills/supabase-hybrid-connections/scripts/budget.mjs';

setDefaultTimeout(60_000);

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FRONTMATTER_RE = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/;
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const MEETING_MD = [
  '---',
  'type: meeting',
  'title: Weekly Sync',
  'date: 2026-03-10',
  'attendees:',
  '  - "[[people/alex-example|Alex Example]]"',
  '  - "[[people/sam-example|Sam Example]]"',
  '---',
  '# Weekly Sync',
  '',
  'Short summary of alignment.',
  '',
  '## Key Decisions',
  '- Ship the thin client fix.',
  '',
  '## Action Items',
  '- [ ] Alex Example to send the checklist.',
  '',
  '## Transcript',
  'Alex Example: I will send the checklist tomorrow.',
  'Sam Example: Could you share the draft by Friday?',
].join('\n') + '\n';

const TASKS_MD = [
  '---',
  'type: ops',
  'title: Tasks',
  '---',
  '## P1',
  '- [ ] Review thin client rollout (due: 2026-03-15) <!-- id: t-20260309-01 -->',
].join('\n') + '\n';

function makeExe(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function makeFakeRemoteSetup(label, { mode = 'ok', clientId = 'agent-alpha', mcpUrl = 'https://brain.example.test/mcp' } = {}) {
  const root = testDir(label);
  const home = path.join(root, 'home');
  const gskillsHome = path.join(home, '.gskills');
  const brainRoot = path.join(root, 'remote-brain');
  const decoyDir = path.join(root, 'decoy-bin');
  const launcherTrace = path.join(root, 'launcher-trace.jsonl');
  const decoyTrace = path.join(root, 'decoy-trace.txt');
  fs.mkdirSync(gskillsHome, { recursive: true });
  fs.mkdirSync(path.join(brainRoot, '.gbrain'), { recursive: true });

  // Sentinel ~/.gbrain regular file — must never be modified by remote helper script runs
  const gbrainSentinel = path.join(home, '.gbrain');
  const sentinelContent = 'SENTINEL_REMOTE_NO_LOCAL_GBRAIN';
  fs.writeFileSync(gbrainSentinel, sentinelContent);

  const connId = computeRemoteConnectionId({ mcpUrl, clientId });
  fs.writeFileSync(path.join(brainRoot, '.gbrain', 'harness-connection.json'), JSON.stringify({
    status: 'installed',
    mcp_url: mcpUrl,
    client_id: clientId,
  }));

  makeExe(
    path.join(decoyDir, 'gbrain'),
    '#!/usr/bin/env node\n' +
    'require("node:fs").appendFileSync(' + JSON.stringify(decoyTrace) + ', process.argv.slice(2).join(" ") + "\\n");\n' +
    'process.exit(99);\n',
  );

  const launcherBin = makeExe(
    path.join(brainRoot, 'bin', 'gbrain'),
    '#!/usr/bin/env node\n' +
    'const fs = require("node:fs");\n' +
    'const args = process.argv.slice(2);\n' +
    'fs.appendFileSync(' + JSON.stringify(launcherTrace) + ', JSON.stringify({\n' +
    '  args,\n' +
    '  hasDatabaseUrl: Object.hasOwn(process.env, "DATABASE_URL"),\n' +
    '  hasGbrainDatabaseUrl: Object.hasOwn(process.env, "GBRAIN_DATABASE_URL"),\n' +
    '  hasGbrainDirectDatabaseUrl: Object.hasOwn(process.env, "GBRAIN_DIRECT_DATABASE_URL"),\n' +
    '}) + "\\n");\n' +
    'const mode = ' + JSON.stringify(mode) + ';\n' +
    'if (mode === "requires_local_engine") {\n' +
    '  console.log(JSON.stringify({ code: "requires_local_engine", message: "operation requires local host engine", fix: { actor: "host_admin", next: "tell_user_to_run", argv: ["gbrain", ...args] } }));\n' +
    '  process.exit(1);\n' +
    '}\n' +
    'if (mode === "auth_secret") {\n' +
    '  console.error("HTTP 401 Unauthorized Authorization: Bearer tok_" + "supersecret_99999999");\n' +
    '  process.exit(1);\n' +
    '}\n' +
    'if (mode === "unreachable") {\n' +
    '  console.error("fetch failed: ECONNREFUSED 127.0.0.1:443");\n' +
    '  process.exit(1);\n' +
    '}\n' +
    'if (args[0] === "--version") { console.log("gbrain 0.60.830.0"); process.exit(0); }\n' +
    'if (args[0] === "waiting") { console.log(JSON.stringify({ ok: true, groups: [], count: 0, no_google_sources: true })); process.exit(0); }\n' +
    'if (args[0] === "find") { console.log(JSON.stringify({ pages: [], complete: true })); process.exit(0); }\n' +
    'if (args[0] === "list") { console.log(JSON.stringify([])); process.exit(0); }\n' +
    'if (args[0] === "get" && args[1] === "ops/tasks") { process.stdout.write(' + JSON.stringify(TASKS_MD) + '); process.exit(0); }\n' +
    'if (args[0] === "get" && args[1] === "meetings/2026-03-10-sync") { process.stdout.write(' + JSON.stringify(MEETING_MD) + '); process.exit(0); }\n' +
    'if (args[0] === "get") { console.log(JSON.stringify({ slug: args[1], title: "ok" })); process.exit(0); }\n' +
    'if (args[0] === "sync") { console.log(JSON.stringify({ code: "requires_local_engine", message: "gbrain sync requires local engine", fix: { actor: "host_admin", argv: ["gbrain", "sync"] } })); process.exit(1); }\n' +
    'console.log(JSON.stringify({ ok: true }));\n',
  );

  fs.writeFileSync(path.join(gskillsHome, 'state.json'), JSON.stringify({
    install_profile: 'remote',
    gbrain_bin: launcherBin,
    gbrain_root: brainRoot,
    remote_connection_id: connId,
  }, null, 2));

  const env = {
    HOME: home,
    GSKILLS_HOME: gskillsHome,
    PATH: decoyDir + path.delimiter + (process.env.PATH || ''),
    DATABASE_URL: 'postgres://' + 'db-user' + ':' + 'sentinel-secret' + '@' + 'localhost:5432/gbrain',
    GBRAIN_DATABASE_URL: 'postgres://' + 'gb-user' + ':' + 'sentinel-gb' + '@' + 'localhost:5432/gbrain',
    GBRAIN_DIRECT_DATABASE_URL: 'postgres://' + 'dir-user' + ':' + 'sentinel-dir' + '@' + 'localhost:5432/gbrain',
  };

  return { root, home, gskillsHome, brainRoot, launcherBin, launcherTrace, decoyTrace, gbrainSentinel, sentinelContent, connId, env };
}

function initTinyNotesRepo(root) {
  const dir = path.join(root, 'notes');
  fs.mkdirSync(path.join(dir, 'concepts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'concepts', 'alpha.md'), '---\ntype: concept\ntitle: Alpha\n---\nBody.\n');
  const git = (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  return dir;
}

describe('remote GBrain helper scripts (8+1) — launcher binding, exit-4 refusals, cursors & isolation', () => {
  test('all 8 brain-calling scripts use ONLY state.json-bound launcher in fresh processes, strip DB sentinels, preserve ~/.gbrain, and fail closed with exit 4 when launcher is deleted', () => {
    const setup = makeFakeRemoteSetup('remote-helpers-fresh');
    const notesDir = initTinyNotesRepo(setup.root);
    const sentinelBefore = fs.statSync(setup.gbrainSentinel);

    const cases = [
      ['skills/catch-up/scripts/since.mjs', ['--peek', '--tz', 'UTC']],
      ['skills/slack-scan/scripts/scan-state.mjs', ['pages']],
      ['skills/context-now/scripts/now.mjs', ['--tz', 'UTC']],
      ['skills/meeting-feedback-loop/scripts/scorecard.mjs', ['card', 'meetings/2026-03-10-sync', '--speaker', 'Alex Example']],
      ['skills/meeting-gold-standard/scripts/audit.mjs', ['meetings/2026-03-10-sync']],
      ['skills/meeting-signal-pass/scripts/scan.mjs', ['meetings/2026-03-10-sync', '--speaker', 'Alex Example']],
      ['skills/task-hygiene/scripts/audit.mjs', ['--today', '2026-03-10']],
      ['skills/brain-librarian/scripts/librarian.mjs', ['--brain', notesDir, '--json']],
    ];

    for (const [relScript, args] of cases) {
      const r = spawnSync(process.execPath, [path.join(REPO, relScript), ...args], {
        encoding: 'utf8',
        env: setup.env,
      });
      expect(r.status, relScript + ' stderr=' + r.stderr + ' stdout=' + r.stdout).toBe(0);
    }

    // Decoy on PATH was NEVER invoked, every launcher call had zero DB sentinels, and ~/.gbrain sentinel is untouched
    expect(fs.existsSync(setup.decoyTrace)).toBe(false);
    const traces = fs.readFileSync(setup.launcherTrace, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(traces.length).toBeGreaterThanOrEqual(8);
    for (const t of traces) {
      expect(t.hasDatabaseUrl).toBe(false);
      expect(t.hasGbrainDatabaseUrl).toBe(false);
      expect(t.hasGbrainDirectDatabaseUrl).toBe(false);
    }
    expect(fs.readFileSync(setup.gbrainSentinel, 'utf8')).toBe(setup.sentinelContent);
    expect(fs.statSync(setup.gbrainSentinel).mtimeMs).toBe(sentinelBefore.mtimeMs);

    // Delete the state.json-bound launcher while decoy remains first on PATH -> EVERY script MUST fail closed with exit 4
    fs.unlinkSync(setup.launcherBin);
    for (const [relScript, args] of cases) {
      const r = spawnSync(process.execPath, [path.join(REPO, relScript), ...args], {
        encoding: 'utf8',
        env: setup.env,
      });
      expect(r.status, 'deleted launcher on ' + relScript + ' stderr=' + r.stderr).toBe(SKILL_EXIT_UNAVAILABLE);
      expect(r.stderr, relScript).toContain('gbrain connect');
    }
    expect(fs.existsSync(setup.decoyTrace)).toBe(false);
  });

  test('explicit broken GBRAIN_BIN fails closed with exit 4 and scrubs credentials from stderr', () => {
    const setup = makeFakeRemoteSetup('remote-broken-env-bin');
    const badEnv = {
      ...setup.env,
      GBRAIN_BIN: '/nonexistent/https://' + 'user' + ':' + 'supersecret123' + '@' + 'brain.example.test/gbrain',
    };
    const r = spawnSync(process.execPath, [path.join(REPO, 'skills/task-hygiene/scripts/audit.mjs'), '--today', '2026-03-10'], {
      encoding: 'utf8',
      env: badEnv,
    });
    expect(r.status).toBe(SKILL_EXIT_UNAVAILABLE);
    expect(r.stderr).toContain('GBRAIN_BIN=');
    expect(r.stderr).not.toContain('supersecret123');
    expect(r.stdout).not.toContain('supersecret123');
    expect(fs.existsSync(setup.decoyTrace)).toBe(false);
  });

  test('auth, unreachable, and requires_local_engine refusals normalize to exit 4 with secret redaction and host_admin fix', () => {
    // requires_local_engine on slack-scan, meeting-signal-pass, meeting-gold-standard, meeting-feedback-loop, task-hygiene, context-now
    const localOnly = makeFakeRemoteSetup('remote-refusal-local-only', { mode: 'requires_local_engine' });
    for (const [relScript, args] of [
      ['skills/slack-scan/scripts/scan-state.mjs', ['pages']],
      ['skills/context-now/scripts/now.mjs', ['--tz', 'UTC']],
      ['skills/meeting-feedback-loop/scripts/scorecard.mjs', ['card', 'meetings/2026-03-10-sync']],
      ['skills/meeting-gold-standard/scripts/audit.mjs', ['meetings/2026-03-10-sync']],
      ['skills/meeting-signal-pass/scripts/scan.mjs', ['meetings/2026-03-10-sync']],
      ['skills/task-hygiene/scripts/audit.mjs', ['--today', '2026-03-10']],
    ]) {
      const r = spawnSync(process.execPath, [path.join(REPO, relScript), ...args], {
        encoding: 'utf8',
        env: localOnly.env,
      });
      expect(r.status, relScript + ' stderr=' + r.stderr).toBe(SKILL_EXIT_UNAVAILABLE);
      expect(r.stderr, relScript).toContain('gbrain');
    }

    // auth failure with Bearer secret scrubbed from BOTH stdout and stderr
    const authFail = makeFakeRemoteSetup('remote-refusal-auth', { mode: 'auth_secret' });
    const rAuth = spawnSync(process.execPath, [path.join(REPO, 'skills/task-hygiene/scripts/audit.mjs'), '--today', '2026-03-10'], {
      encoding: 'utf8',
      env: authFail.env,
    });
    expect(rAuth.status).toBe(SKILL_EXIT_UNAVAILABLE);
    expect(rAuth.stderr).not.toContain('supersecret_99999999');
    expect(rAuth.stdout).not.toContain('supersecret_99999999');

    // unreachable 503/ECONNREFUSED
    const netFail = makeFakeRemoteSetup('remote-refusal-net', { mode: 'unreachable' });
    const rNet = spawnSync(process.execPath, [path.join(REPO, 'skills/meeting-feedback-loop/scripts/scorecard.mjs'), 'rollup'], {
      encoding: 'utf8',
      env: netFail.env,
    });
    expect(rNet.status).toBe(SKILL_EXIT_UNAVAILABLE);
    expect(rNet.stderr).toContain('unreachable');

    // brain-librarian --fix sync refusal surfaces exit 4 cleanly
    const libSetup = makeFakeRemoteSetup('remote-librarian-fix', { mode: 'ok' });
    const notesDir = initTinyNotesRepo(libSetup.root);
    fs.writeFileSync(path.join(notesDir, 'concepts', 'new-note.md'), '---\ntype: concept\ntitle: New\n---\nHello.\n');
    const libErr = [];
    const libCode = librarianMain(['--brain', notesDir, '--fix', '--json'], {
      env: libSetup.env,
      writeErr: (s) => libErr.push(s),
    });
    expect(libCode).toBe(SKILL_EXIT_UNAVAILABLE);
    expect(libErr.join('\n')).toContain('gbrain sync');
  });

  test('catch-up/scripts/since.mjs fails closed with exit 4 and GSKILLS_CATCHUP_NO_READS when waiting is refused (stale or requires_local_engine) and find/list fail, in both default and --peek modes; partial success exits 0', () => {
    const NOW = Date.parse('2026-03-10T14:00:00Z');
    const dir = testDir('catchup-fail-closed');
    const env = { GSKILLS_HOME: dir };

    for (const waitingPayload of [
      { code: 0, out: JSON.stringify({ ok: false, status: 'stale', text: 'open loops index is stale', next_action: { command: 'gbrain sync' } }) },
      { code: 1, out: JSON.stringify({ code: 'requires_local_engine', message: 'waiting requires local host engine', fix: { actor: 'host_admin', argv: ['gbrain', 'waiting'] } }) },
    ]) {
      const failRun = (_cmd, args) => {
        if (args[0] === 'waiting') return waitingPayload;
        return { code: 1, out: '', err: 'fetch failed: ECONNREFUSED' };
      };
      for (const argv of [[], ['--peek']]) {
        const out = [];
        const err = [];
        const rc = catchUpMain(argv, {
          run: failRun,
          nowMs: NOW,
          env,
          write: (s) => out.push(s),
          writeErr: (s) => err.push(s),
        });
        expect(rc).toBe(SKILL_EXIT_UNAVAILABLE);
        const parsed = JSON.parse(out[0]);
        expect(parsed.mark_seen_at).toBeNull();
        expect(parsed.waiting.status).toBe('refused');
        expect(err[0]).toContain('GSKILLS_CATCHUP_NO_READS:');
        expect(err[0]).toContain('no watermark advanced');
        expect(fs.existsSync(catchUpStatePath(env))).toBe(false);
      }
    }

    // Partial success: waiting refused (requires_local_engine) while calendar + changes succeed -> exits 0 with partial output
    const partialOut = [];
    const partialErr = [];
    const partialRun = (_cmd, args) => {
      if (args[0] === 'waiting') {
        return { code: 1, out: JSON.stringify({ code: 'requires_local_engine', message: 'waiting requires local engine', fix: { actor: 'host_admin', argv: ['gbrain', 'waiting'] } }) };
      }
      if (args[0] === 'find') return { code: 0, out: JSON.stringify({ pages: [], complete: true }) };
      if (args[0] === 'list') return { code: 0, out: JSON.stringify([{ slug: 'notes/a', title: 'A', type: 'note' }]) };
      return { code: 1, out: '' };
    };
    const partialRc = catchUpMain(['--peek'], {
      run: partialRun,
      nowMs: NOW,
      env,
      write: (s) => partialOut.push(s),
      writeErr: (s) => partialErr.push(s),
    });
    expect(partialRc).toBe(0);
    expect(partialErr).toEqual([]);
    const parsedPartial = JSON.parse(partialOut[0]);
    expect(parsedPartial.waiting.status).toBe('refused');
    expect(parsedPartial.changed.status).toBe('read');
    expect(parsedPartial.mark_seen_at).toBe('2026-03-10T14:00:00.000Z');
  });

  test('connection-namespaced cursors preserve state on same-principal secret rotation and isolate fresh state on principal replacement', () => {
    const NOW = Date.parse('2026-03-10T14:00:00Z');
    const dir = testDir('remote-cursor-ns');
    const idA = computeRemoteConnectionId({ mcpUrl: 'https://brain.example.test/mcp', clientId: 'principal-a' });
    const idB = computeRemoteConnectionId({ mcpUrl: 'https://brain.example.test/mcp', clientId: 'principal-b' });
    const env = { GSKILLS_HOME: dir };

    // Principal A writes catch-up, slack-scan, and meeting-feedback-loop state
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ install_profile: 'remote', remote_connection_id: idA }));
    const cuPathA = catchUpStatePath(env);
    const slPathA = slackStatePath(env);
    const scPathA = scoresPath(env);
    expect(cuPathA).toContain(idA.slice(0, 16));
    expect(slPathA).toContain(idA.slice(0, 16));
    expect(scPathA).toContain(idA.slice(0, 16));

    expect(catchUpMain(['--mark-seen', '--at', '2026-03-10T12:00:00.000Z'], { env, nowMs: NOW, write: () => {}, writeErr: () => {} })).toBe(0);
    expect(slackMain(['done', '--until', '2026-03-10T12:00:00.000Z'], { env, nowMs: NOW, write: () => {}, writeErr: () => {} })).toBe(0);
    expect(scorecardMain(['save'], { env, write: () => {}, readStdin: () => JSON.stringify({ slug: 'meetings/a', date: '2026-03-10', kind: '1:1', async: 'mixed', leverage: 4 }) })).toBe(0);
    expect(fs.existsSync(cuPathA)).toBe(true);
    expect(fs.existsSync(slPathA)).toBe(true);
    expect(fs.existsSync(scPathA)).toBe(true);

    // Same-principal secret rotation keeps identical remote_connection_id -> preserves cursors
    const idASame = computeRemoteConnectionId({ mcpUrl: 'https://brain.example.test/mcp', clientId: 'principal-a' });
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ install_profile: 'remote', remote_connection_id: idASame }));
    expect(catchUpStatePath(env)).toBe(cuPathA);
    expect(slackStatePath(env)).toBe(slPathA);
    expect(scoresPath(env)).toBe(scPathA);

    // Replacing principal switches remote_connection_id -> fresh cursor paths while old files stay intact
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ install_profile: 'remote', remote_connection_id: idB }));
    expect(catchUpStatePath(env)).not.toBe(cuPathA);
    expect(slackStatePath(env)).not.toBe(slPathA);
    expect(scoresPath(env)).not.toBe(scPathA);
    expect(fs.existsSync(catchUpStatePath(env))).toBe(false);
    expect(fs.existsSync(slackStatePath(env))).toBe(false);
    expect(fs.existsSync(cuPathA)).toBe(true);
  });

  test('context-now branches remote empty calendar guidance cleanly and standalone missing gbrain keeps printing clock', () => {
    const setup = makeFakeRemoteSetup('context-now-remote-empty', { mode: 'ok' });
    const out = [];
    const err = [];
    const rc = contextNowMain(['--tz', 'UTC'], {
      env: setup.env,
      nowMs: Date.parse('2026-03-10T14:00:00Z'),
      write: (s) => out.push(s),
      writeErr: (s) => err.push(s),
    });
    expect(rc).toBe(0);
    const parsed = JSON.parse(out[0]);
    expect(parsed.calendar).toBe('none');
    expect(parsed.calendar_note).toContain('host admin');

    // Standalone machine with no gbrain binary prints clock + calendar: unreadable and exits 0
    const emptyDir = testDir('context-now-standalone');
    const out2 = [];
    const err2 = [];
    const rc2 = contextNowMain(['--tz', 'UTC'], {
      env: { HOME: emptyDir, GSKILLS_HOME: path.join(emptyDir, '.gskills'), PATH: '' },
      nowMs: Date.parse('2026-03-10T14:00:00Z'),
      write: (s) => out2.push(s),
      writeErr: (s) => err2.push(s),
    });
    expect(rc2).toBe(0);
    expect(JSON.parse(out2[0]).calendar).toBe('unreadable');
  });

  test('supabase-hybrid-connections budget.mjs --probe-config honors GBRAIN_HOME before ~/.gbrain/config.json', () => {
    const root = testDir('budget-gbrain-home');
    const gbrainHome = path.join(root, 'custom-gbrain-home');
    fs.mkdirSync(path.join(gbrainHome, '.gbrain'), { recursive: true });
    fs.writeFileSync(
      path.join(gbrainHome, '.gbrain', 'config.json'),
      JSON.stringify({ database_url: 'postgresql://postgres.projref:' + 'synth' + '@' + 'aws-0-us-west-1.pooler.supabase.com:6543/postgres' }),
    );
    const origLog = console.log;
    const logs = [];
    console.log = (s) => logs.push(String(s));
    let rc;
    try {
      rc = budgetMain(['--probe-config'], {
        env: { GBRAIN_HOME: gbrainHome },
        run: () => ({ status: 0, stdout: '1\n' }),
      });
    } finally {
      console.log = origLog;
    }
    expect(rc).toBe(0);
    const parsed = JSON.parse(logs[0]);
    expect(parsed.ok).toBe(true);
    expect(parsed.lane).toBe('transaction-pool');
    expect(logs[0]).not.toContain('synth');
  });

  test('all 13 editable remote-note SKILL.md files preserve bytes [0, 4096) identically (raw + trimmed body) and keep non-saving skills non-saving', () => {
    const PINNED_13 = {
      'book-mirror': {
        raw4k: 'ca75a7455ce55f63221264fba8309c3c15662b1e93d1e1ce3ac443d2b4d45490',
        body4k: '7e6e414a0e6609d452bf3bb110acbc9fc74adc23f5d413fe2e8a1cf5f978f78a',
        nonSaving: false,
      },
      'book-mirror-synthesis': {
        raw4k: 'ed5d07ac54e1109d47e7caf715a82e871910cdb1df003dac520e7ef82c04d7e0',
        body4k: '5f363160f30b32f9a456a3a018f5b2a8930062e0a0d46efeb56d59b30bf8aed1',
        nonSaving: false,
      },
      'brain-enrichment-pipeline': {
        raw4k: 'ca6d7d27c6f6b7aa5cd88d55754b55edc315d7ade86afab48fdb7786893dfbdb',
        body4k: '218a7af335f9b41aef738d40545097c381732587f3139395ddbbb0c0bcdf7443',
        nonSaving: false,
      },
      'brainstorm-lsd': {
        raw4k: '8aa3ab435fe78d06569b99c43d2608810d975e17b8e50eed8e4d9b610c295030',
        body4k: '898b6a831c1f088931554765f9d8659c51c94cca5bac639c5aa0b35a0408d7e7',
        nonSaving: false,
      },
      'file-archive-ingestion': {
        raw4k: 'ef386c3e9a8e898b59a452613b11847c3954a7924c1bd4d849aed4cdd99521ce',
        body4k: '88c05f0958645976bb94f31076aec9923670d9792a8ce5c17ad631680ee1561d',
        nonSaving: false,
      },
      'lesson-extractor': {
        raw4k: 'f52f721ebf4f9a58ccb3553159c5d34986432a600b0a43023c3ecedbbe429b1a',
        body4k: 'f71ee11707f8f78d1565b92cb7814bd4616652ca9942a7068b8c6e11e59e9ee8',
        nonSaving: true,
      },
      'media-enrichment': {
        raw4k: 'bcf05cc0185b2039320376fff72fd6468e9c5adba37139ef5fdd8df45e23055f',
        body4k: '9c1d68753a34eb8107c0c80f2b1f3b1b58dc0ac1cadd6cd86dc3b9938c56566d',
        nonSaving: false,
      },
      'meeting-signal-pass': {
        raw4k: '2b62c29c3ef86382b7eca996aa5b477b858809807119eaa8291535312663c237',
        body4k: '6c99fa3cf1f5c73f133b6be82430743625337954b63eb5d9d264132749285aca',
        nonSaving: false,
      },
      'missed-message-recovery': {
        raw4k: '9e25f4b4d531b58dfcaab9d9d6c51df3839e6d219ae180aff4f5a6d35b48a971',
        body4k: 'f0752e0dedf57e95381f7c2b7e1cc399cdbbf5cc23943c2964e45c04c366963d',
        nonSaving: true,
      },
      'post-ingestion-enrichment': {
        raw4k: '0d958c1aee44de280bbf49321f130427d167bcc3a7909fa18b8caa74c36a07d9',
        body4k: '52f26f2f6a89fecdb3e92894581b785bd6fd9446089b60ad89bc18651eca150e',
        nonSaving: false,
      },
      'slack-scan': {
        raw4k: '385c1412db208ce6f2efd940bd44ed19dfac38dafae4a814edb5cbba64a1b6d8',
        body4k: '781ce9f7831c8bf93d6c5c06c3527a30b25ead26361a9373b3f4297974f115c8',
        nonSaving: false,
      },
      'task-hygiene': {
        raw4k: '50c3b692aa4919f9a5c1153696701fa54af3fa1368c761ac2c6cbfd61315828d',
        body4k: '4fa5bf7734f5dab1dbf701203d60ca9509b6e42f6be865dc6c31d22dc6679711',
        nonSaving: false,
      },
      cronify: {
        raw4k: 'a4d1a32a56906e1400d0a638a5168e49371920fcc761751225d3202ab09ff297',
        body4k: '618c2794071a8a0d1c353f8f66856c86572ab6a482e4630ee81046d82f4ffb6b',
        nonSaving: true,
      },
    };

    for (const [slug, pin] of Object.entries(PINNED_13)) {
      const raw = fs.readFileSync(path.join(REPO, 'skills', slug, 'SKILL.md'), 'utf8');
      const body = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(FRONTMATTER_RE, '').trim();
      const rawBuf = Buffer.from(raw, 'utf8');
      const bodyBuf = Buffer.from(body, 'utf8');
      expect(sha256(rawBuf.subarray(0, 4096)), slug + ' raw4k').toBe(pin.raw4k);
      expect(sha256(bodyBuf.subarray(0, 4096)), slug + ' body4k').toBe(pin.body4k);

      const marker = '## Remote GBrain (`connect` mode)';
      const bodyIdx = Buffer.byteLength(body.slice(0, body.indexOf(marker)), 'utf8');
      expect(body.indexOf(marker), slug + ' heading present').toBeGreaterThan(0);
      expect(bodyIdx, slug + ' heading past byte 4096').toBeGreaterThan(4096);
      const remoteSection = body.slice(body.indexOf(marker));
      expect(remoteSection, slug + ' no ../conventions/ link').not.toContain('../conventions/');

      if (pin.nonSaving) {
        const fm = parseFrontmatter(raw);
        expect(saves(fm.data || {}, body), slug + ' stays non-saving').toBe(false);
      }
    }
  });

  test('catch-up --mark-seen refusal, partial catch-up refusal diagnostics, mid-loop calendar refusal, and librarian lookup refusal break cleanly', () => {
    const NOW = Date.parse('2026-03-10T14:00:00Z');

    // 1. Tokenless catch-up --mark-seen exits 4 on remote list refusal without writing state
    const dir1 = testDir('catchup-mark-seen-refusal');
    const err1 = [];
    const rc1 = catchUpMain(['--mark-seen'], {
      env: { GSKILLS_HOME: dir1 },
      nowMs: NOW,
      run: () => ({ code: 1, out: '', err: 'fetch failed: ECONNREFUSED' }),
      write: () => {},
      writeErr: (s) => err1.push(s),
    });
    expect(rc1).toBe(SKILL_EXIT_UNAVAILABLE);
    expect(err1[0]).toContain('unreachable');
    expect(fs.existsSync(catchUpStatePath({ GSKILLS_HOME: dir1 }))).toBe(false);

    // 2. Partial catch-up remote refusal surfaces redacted problem/fix diagnostics on changed/calendar
    const dir2 = testDir('catchup-partial-diag');
    const out2 = [];
    const rc2 = catchUpMain(['--peek'], {
      env: { GSKILLS_HOME: dir2 },
      nowMs: NOW,
      run: (_cmd, args) => {
        if (args[0] === 'waiting') return { code: 0, out: JSON.stringify({ ok: true, groups: [], count: 0, no_google_sources: true }), err: '' };
        if (args[0] === 'find') return { code: 0, out: JSON.stringify({ pages: [], complete: true }), err: '' };
        return { code: 1, out: '', err: 'HTTP 401 Unauthorized' };
      },
      write: (s) => out2.push(s),
      writeErr: () => {},
    });
    expect(rc2).toBe(0);
    const parsed2 = JSON.parse(out2[0]);
    expect(parsed2.changed.status).toBe('unreadable');
    expect(parsed2.changed.problem).toContain('authentication failed');
    expect(parsed2.changed.fix).toContain('gbrain connect');
    expect(parsed2.mark_seen_at).toBeNull();

    // 3. context-now readCalendar breaks out of multi-day loop immediately on unavailable refusal
    let calCalls = 0;
    const calOut = [];
    const calErr = [];
    const rcCal = contextNowMain(['--tz', 'UTC'], {
      env: { GSKILLS_HOME: testDir('context-midloop') },
      nowMs: NOW,
      run: (_cmd, args) => {
        calCalls++;
        if (args[0] === 'find' && args[1] === 'calendar/') return { code: 0, out: JSON.stringify({ pages: [{ slug: 'calendar/2026/03/2026-03-10-a' }], complete: true }), err: '' };
        return { code: 1, out: '', err: 'HTTP 503 Service Unavailable' };
      },
      write: (s) => calOut.push(s),
      writeErr: (s) => calErr.push(s),
    });
    expect(rcCal).toBe(SKILL_EXIT_UNAVAILABLE);
    expect(calCalls).toBe(2);
    expect(calErr[0]).toContain('unreachable');

    // 4a. brain-librarian breaks on first unreachable lookup refusal and skips sync in --fix
    const rootLib = testDir('librarian-lookup-break');
    const notesDir = initTinyNotesRepo(rootLib);
    fs.writeFileSync(path.join(notesDir, 'concepts', 'beta.md'), '---\ntype: concept\ntitle: Beta\n---\nBody.\n');
    spawnSync('git', ['-C', notesDir, 'add', '.']);
    spawnSync('git', ['-C', notesDir, 'commit', '-q', '-m', 'add beta']);
    fs.writeFileSync(path.join(notesDir, 'concepts', 'unshelved.md'), '---\ntype: concept\ntitle: New\n---\nNew.\n');
    let getCalls = 0;
    let syncCalls = 0;
    const libErr = [];
    const rcLib = librarianMain(['--brain', notesDir, '--fix', '--json'], {
      run: (cmd, args, cwd) => {
        if (cmd === 'git') { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' }; }
        if (args[0] === '--version') return { code: 0, out: 'gbrain 0.60.830.0', err: '' };
        if (args[0] === 'sync') { syncCalls++; return { code: 0, out: '', err: '' }; }
        getCalls++;
        return { code: 1, out: '', err: 'HTTP 503 Service Unavailable' };
      },
      writeErr: (s) => libErr.push(s),
    });
    expect(rcLib).toBe(SKILL_EXIT_UNAVAILABLE);
    expect(getCalls).toBe(1);
    expect(syncCalls).toBe(0);
    expect(libErr.join('\n')).toContain('unreachable');

    // 4b. brain-librarian exits 4 and skips sync when every sampled lookup fails auth (while per-page auth_failed continues)
    let authSyncCalls = 0;
    const authErr = [];
    const rcAuth = librarianMain(['--brain', notesDir, '--fix', '--json'], {
      run: (cmd, args, cwd) => {
        if (cmd === 'git') { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' }; }
        if (args[0] === '--version') return { code: 0, out: 'gbrain 0.60.830.0', err: '' };
        if (args[0] === 'sync') { authSyncCalls++; return { code: 0, out: '', err: '' }; }
        return { code: 1, out: '', err: 'HTTP 401 Unauthorized' };
      },
      writeErr: (s) => authErr.push(s),
    });
    expect(rcAuth).toBe(SKILL_EXIT_UNAVAILABLE);
    expect(authSyncCalls).toBe(0);
    expect(authErr.join('\n')).toContain('authentication failed');
  });

  test('Pass 3 fixes A-D: librarian mixed auth+fatal, calendar per-page 403 preservation, and meeting sidecar exit-4 fail-closed', () => {
    const NOW = Date.parse('2026-03-10T14:00:00Z');

    // A. brain-librarian keeps fatal non-auth refusal after an earlier per-page auth refusal and skips sync
    const libDir = testDir('librarian-mixed-auth-fatal');
    let mixedCalls = 0;
    let mixedSyncCalls = 0;
    const mixedRun = (cmd, args) => {
      if (cmd === 'git' && args[0] === 'ls-files') return { code: 0, out: 'people/a.md\npeople/b.md\npeople/c.md\npeople/d.md\n' };
      if (cmd === 'git') return { code: 0, out: '' };
      if (args[0] === '--version') return { code: 0, out: 'gbrain 0.60.830.0' };
      if (args[0] === 'sync') { mixedSyncCalls++; return { code: 0, out: '' }; }
      mixedCalls++;
      if (mixedCalls === 1) return { code: 1, out: JSON.stringify({ code: 'forbidden', message: 'restricted page' }), err: '' };
      if (mixedCalls === 2) return { code: 0, out: '{}' };
      return { code: 1, out: '', err: 'HTTP 503 Service Unavailable' };
    };
    const mixedUnindexed = librarianUnindexed(libDir, { sample: 4, seed: 1, run: mixedRun });
    expect(mixedCalls).toBe(3);
    expect(mixedUnindexed._refusal?.unavailable).toBe(true);
    expect(mixedUnindexed._refusal?.kind).toBe('unreachable');
    expect(mixedUnindexed.error).toContain('unreachable');
    expect(librarianFix(libDir, { unshelved: { files: [] }, unindexed: mixedUnindexed }, mixedRun)).toEqual([]);
    expect(mixedSyncCalls).toBe(0);

    // C. context-now and catch-up preserve readable meetings on per-page 403 forbidden (partial=true) while still failing closed when all pages fail auth
    const calPages = [
      { slug: 'calendar/2026/03/2026-03-10-restricted', title: 'Restricted' },
      { slug: 'calendar/2026/03/2026-03-10-standup', title: 'Standup' },
    ];
    const standupDoc = JSON.stringify({
      title: 'Standup',
      frontmatter: { start: '2026-03-10T15:00:00Z', end: '2026-03-10T15:30:00Z', attendees: ['a@example.test'] },
    });
    const partialCalRun = (_cmd, args) => {
      if (args[0] === 'waiting') return { code: 0, out: JSON.stringify({ ok: true, groups: [], count: 0, no_google_sources: true }), err: '' };
      if (args[0] === 'list') return { code: 0, out: JSON.stringify({ pages: [], complete: true }), err: '' };
      if (args[0] === 'find' && args[1] === 'calendar/') return { code: 0, out: JSON.stringify({ pages: [calPages[0]], complete: true }), err: '' };
      if (args[0] === 'find' && args[1] === 'calendar/2026/03/2026-03-10') return { code: 0, out: JSON.stringify({ pages: calPages, complete: true }), err: '' };
      if (args[0] === 'find') return { code: 0, out: JSON.stringify({ pages: [], complete: true }), err: '' };
      if (args[0] === 'get' && args[1].endsWith('restricted')) return { code: 1, out: JSON.stringify({ code: 'forbidden', message: '403 forbidden' }), err: '' };
      if (args[0] === 'get' && args[1].endsWith('standup')) return { code: 0, out: standupDoc, err: '' };
      return { code: 1, out: '', err: '' };
    };
    const nowOut = [];
    const nowRc = contextNowMain(['--tz', 'UTC'], {
      env: { GSKILLS_HOME: testDir('now-per-page-403') },
      nowMs: NOW,
      run: partialCalRun,
      write: (s) => nowOut.push(s),
      writeErr: () => {},
    });
    expect(nowRc).toBe(0);
    const nowParsed = JSON.parse(nowOut[0]);
    expect(nowParsed.calendar).toBe('partial');
    expect(nowParsed.upcoming.map((e) => e.title)).toEqual(['Standup']);

    const sinceOut = [];
    const sinceRc = catchUpMain(['--peek', '--tz', 'UTC'], {
      env: { GSKILLS_HOME: testDir('since-per-page-403') },
      nowMs: NOW,
      run: partialCalRun,
      write: (s) => sinceOut.push(s),
      writeErr: () => {},
    });
    expect(sinceRc).toBe(0);
    const sinceParsed = JSON.parse(sinceOut[0]);
    expect(sinceParsed.calendar.status).toBe('partial');
    expect(sinceParsed.calendar.today.map((e) => e.title)).toEqual(['Standup']);

    // All calendar pages returning 401 still escalates to unreadable + exit 4 in context-now
    const allAuthErr = [];
    const allAuthRc = contextNowMain(['--tz', 'UTC'], {
      env: { GSKILLS_HOME: testDir('now-all-401') },
      nowMs: NOW,
      run: (_cmd, args) => {
        if (args[0] === 'find' && args[1] === 'calendar/') return { code: 0, out: JSON.stringify({ pages: [calPages[0]], complete: true }), err: '' };
        if (args[0] === 'find' && args[1] === 'calendar/2026/03/2026-03-10') return { code: 0, out: JSON.stringify({ pages: [calPages[0]], complete: true }), err: '' };
        if (args[0] === 'find') return { code: 0, out: JSON.stringify({ pages: [], complete: true }), err: '' };
        return { code: 1, out: '', err: 'HTTP 401 Unauthorized' };
      },
      write: () => {},
      writeErr: (s) => allAuthErr.push(s),
    });
    expect(allAuthRc).toBe(SKILL_EXIT_UNAVAILABLE);
    expect(allAuthErr[0]).toContain('authentication failed');

    // D. meeting-gold-standard/audit.mjs and meeting-signal-pass/scan.mjs fail closed (exit 4) when linked transcript sidecar returns unavailable refusal
    const PAGE_WITH_SIDECAR = [
      '---',
      'type: meeting',
      'title: Weekly Sync',
      'date: 2026-03-10',
      'attendees:',
      '  - "[[people/alex-example|Alex Example]]"',
      '---',
      '# Weekly Sync',
      '',
      '## Key Decisions',
      '- Ship the fix.',
      '',
      '## Transcript',
      'See [[sources/meetings/2026-03-10-weekly-sync-transcript]]',
    ].join('\n') + '\n';
    const auditOut = [];
    const auditErr = [];
    const auditRc = meetingAuditMain(['meetings/2026-03-10-weekly-sync'], {
      run: (_cmd, args) => (args[1]?.startsWith('sources/') ? { code: 124, out: '', err: 'ETIMEDOUT' } : { code: 0, out: PAGE_WITH_SIDECAR, err: '' }),
      write: (s) => auditOut.push(s),
      writeErr: (s) => auditErr.push(s),
    });
    expect(auditRc).toBe(SKILL_EXIT_UNAVAILABLE);
    expect(JSON.parse(auditOut[0]).ok).toBe(false);
    expect(auditErr[0]).toContain('timed out');

    const scanOut = [];
    const scanErr = [];
    const scanRc = meetingScanMain(['meetings/2026-03-10-weekly-sync', '--speaker', 'Alex Example'], {
      run: (_cmd, args) => (args[1]?.startsWith('sources/') ? { code: 1, out: '', err: 'HTTP 503 Service Unavailable' } : { code: 0, out: PAGE_WITH_SIDECAR, err: '' }),
      write: (s) => scanOut.push(s),
      writeErr: (s) => scanErr.push(s),
    });
    expect(scanRc).toBe(SKILL_EXIT_UNAVAILABLE);
    expect(JSON.parse(scanOut[0]).ok).toBe(false);
    expect(scanErr[0]).toContain('unreachable');
  });
});
