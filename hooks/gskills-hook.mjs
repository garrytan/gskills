// gskills' own UserPromptSubmit and SessionStart hook for Claude Code and Codex.
// It prints the pinned block (every turn) or the session-start brief, in the
// hookSpecificOutput.additionalContext shape both harnesses read. At session
// start it first saves the user's own skills, within a second, and adds one
// line about what it saved, held back or couldn't save, then, once a day,
// looks for new versions of followed sources and names what waits for a yes.
// Recent session-start briefs and alerts are tracked in a private ledger so
// recurring wakes stay quiet when nothing is new. It always exits 0 and prints
// nothing when it cannot deliver a block, so it never blocks a turn; a save or
// ledger read that fails never stops the brief.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderPinned, renderSessionStart, sessionStartSkills } from './render.mjs';

const STDIN_CAP = 256 * 1024;
const STDOUT_SLEEP = new Int32Array(new SharedArrayBuffer(4));

function readStdin() {
  try {
    const buf = Buffer.alloc(STDIN_CAP);
    let n = 0;
    for (;;) {
      let r = 0;
      try { r = fs.readSync(0, buf, n, STDIN_CAP - n, null); } catch (e) { if (e.code === 'EAGAIN') continue; if (e.code === 'EOF') break; throw e; }
      if (r === 0) break;
      n += r;
      if (n >= STDIN_CAP) return null;
    }
    const text = buf.subarray(0, n).toString('utf8').trim();
    if (!text) return {};
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

// Writes the complete hook output synchronously so we only record notifications
// after the harness actually received the bytes (never on EPIPE / cancellation).
function writeStdoutSync(text) {
  const buf = Buffer.from(text, 'utf8');
  let offset = 0;
  let retries = 0;
  while (offset < buf.length) {
    try {
      const n = fs.writeSync(1, buf, offset, buf.length - offset);
      if (n <= 0) return false;
      offset += n;
      retries = 0;
    } catch (e) {
      if (e?.code === 'EAGAIN' && ++retries <= 50) {
        try { Atomics.wait(STDOUT_SLEEP, 0, 0, 2); } catch {}
        continue;
      }
      return false;
    }
  }
  return true;
}

// The save result for the user's own skills, or null. The save lives with the
// rest of gskills mine; anything that goes wrong loading or running it is dropped.
async function mineSave(home, state, cwd = null) {
  try {
    const { sessionSave } = await import('../lib/install/mine.mjs');
    const { gskillsPaths } = await import('../lib/install/util.mjs');
    const env = { ...process.env, GSKILLS_HOME: home };
    const result = sessionSave(gskillsPaths(env), env, state, { cwd });
    return result?.line ? result : null;
  } catch { return null; }
}

// The raw line about new versions of followed sources, or ''. The daily look
// runs here in the foreground, within the harness's time, and leaves nothing
// running; anything that goes wrong is dropped.
async function followDetail(home, harness, started) {
  try {
    const m = await import('../lib/follow/updates.mjs');
    const env = { ...process.env, GSKILLS_HOME: home };
    if (typeof m.sessionLookDetail === 'function') return await m.sessionLookDetail(env, { harness, started });
    return { text: await m.sessionLook(env, { harness, started }) || '', notices: [], pendingState: null };
  } catch { return { text: '', notices: [], pendingState: null }; }
}

async function restoreFollowNotices(home, notices) {
  if (!notices.length || !fs.statSync(path.join(home, 'state.json'), { throwIfNoEntry: false })?.isFile()) return;
  try {
    const [{ restoreNotices, addNotices }, { followPaths }] = await Promise.all([
      import('../lib/follow/updates.mjs'),
      import('../lib/follow/follows.mjs'),
    ]);
    const fp = followPaths({ ...process.env, GSKILLS_HOME: home });
    if (typeof restoreNotices === 'function') restoreNotices(fp, notices);
    else addNotices(fp, notices);
  } catch {}
}

async function main() {
  const started = Date.now();
  const args = process.argv.slice(2);
  const event = args[0];
  const harness = args[args.indexOf('--harness') + 1];
  if (!['user-prompt', 'session-start', 'post-tool-use'].includes(event) || !['claude-code', 'codex'].includes(harness)) return;
  // Grok Build inherits ~/.claude/settings.json hooks and injects GROK_HOOK_EVENT.
  // Grok Build stays Level 0 in v1, so exit cleanly without touching Claude's ledger or emitting unverified hook output.
  if (typeof process.env.GROK_HOOK_EVENT === 'string' && process.env.GROK_HOOK_EVENT !== '') return;

  const home = process.env.GSKILLS_HOME || path.join(process.env.HOME || os.homedir(), '.gskills');
  const state = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
  if (!state.harnesses?.[harness]) return;
  if (event === 'post-tool-use') {
    if (harness === 'claude-code') {
      const { recordClaudeActivation } = await import('../lib/core/hooks.js');
      await recordClaudeActivation(state.resolver_state_root ?? home, process.stdin);
    }
    return;
  }
  const input = readStdin();
  if (!input) return;
  let levels = null;
  try { levels = JSON.parse(fs.readFileSync(new URL('../levels.json', import.meta.url), 'utf8')); } catch {}
  let text = '';
  let notified = null;
  let pendingRecords = null;
  let pendingClearKinds = [];
  let recordedAtMs = null;
  let takenFollowNotices = [];
  let emittedFollow = false;

  if (event === 'user-prompt') {
    text = renderPinned(state, harness, levels);
  } else {
    notified = await import('./notified.mjs').catch(() => null);
    const quietWindowMs = notified ? notified.parseQuietWindowMs(process.env.GSKILLS_NOTIFIED_QUIET_MS) : 0;
    const ledger = notified ? notified.readLedger(home) : { ok: false, entries: [] };
    let held = [];
    let heldChecked = false;
    let heldDestination = null;
    if (harness === 'codex') {
      try {
        const m = await import('../lib/follow/follows.mjs');
        const status = typeof m.holdOutCodexStatus === 'function'
          ? m.holdOutCodexStatus({ ...process.env, GSKILLS_HOME: home })
          : { checked: false, held: m.holdOutCodex({ ...process.env, GSKILLS_HOME: home }), destination: null };
        held = status.held;
        heldChecked = Boolean(status.checked);
        heldDestination = status.destination ?? null;
      } catch {}
    }
    const mineResult = await mineSave(home, state, typeof input.cwd === 'string' && input.cwd ? input.cwd : null);
    const followRes = await followDetail(home, harness, started);
    const followText = followRes.text;
    takenFollowNotices = followRes.notices ?? [];
    const nowMs = Date.now();
    const toRecord = [];

    let brief = '';
    try {
      if (input.source !== 'resume') {
        const hasPriorBrief = ledger.entries.some((e) => e.harness === harness && e.kind === 'brief');
        if (state.level >= 2 && notified) {
          const skills = sessionStartSkills(state, harness);
          if (skills.length) {
            const fp = notified.briefFingerprint(harness, state.level, skills, levels);
            const prior = notified.findActiveEntry(ledger.entries, { harness, kind: 'brief', fingerprint: fp, nowMs, quietWindowMs, sameUtcDay: true });
            if (prior) {
              brief = renderSessionStart(state, harness, levels, { alreadyNotified: prior });
            } else {
              brief = renderSessionStart(state, harness, levels);
              toRecord.push({ harness, kind: 'brief', fingerprint: fp, summary: notified.briefSummaryKey(state.level, skills) });
            }
          } else if (hasPriorBrief) {
            pendingClearKinds.push({ harness, kind: 'brief' });
          }
        } else {
          brief = renderSessionStart(state, harness, levels);
          if (state.level < 2 && hasPriorBrief) pendingClearKinds.push({ harness, kind: 'brief' });
        }
      }
    } catch {}

    let mine = '';
    if (mineResult?.line) {
      const savedCount = (mineResult.saved?.length ?? 0) + (mineResult.tracked_saved?.length ?? 0);
      const mineHead = savedCount > 0 && notified ? notified.readMineHeadRef(home) : '';
      const canDedup = savedCount === 0 || Boolean(mineHead);
      const fp = canDedup && notified ? notified.alertFingerprint(harness, 'mine', mineHead ? [mineResult.line, mineHead] : mineResult.line) : null;
      const dup = fp ? notified.findActiveEntry(ledger.entries, { harness, kind: 'mine', fingerprint: fp, nowMs, quietWindowMs }) : null;
      if (!dup) {
        mine = '<gskills_mine>\nTell the user this once, alongside your first answer: ' + mineResult.line + '\n</gskills_mine>';
        if (fp) toRecord.push({ harness, kind: 'mine', fingerprint: fp, summary: notified.mineSummaryKey(mineResult) });
      }
    }

    let follow = '';
    if (followText) {
      const followPayload = followRes.pendingState ? [followText, followRes.pendingState] : followText;
      const fp = notified ? notified.alertFingerprint(harness, 'follow', followPayload) : null;
      const dup = fp ? notified.findActiveEntry(ledger.entries, { harness, kind: 'follow', fingerprint: fp, nowMs, quietWindowMs }) : null;
      if (!dup) {
        follow = '<gskills_follow>\nTell the user this once, alongside your first answer: ' + followText + '\n</gskills_follow>';
        emittedFollow = true;
        if (fp) toRecord.push({ harness, kind: 'follow', fingerprint: fp, summary: notified.followSummaryKey() });
      }
    }

    let heldMsg = '';
    if (held.length) {
      const fp = notified ? notified.alertFingerprint(harness, 'held', [heldDestination ?? '', [...held].sort()]) : null;
      const dup = fp ? notified.findActiveEntry(ledger.entries, { harness, kind: 'held', fingerprint: fp, nowMs, quietWindowMs }) : null;
      if (!dup) {
        heldMsg = 'gskills held a followed source out of Codex because GBrain now sends skill text somewhere you did not approve, but you edited these copies, so they are still in place and still load: ' + held.join(', ') + '. Move your edits elsewhere, then run gskills follow <source> to approve the new destination.';
        if (fp) toRecord.push({ harness, kind: 'held', fingerprint: fp, summary: notified.heldSummaryKey(held.length) });
      }
    } else if (harness === 'codex' && heldChecked && ledger.entries.some((e) => e.harness === 'codex' && e.kind === 'held')) {
      pendingClearKinds.push({ harness: 'codex', kind: 'held' });
    }

    text = [brief, mine, follow].filter(Boolean).join('\n');
    if (heldMsg) text = [text, heldMsg].filter(Boolean).join('\n\n');
    if (toRecord.length || pendingClearKinds.length) {
      pendingRecords = toRecord;
      recordedAtMs = nowMs;
    }
  }
  if (event === 'user-prompt' && state.install_profile) {
    try {
      const { routeTurn } = await import('../lib/install/router-hook.mjs');
      const block = await routeTurn(home, state, harness, input);
      if (block) text = [text, block].filter(Boolean).join('\n\n');
    } catch {}
  }
  if (!text) {
    if (notified && pendingClearKinds.length) {
      try { notified.recordNotifications(home, [], { nowMs: recordedAtMs, clearKinds: pendingClearKinds, requireStateFile: true, requireHarness: harness }); } catch {}
    }
    return;
  }
  const hookEventName = event === 'user-prompt' ? 'UserPromptSubmit' : 'SessionStart';
  const delivered = writeStdoutSync(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } }) + '\n');
  if (delivered && notified && (pendingRecords?.length || pendingClearKinds.length)) {
    try { notified.recordNotifications(home, pendingRecords ?? [], { nowMs: recordedAtMs, clearKinds: pendingClearKinds, requireStateFile: true, requireHarness: harness }); } catch {}
  } else if (!delivered && emittedFollow && takenFollowNotices.length) {
    await restoreFollowNotices(home, takenFollowNotices);
  }
}

try { await main(); } catch {}
process.exit(0);
