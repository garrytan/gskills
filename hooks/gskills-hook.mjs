// gskills' own hook dispatcher for Claude Code, Codex, and Hermes Agent.
// Claude Code / Codex: UserPromptSubmit, SessionStart, PostToolUse (Skill).
// Hermes Agent: pre_llm_call (single-pass streamed stdin, compression-epoch
// pins, zero-LLM lexical routing, owner-only CLI first-turn briefs/mine/follow)
// and post_tool_call (skill_view activation tracking).
// Always exits 0 and fails open so a hook issue never blocks a turn; unexpected
// Hermes hook errors are recorded in a bounded local ring (~/.gskills/logs/hook-errors.jsonl).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refusedNotice, unattendedNote } from './refused.mjs';
import { renderPinned, renderSessionStart, sessionStartSkills } from './render.mjs';

// On Windows, look for helper programs on PATH only, as on Linux, and take the
// settings that some harnesses' hook commands carry as their last words.
if (process.platform === 'win32') {
  process.env.NoDefaultCurrentDirectoryInExePath = '1';
  for (const word of process.argv.slice(2)) {
    const [, key, value] = /^(GSKILLS_HOME|GSKILLS_STATE_ROOT)=(.+)$/.exec(word) ?? [];
    if (key) process.env[key] = value;
  }
}

const STDIN_CAP = 256 * 1024;
const HERMES_CONTEXT_CAP = 9500;
const HOOK_ERROR_LOG_MAX = 128 * 1024;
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

// Bounded local error ring (~/.gskills/logs/hook-errors.jsonl, 128 KiB max, 0600).
function logHookError(home, harness, event, err) {
  try {
    const dir = path.join(home, 'logs');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'hook-errors.jsonl');
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) return;
    const entry = JSON.stringify({
      at: new Date().toISOString(),
      harness: harness || 'unknown',
      event: event || 'unknown',
      error: String(err?.message ?? err).slice(0, 500),
    }) + '\n';
    let existing = '';
    if (st?.isFile()) {
      existing = fs.readFileSync(file, 'utf8');
    }
    let next = existing + entry;
    if (Buffer.byteLength(next, 'utf8') > HOOK_ERROR_LOG_MAX) {
      const lines = next.split('\n').filter(Boolean);
      while (lines.length > 1 && Buffer.byteLength(lines.join('\n') + '\n', 'utf8') > HOOK_ERROR_LOG_MAX) {
        lines.shift();
      }
      next = lines.join('\n') + '\n';
    }
    fs.writeFileSync(file, next, { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
  } catch {}
}

// Assemble non-empty Hermes context sections in priority order, hard-capped so
// the final JSON payload stays <= HERMES_CONTEXT_CAP (9,500 chars, under Hermes's 10k ceiling).
function packHermesContext(sections) {
  const kept = [];
  const included = new Set();
  for (const item of sections) {
    const key = typeof item === 'string' ? null : item?.key ?? null;
    const raw = typeof item === 'string' ? item : item?.text ?? '';
    if (!raw) continue;
    const candidate = [...kept, raw].join('\n\n');
    if (JSON.stringify({ context: candidate }).length <= HERMES_CONTEXT_CAP) {
      kept.push(raw);
      if (key) included.add(key);
      continue;
    }
    // Try fitting a truncated prefix of the first (highest-priority) section if nothing fit yet
    if (kept.length === 0) {
      let hi = raw.length;
      let lo = 0;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (JSON.stringify({ context: raw.slice(0, mid) }).length <= HERMES_CONTEXT_CAP) lo = mid;
        else hi = mid - 1;
      }
      if (lo > 0) {
        kept.push(raw.slice(0, lo));
        if (key) included.add(key);
      }
    }
    break;
  }
  return { context: kept.join('\n\n'), included };
}

// Positive owner-only allowlist for private owner sessions on Hermes (shared by first-turn briefs and opt-in set hints).
// Rejects cron, gateway (telegram/discord/slack/web/etc.), delegated subagents, kanban tasks, and non-owner senders by default.
function isHermesOwnerSession(ev, state) {
  if (ev.parentSessionId && ev.parentSessionId.trim() !== '') return false;
  if (ev.kanbanTaskId && ev.kanbanTaskId.trim() !== '') return false;
  const platform = (ev.platform ?? '').trim().toLowerCase();
  const explicitAllow = Array.isArray(state?.harnesses?.hermes?.allow_brief_platforms)
    ? state.harnesses.hermes.allow_brief_platforms.map((p) => String(p).trim().toLowerCase())
    : [];
  const allowedPlatforms = new Set(['cli', ...explicitAllow]);
  if (!platform || !allowedPlatforms.has(platform)) return false;
  const senderId = (ev.senderId ?? '').trim();
  const ownerSenders = Array.isArray(state?.harnesses?.hermes?.owner_sender_ids)
    ? state.harnesses.hermes.owner_sender_ids.map((s) => String(s).trim()).filter(Boolean)
    : [];
  if (platform !== 'cli') {
    // Non-CLI platforms always require an explicit owner_sender_ids allowlist AND a matching non-empty sender_id
    if (ownerSenders.length === 0 || !senderId || !ownerSenders.includes(senderId)) return false;
  } else if (senderId && ownerSenders.length > 0 && !ownerSenders.includes(senderId)) {
    return false;
  }
  return true;
}

function allowHermesOwnerBrief(ev, state) {
  return ev.firstTurn === true && isHermesOwnerSession(ev, state);
}

function spawnBackgroundFollowRefresh(home) {
  try {
    const cliPath = path.join(home, 'app', 'lib', 'install', 'cli.mjs');
    if (!fs.existsSync(cliPath)) return;
    // Claim today's daily refresh slot so subsequent first turns today do not spawn duplicate fetches
    const followRoot = path.join(home, 'follow');
    const dailyFile = path.join(followRoot, 'daily.json');
    const todayUtc = new Date().toISOString().slice(0, 10);
    try {
      const existing = JSON.parse(fs.readFileSync(dailyFile, 'utf8'));
      if (existing?.day === todayUtc) return;
    } catch {}
    try {
      fs.mkdirSync(followRoot, { recursive: true, mode: 0o700 });
      fs.writeFileSync(dailyFile, JSON.stringify({ day: todayUtc, at: new Date().toISOString(), left: 0 }, null, 2) + '\n', { mode: 0o600 });
    } catch {}
    const flags = !process.versions.bun ? [] : process.platform === 'win32' ? ['--no-env-file', '--config=NUL', '--tsconfig-override=C:\\NUL', '--env-file=C:\\NUL'] : ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', '--env-file=/dev/null'];
    const child = spawn(process.execPath, [...flags, cliPath, 'follow', 'fetch'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, GSKILLS_HOME: home },
    });
    child.on('error', () => {});
    child.unref();
  } catch {}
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

async function followCachedDetail(home) {
  try {
    const m = await import('../lib/follow/updates.mjs');
    const env = { ...process.env, GSKILLS_HOME: home };
    if (typeof m.sessionLookCachedDetail === 'function') return m.sessionLookCachedDetail(env);
    return { text: '', notices: [], pendingState: null, needsBackgroundRefresh: false };
  } catch { return { text: '', notices: [], pendingState: null, needsBackgroundRefresh: false }; }
}

function quoteShellArg(s) {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function syncHomeCommand(home, sub) {
  const def = path.join(process.env.HOME || os.homedir(), '.gskills');
  return path.resolve(home) === path.resolve(def)
    ? 'gskills ' + sub
    : 'GSKILLS_HOME=' + quoteShellArg(home) + ' gskills ' + sub;
}

// O(1) read of $GSKILLS_HOME/sync/state.json for low-noise SessionStart / pre_llm_call
// pending-queue and staleness pointers. Zero network.
function syncNoticeDetail(home, nowMs = Date.now()) {
  const stateFile = path.join(home, 'sync', 'state.json');
  let lst;
  try { lst = fs.lstatSync(stateFile, { throwIfNoEntry: false }); } catch { return null; }
  if (!lst || lst.isSymbolicLink() || !lst.isFile() || lst.size > 256 * 1024) return null;
  let syncState;
  try { syncState = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return null; }
  if (!syncState || typeof syncState !== 'object' || Array.isArray(syncState)) return null;

  const queue = Array.isArray(syncState.pending_queue) ? syncState.pending_queue : [];
  const staged = queue.filter((q) => q && q.status === 'staged');
  const pending = queue.filter((q) => q && q.status !== 'staged');
  const failures = Number(syncState.consecutive_failures) || 0;
  const intervalHours = Number(syncState.config?.interval_hours) || 6;
  const lastSuccessMs = syncState.last_success_at ? Date.parse(syncState.last_success_at) : NaN;
  const maxGapMs = 2 * intervalHours * 3600 * 1000;
  const gapStale = Boolean(syncState.schedule?.enabled && Number.isFinite(lastSuccessMs) && (nowMs - lastSuccessMs) > maxGapMs);

  if (staged.length > 0) {
    const syncId = typeof staged[0]?.sync_id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(staged[0].sync_id)
      ? staged[0].sync_id
      : syncState.last_sync_id;
    const validSk = (s) => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(s);
    const firstSkill = validSk(staged[0]?.skill) ? staged[0].skill : null;
    const cmd = syncId && firstSkill
      ? syncHomeCommand(home, 'sync apply ' + syncId + ' --skill ' + firstSkill)
      : syncId
        ? syncHomeCommand(home, 'sync apply ' + syncId)
        : syncHomeCommand(home, 'sync status');
    const stagedSig = staged.map((q) => [q.skill ?? '', q.sync_id ?? '', q.staged_at ?? ''].join('|')).sort();
    return {
      status: 'staged',
      count: staged.length,
      fingerprintPayload: ['staged', staged.length, ...stagedSig],
      line: 'gskills sync has ' + staged.length + ' verified staged merge' + (staged.length === 1 ? '' : 's') + ' ready to apply: ' + cmd,
    };
  }
  if (pending.length > 0) {
    const agentCount = pending.filter((q) => !q.human_only).length;
    const cmd = agentCount > 0 ? syncHomeCommand(home, 'sync --context') : syncHomeCommand(home, 'sync status');
    const pendingSig = pending.map((q) => [q.skill ?? '', q.kind ?? '', q.sync_id ?? '', q.status ?? '', q.human_only ? 'h' : 'a'].join('|')).sort();
    return {
      status: 'pending',
      count: pending.length,
      fingerprintPayload: ['pending', pending.length, agentCount, ...pendingSig],
      line: 'gskills sync has ' + pending.length + ' pending item' + (pending.length === 1 ? '' : 's') + ' (' + agentCount + ' agent-resolvable): ' + cmd,
    };
  }
  if (failures >= 3) {
    return {
      status: 'failing',
      count: failures,
      fingerprintPayload: ['failing', failures, syncState.last_status ?? ''],
      line: 'gskills scheduled sync failed ' + failures + ' consecutive times; inspect with: ' + syncHomeCommand(home, 'sync status'),
    };
  }
  if (gapStale) {
    const ageHours = Math.max(1, Math.floor((nowMs - lastSuccessMs) / 3600_000));
    return {
      status: 'stale',
      count: ageHours,
      fingerprintPayload: ['stale', Math.floor(ageHours / Math.max(1, intervalHours)), syncState.last_success_at ?? ''],
      line: 'gskills scheduled sync has not succeeded in ' + ageHours + 'h (expected every ' + intervalHours + 'h); inspect with: ' + syncHomeCommand(home, 'sync status'),
    };
  }
  // A scheduled sync found a newer release that a pin holds back. An install
  // that only tells about new versions says so through updateLook.
  if (syncState.last_status === 'pinned_update_available' && syncState.config?.mode !== 'check-only' && !syncState.config?.track_channel_explicit) {
    const back = syncState.called_back;
    return {
      status: 'paused',
      count: 1,
      fingerprintPayload: ['paused', back ? back.from : false],
      line: (back ? 'gskills ' + back.from + ', which this install is pinned to, was called back. The current release is ' + back.to + '.' : 'A newer gskills release is out, but automatic updates are paused on this install.') + ' To install it: ' + syncHomeCommand(home, 'sync') + ' (this also ends a pin). To let gskills update by itself again: ' + syncHomeCommand(home, 'sync config --channel ' + (syncState.config?.channel === 'main' ? 'main' : 'stable')) + '.',
    };
  }
  return { status: 'clean', count: 0, line: null };
}

// The line about a new version of gskills, said once per version across every
// tool. It reads what an earlier look saved; the next look runs by itself.
async function updateLook(home) {
  await sendCounts(home);
  try {
    const [m, { gskillsPaths }] = await Promise.all([import('../lib/install/update-notice.mjs'), import('../lib/install/util.mjs')]);
    const env = { ...process.env, GSKILLS_HOME: home };
    const paths = gskillsPaths(env);
    const notice = m.updateNotice(paths, env);
    m.startUpdateCheck(paths, env);
    return notice && {
      text: '<gskills_update>\nTell the user this once, alongside your first answer, with the commands as written. Run none of them unless they ask you to.\n' + notice.text + '\n</gskills_update>',
      delivered: () => m.noticeDelivered(paths, notice),
    };
  } catch { return null; }
}

// Counts one use of a built-in skill when the person turned usage counts on.
async function countUse(home, name) {
  if (typeof name !== 'string' || !fs.existsSync(path.join(home, 'telemetry', 'choice.json'))) return;
  try {
    const [{ countSkill }, { gskillsPaths }] = await Promise.all([import('../lib/install/telemetry.mjs'), import('../lib/install/util.mjs')]);
    const env = { ...process.env, GSKILLS_HOME: home };
    countSkill(gskillsPaths(env), env, name);
  } catch {}
}

async function sendCounts(home) {
  if (!fs.existsSync(path.join(home, 'telemetry', 'choice.json'))) return;
  try {
    const [{ startSend }, { gskillsPaths }] = await Promise.all([import('../lib/install/telemetry.mjs'), import('../lib/install/util.mjs')]);
    const env = { ...process.env, GSKILLS_HOME: home };
    startSend(gskillsPaths(env), env);
  } catch {}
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

async function handleHermes(event, home, state, resolverKillSwitch = false) {
  try {
    if (event === 'post-tool-call') {
      const { HERMES_POST_TOOL_FIELDS, HOOK_FIELD_CAP, inspectHermesConfig, readHookFields, recordHermesActivation } = await import('../lib/core/hooks.js');
      const f = (await readHookFields(process.stdin, HERMES_POST_TOOL_FIELDS, HOOK_FIELD_CAP))?.strings;
      if (!f) return;
      if (f.session_id === 'test-session') {
        writeStdoutSync('{}\n');
        return;
      }
      const toolLower = String(f.tool_name || '').toLowerCase();
      const rawReadPath = f['tool_input.path'] || f['tool_input.file_path'] || '';
      if (toolLower !== 'skill_view') {
        const isSkillFileRead = (toolLower === 'read_file' || toolLower === 'read' || toolLower === 'view_file')
          && /(?:^|[\\/])SKILL\.md$/i.test(rawReadPath);
        if (!isSkillFileRead) return;
      }
      const installedSet = new Set(Object.keys(state.skills ?? {}));
      try {
        const { destination, followPaths, heldOut, readRecords } = await import('../lib/follow/follows.mjs');
        const env = { ...process.env, GSKILLS_HOME: home };
        const fp = followPaths(env);
        const recs = readRecords(fp);
        const dest = destination(fp, env);
        for (const src of Object.values(recs?.sources ?? {})) {
          if (!Array.isArray(src?.harnesses) || !src.harnesses.includes('hermes')) continue;
          if (heldOut(src, dest)) continue;
          for (const sk of src.skills ?? []) {
            if (typeof sk === 'string' && sk) installedSet.add(sk);
            else {
              if (sk?.name) installedSet.add(sk.name);
              if (sk?.id) installedSet.add(sk.id);
            }
          }
        }
      } catch {}
      const shadowSet = new Set();
      let postRefreshedShadows = false;
      const postHermesHome = state.harnesses?.hermes?.home;
      if (postHermesHome) {
        try {
          const localSkillsDir = path.join(postHermesHome, 'skills');
          if (fs.existsSync(localSkillsDir)) fs.accessSync(localSkillsDir, fs.constants.R_OK);
          const { scanHermesCollisions } = await import('../lib/install/hermes.mjs');
          const ownDir = state.skills_dir || path.join(home, 'skills');
          const liveCol = scanHermesCollisions(postHermesHome, ownDir, {
            configFile: state.harnesses?.hermes?.config_file,
          });
          for (const s of liveCol.shadowed ?? []) {
            if (typeof s === 'string' && s) shadowSet.add(s);
          }
          postRefreshedShadows = true;
        } catch {}
      }
      if (!postRefreshedShadows) {
        for (const s of state.harnesses?.hermes?.shadowed_skills ?? []) {
          if (typeof s === 'string' && s) shadowSet.add(s);
        }
      }
      const cfgFile = state.harnesses?.hermes?.config_file;
      const disabledSet = new Set(cfgFile ? inspectHermesConfig(cfgFile, { hermesHome: state.harnesses?.hermes?.home }).disabledSkills : []);
      const skillRoots = [state.skills_dir || path.join(home, 'skills'), path.join(home, 'hermes-followed', 'skills')].filter(Boolean);
      const used = await recordHermesActivation(state.resolver_state_root ?? home, {
        hookEventName: f.hook_event_name,
        sessionId: f.session_id,
        toolName: f.tool_name,
        skillName: f['tool_input.name'],
        filePath: f['tool_input.path'] || f['tool_input.file_path'],
        status: f['extra.status'],
        result: f['extra.result'],
        senderId: f['extra.sender_id'],
      }, { installedSet, shadowSet, disabledSet, skillRoots, homeDir: process.env.HOME || os.homedir() });
      if (used) await countUse(home, f['tool_input.name'] || path.basename(path.dirname(rawReadPath)));
      return;
    }

    if (event !== 'pre-llm-call' && event !== 'user-prompt') return;

    const { HERMES_HOOK_FIELDS, HOOK_FIELD_CAP, readHookFields, shouldDeliverHermesPins } = await import('../lib/core/hook-lane.js');
    const parsed = await readHookFields(process.stdin, HERMES_HOOK_FIELDS, HOOK_FIELD_CAP);
    if (!parsed) return;
    const sessionId = parsed.strings.session_id ?? '';
    // Strict doctor dry-run guard: emit {} and exit 0 with zero side effects
    if (sessionId === 'test-session') {
      writeStdoutSync('{}\n');
      return;
    }

    const laneEvent = {
      prompt: parsed.strings['extra.user_message'] ?? '',
      sessionId: parsed.strings.session_id,
      cwd: parsed.strings.cwd,
      history: parsed.counts['extra.conversation_history'],
      firstTurn: parsed.flags['extra.is_first_turn'],
      senderId: parsed.strings['extra.sender_id'] ?? '',
      profile: parsed.strings.profile,
      parentSessionId: parsed.strings['extra.parent_session_id'],
      platform: parsed.strings['extra.platform'],
      kanbanTaskId: parsed.strings['extra.kanban_task_id'],
      status: parsed.strings['extra.status'],
    };

    let levels = null;
    try { levels = JSON.parse(fs.readFileSync(new URL('../levels.json', import.meta.url), 'utf8')); } catch {}

    // Honor the active Hermes profile's skills.disabled list BEFORE selecting
    // suggestions, composed dependencies, pins, or session-start briefs.
    // In --resolver-only mode, fail closed when config.yaml cannot be read/parsed
    // (never treat an unreadable policy as an empty disabled list), and exclude
    // shadowed_skills so user-local Hermes skills are never bypassed via read_file.
    const isResolverOnly = Boolean(state.harnesses?.hermes?.resolver_only);
    let disabledSet = new Set();
    let policyUnreadable = false;
    try {
      const cfgFile = state.harnesses?.hermes?.config_file;
      if (cfgFile) {
        const { inspectHermesConfig } = await import('../lib/core/hooks.js');
        const insp = inspectHermesConfig(cfgFile, { hermesHome: state.harnesses?.hermes?.home });
        if (insp.exists && !insp.valid) {
          policyUnreadable = true;
          logHookError(home, 'hermes', event, new Error(insp.error?.message || 'Hermes config.yaml is unreadable; suppressing resolver-only skill routing'));
        } else {
          disabledSet = new Set(insp.disabledSkills ?? []);
        }
      }
    } catch (e) {
      policyUnreadable = true;
      logHookError(home, 'hermes', event, e);
    }
    const suppressRouting = isResolverOnly && policyUnreadable;
    const hiddenSet = new Set(disabledSet);
    if (isResolverOnly && !suppressRouting) {
      let refreshedShadows = false;
      const hermesHome = state.harnesses?.hermes?.home;
      if (hermesHome) {
        try {
          const localSkillsDir = path.join(hermesHome, 'skills');
          if (fs.existsSync(localSkillsDir)) fs.accessSync(localSkillsDir, fs.constants.R_OK);
          const { scanHermesCollisions } = await import('../lib/install/hermes.mjs');
          const ownDir = state.skills_dir || path.join(home, 'skills');
          const liveCol = scanHermesCollisions(hermesHome, ownDir, {
            configFile: state.harnesses?.hermes?.config_file,
          });
          for (const s of liveCol.shadowed ?? []) {
            if (typeof s === 'string' && s) hiddenSet.add(s);
          }
          refreshedShadows = true;
        } catch (e) {
          logHookError(home, 'hermes', event, e);
        }
      }
      if (!refreshedShadows) {
        for (const s of state.harnesses?.hermes?.shadowed_skills ?? []) {
          if (typeof s === 'string' && s) hiddenSet.add(s);
        }
      }
    }
    const hiddenSkills = hiddenSet.size ? [...hiddenSet] : null;

    // 1. Lexical routing (zero-LLM, single-pass event; suppressed when GSKILLS_RESOLVER=off while keeping level rule & maintenance intact)
    let relevant = '';
    if (!suppressRouting && !resolverKillSwitch && state.install_profile) {
      try {
        const { routeTurn } = await import('../lib/install/router-hook.mjs');
        relevant = await routeTurn(home, state, 'hermes', null, { event: laneEvent, hiddenSkills, allowOptInHint: isHermesOwnerSession(laneEvent, state) });
      } catch (e) {
        logHookError(home, 'hermes', event, e);
      }
    }

    // 2. Multi-session LRU compression-epoch <pinned_skills> (zero SOUL.md edits in standalone)
    const stateRoot = state.resolver_state_root ?? home;
    const pinEpoch = suppressRouting
      ? { deliver: false, commit() {} }
      : await shouldDeliverHermesPins(stateRoot, sessionId, {
        isFirstTurn: laneEvent.firstTurn,
        historyCount: laneEvent.history,
      });
    const pinned = !suppressRouting && pinEpoch.deliver ? renderPinned(state, 'hermes', levels, { disabledSet: hiddenSet }) : '';

    // 3. Owner-only CLI first-turn session_start_brief, mineSave, cached follow, and sync notices
    let brief = '';
    let mine = '';
    let follow = '';
    let syncMsg = '';
    let update = null;
    let notified = null;
    let pendingRecords = null;
    let pendingClearKinds = [];
    let recordedAtMs = null;
    let takenFollowNotices = [];
    let emittedFollow = false;

    if (allowHermesOwnerBrief(laneEvent, state)) {
      notified = await import('./notified.mjs').catch(() => null);
      const quietWindowMs = notified ? notified.parseQuietWindowMs(process.env.GSKILLS_NOTIFIED_QUIET_MS) : 0;
      const ledger = notified ? notified.readLedger(home) : { ok: false, entries: [] };
      const nowMs = Date.now();
      const toRecord = [];

      const mineResult = await mineSave(home, state, typeof laneEvent.cwd === 'string' && laneEvent.cwd ? laneEvent.cwd : null);
      const followRes = await followCachedDetail(home);
      if (followRes.needsBackgroundRefresh) spawnBackgroundFollowRefresh(home);
      takenFollowNotices = followRes.notices ?? [];

      if (!suppressRouting) {
        try {
          const hasPriorBrief = ledger.entries.some((e) => e.harness === 'hermes' && e.kind === 'brief');
          if (state.level >= 2 && notified) {
            const skills = sessionStartSkills(state, 'hermes', { disabledSet: hiddenSet });
            if (skills.length) {
              const fp = notified.briefFingerprint('hermes', state.level, skills, levels);
              const prior = notified.findActiveEntry(ledger.entries, { harness: 'hermes', kind: 'brief', fingerprint: fp, nowMs, quietWindowMs, sameUtcDay: true });
              if (prior) {
                brief = renderSessionStart(state, 'hermes', levels, { alreadyNotified: prior, disabledSet: hiddenSet });
              } else {
                brief = renderSessionStart(state, 'hermes', levels, { disabledSet: hiddenSet });
                toRecord.push({ harness: 'hermes', kind: 'brief', fingerprint: fp, summary: notified.briefSummaryKey(state.level, skills) });
              }
            } else if (hasPriorBrief) {
              pendingClearKinds.push({ harness: 'hermes', kind: 'brief' });
            }
          } else {
            brief = renderSessionStart(state, 'hermes', levels, { disabledSet: hiddenSet });
            if (state.level < 2 && hasPriorBrief) pendingClearKinds.push({ harness: 'hermes', kind: 'brief' });
          }
        } catch (e) {
          logHookError(home, 'hermes', event, e);
        }
      }

      if (mineResult?.line) {
        const savedCount = (mineResult.saved?.length ?? 0) + (mineResult.tracked_saved?.length ?? 0);
        const mineHead = savedCount > 0 && notified ? notified.readMineHeadRef(home) : '';
        const canDedup = savedCount === 0 || Boolean(mineHead);
        const fp = canDedup && notified ? notified.alertFingerprint('hermes', 'mine', mineHead ? [mineResult.line, mineHead] : mineResult.line) : null;
        const dup = fp ? notified.findActiveEntry(ledger.entries, { harness: 'hermes', kind: 'mine', fingerprint: fp, nowMs, quietWindowMs }) : null;
        if (!dup) {
          mine = '<gskills_mine>\nTell the user this once, alongside your first answer: ' + mineResult.line + '\n</gskills_mine>';
          if (fp) toRecord.push({ harness: 'hermes', kind: 'mine', fingerprint: fp, summary: notified.mineSummaryKey(mineResult) });
        }
      }

      if (followRes.text) {
        const followPayload = followRes.pendingState ? [followRes.text, followRes.pendingState] : followRes.text;
        const fp = notified ? notified.alertFingerprint('hermes', 'follow', followPayload) : null;
        const dup = fp ? notified.findActiveEntry(ledger.entries, { harness: 'hermes', kind: 'follow', fingerprint: fp, nowMs, quietWindowMs }) : null;
        if (!dup) {
          follow = '<gskills_follow>\nTell the user this once, alongside your first answer: ' + followRes.text + '\n</gskills_follow>';
          emittedFollow = true;
          if (fp) toRecord.push({ harness: 'hermes', kind: 'follow', fingerprint: fp, summary: notified.followSummaryKey() });
        }
      }

      const syncRes = syncNoticeDetail(home, nowMs);
      if (syncRes?.line) {
        const fp = notified ? notified.alertFingerprint('hermes', 'sync', syncRes.fingerprintPayload) : null;
        const dup = fp ? notified.findActiveEntry(ledger.entries, { harness: 'hermes', kind: 'sync', fingerprint: fp, nowMs, quietWindowMs }) : null;
        if (!dup) {
          syncMsg = '<gskills_sync>\nTell the user this once, alongside your first answer: ' + syncRes.line + '\n</gskills_sync>';
          if (fp) toRecord.push({ harness: 'hermes', kind: 'sync', fingerprint: fp, summary: notified.syncSummaryKey(syncRes.status, syncRes.count) });
        }
      } else if (syncRes?.status === 'clean' && ledger.entries.some((e) => e.harness === 'hermes' && e.kind === 'sync')) {
        pendingClearKinds.push({ harness: 'hermes', kind: 'sync' });
      }
      update = await updateLook(home);

      if (toRecord.length || pendingClearKinds.length) {
        pendingRecords = toRecord;
        recordedAtMs = nowMs;
      }
    }

    const packed = packHermesContext([
      { key: 'relevant', text: relevant },
      { key: 'pinned', text: pinned },
      { key: 'brief', text: brief },
      { key: 'mine', text: mine },
      { key: 'follow', text: follow },
      { key: 'sync', text: syncMsg },
      { key: 'update', text: update?.text ?? '' },
    ]);
    const context = packed.context;
    const deliveredRecords = (pendingRecords ?? []).filter((r) => packed.included.has(r.kind));
    if (!context) {
      // Still commit updated historyCount on repeat turns so later compaction shrink is detected
      await pinEpoch.commit();
      if (emittedFollow && takenFollowNotices.length) {
        await restoreFollowNotices(home, takenFollowNotices);
      }
      if (notified && pendingClearKinds.length) {
        try { notified.recordNotifications(home, [], { nowMs: recordedAtMs, clearKinds: pendingClearKinds, requireStateFile: true, requireHarness: 'hermes' }); } catch {}
      }
      return;
    }

    const delivered = writeStdoutSync(JSON.stringify({ context }) + '\n');
    if (delivered) {
      await pinEpoch.commit();
      if (packed.included.has('update')) update.delivered();
      if (emittedFollow && !packed.included.has('follow') && takenFollowNotices.length) {
        await restoreFollowNotices(home, takenFollowNotices);
      }
      if (notified && (deliveredRecords.length || pendingClearKinds.length)) {
        try { notified.recordNotifications(home, deliveredRecords, { nowMs: recordedAtMs, clearKinds: pendingClearKinds, requireStateFile: true, requireHarness: 'hermes' }); } catch {}
      }
    } else if (emittedFollow && takenFollowNotices.length) {
      await restoreFollowNotices(home, takenFollowNotices);
    }
  } catch (e) {
    logHookError(home, 'hermes', event, e);
  }
}

const CLAUDE_SKILL_ID_RE = /^[\w.-]+(?::[\w.-]+)?$/;
const CLAUDE_SESSION_ID_RE = /^[\x21-\x7e]{1,256}$/;

function resolveCandidateReadPath(rawPath, hookCwd) {
  if (!rawPath || typeof rawPath !== 'string') return null;
  let p = rawPath.trim();
  if (!p) return null;
  const userHome = process.env.HOME || os.homedir();
  if (p === '~') p = userHome;
  else if (p.startsWith('~/') || p.startsWith('~\\')) p = path.join(userHome, p.slice(2));
  if (path.isAbsolute(p)) return path.resolve(p);
  if (hookCwd && typeof hookCwd === 'string' && hookCwd.trim()) return path.resolve(hookCwd.trim(), p);
  return null;
}

function isCandidateSkillReadPath(resolvedPath, home, state) {
  if (!resolvedPath) return false;
  if (path.basename(resolvedPath).toLowerCase() === 'skill.md') return true;
  const roots = [home, state?.skills_dir].filter((r) => typeof r === 'string' && r.length > 0).map((r) => path.resolve(r));
  for (const root of roots) {
    const rel = path.relative(root, resolvedPath);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return true;
  }
  return false;
}

const POST_TOOL_SPEC = {
  strings: [
    'hook_event_name', 'tool_name', 'tool_input.skill', 'tool_input.file_path', 'tool_input.path', 'tool_input.absolute_path',
    'session_id', 'cwd', 'agent_id', 'subagent_id',
    'tool_response.error', 'tool_response.status', 'status', 'error',
  ],
  flags: ['is_error', 'tool_response.isError', 'tool_response.is_error', 'tool_response.error', 'error'],
};

async function resolveHarnessHookRuntime(home, state, harness) {
  const hookEnv = { ...process.env, GSKILLS_HOME: home };
  let stateRoot = state.resolver_state_root ?? home;
  let configFile = path.join(stateRoot, 'config.json');
  const isResolverOnly = Boolean(state.harnesses?.[harness]?.resolver_only) || harness === 'gemini' || harness === 'pi';
  if (state.install_profile || isResolverOnly) {
    try {
      const [{ resolverRuntime }, { gskillsPaths }] = await Promise.all([
        import('../lib/install/resolver.mjs'),
        import('../lib/install/util.mjs'),
      ]);
      const rt = resolverRuntime(gskillsPaths(hookEnv), state, hookEnv, harness);
      stateRoot = rt.paths.stateRoot;
      configFile = rt.paths.configFile;
    } catch (e) {
      if (e?.code !== 'ERR_MODULE_NOT_FOUND') logHookError(home, harness, 'post-tool-use', e);
    }
  }
  return { hookEnv, stateRoot, configFile };
}

async function handlePostToolActivation(event, harness, home, state, resolverKillSwitch = false) {
  try {
    // Leaf streaming read BEFORE importing hooks.js or resolver.mjs so non-skill
    // Read/read_file calls exit immediately within <= 20ms p50.
    const { readHookFields } = await import('../lib/core/hook-input.js');
    const parsed = await readHookFields(process.stdin, POST_TOOL_SPEC, 1024);
    if (!parsed) return;
    const f = parsed.strings;
    const flags = parsed.flags;
    const toolName = f.tool_name || '';

    // 1. Legacy Claude PostToolUse:Skill path (preserves exact existing behavior)
    if (harness === 'claude-code' && event === 'post-tool-use' && toolName === 'Skill') {
      const id = f['tool_input.skill'];
      if (f.hook_event_name !== 'PostToolUse' || !id || !CLAUDE_SKILL_ID_RE.test(id)) return;
      const session_id = f.session_id && CLAUDE_SESSION_ID_RE.test(f.session_id) ? f.session_id : undefined;
      const cwd = f.cwd ? f.cwd : undefined;
      const rawAgent = f.agent_id || f.subagent_id;
      const agent_id = rawAgent && CLAUDE_SESSION_ID_RE.test(rawAgent) ? rawAgent : undefined;
      const ev = { id, ...(session_id ? { session_id } : {}), ...(cwd ? { cwd } : {}), ...(agent_id ? { agent_id } : {}) };
      const { noteActivated, recordMandatoryCheckSkillActivation, resolveClaudeSkillActivation } = await import('../lib/core/hooks.js');
      const { hookEnv, stateRoot, configFile } = await resolveHarnessHookRuntime(home, state, 'claude-code');
      await noteActivated(stateRoot, ev.id, 'claude-code').catch((e) => logHookError(home, 'claude-code', 'post-tool-use', e));
      if (ev.id.startsWith('gsk:')) await countUse(home, ev.id.slice(4));
      const claudeCats = [state.harnesses?.['claude-code']?.catalog || 'claude-code-user', 'claude-code-plugins'];
      await recordMandatoryCheckSkillActivation?.(stateRoot, 'claude-code', claudeCats, ev.id, { sessionId: ev.session_id, configFile, env: hookEnv, allowEstablish: true }).catch(() => {});
      if (resolverKillSwitch || !state.install_profile) return;
      let routingAllowed = false;
      try {
        const { followRoutingAllowed } = await import('../lib/follow/follows.mjs');
        routingAllowed = Boolean(followRoutingAllowed(hookEnv, 'claude-code'));
      } catch (e) {
        logHookError(home, 'claude-code', 'post-tool-use', e);
        routingAllowed = false;
      }
      if (!routingAllowed) return;
      const res = await resolveClaudeSkillActivation(stateRoot, ev, {
        configFile,
        followRoutingAllowed: routingAllowed,
        env: hookEnv,
        deadlineMs: 500,
        reserve: true,
        pathRouted: Boolean(state.harnesses?.['claude-code']?.resolver_only),
      });
      if (res.error) logHookError(home, 'claude-code', 'post-tool-use', new Error(`${res.error.code}: ${res.error.message}`));
      if (res.block) {
        const delivered = writeStdoutSync(JSON.stringify({
          hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: res.block },
        }) + '\n');
        if (!delivered) await res.rollback?.();
      } else if (!res.error) {
        await res.commit();
      }
      return;
    }

    // 2. Path-routed Read / read_file activation (Claude resolver-only, Gemini AfterTool, Muse PostToolUse)
    const toolLower = toolName.toLowerCase();
    const isReadTool =
      (harness === 'claude-code' && toolLower === 'read') ||
      (harness === 'gemini' && (toolLower === 'read_file' || toolLower === 'read')) ||
      (harness === 'muse' && (toolLower === 'read' || toolLower === 'read_file'));
    if (!isReadTool) return;

    const rawReadPath = f['tool_input.file_path'] || f['tool_input.path'] || f['tool_input.absolute_path'] || '';
    const hookCwd = f.cwd || '';
    const resolvedCandidate = resolveCandidateReadPath(rawReadPath, hookCwd);
    if (!isCandidateSkillReadPath(resolvedCandidate, home, state)) return;

    const isError = Boolean(
      flags.is_error ||
      flags['tool_response.isError'] ||
      flags['tool_response.is_error'] ||
      flags['tool_response.error'] ||
      flags.error,
    );
    const toolResponseError = f['tool_response.error'] || f.error || undefined;
    const toolStatus = f['tool_response.status'] || f.status || undefined;
    if (isError || toolResponseError) return;

    const { hookEnv, stateRoot, configFile } = await resolveHarnessHookRuntime(home, state, harness);
    const catalog = state.harnesses?.[harness]?.catalog || (harness + '-user');
    const { recordPathSkillActivation, resolveClaudeSkillActivation } = await import('../lib/core/hooks.js');
    const act = await recordPathSkillActivation(
      stateRoot,
      harness,
      [catalog],
      {
        filePath: rawReadPath,
        cwd: hookCwd || undefined,
        isError,
        toolResponseError,
        toolStatus,
        sessionId: f.session_id,
      },
      { homeDir: process.env.HOME || os.homedir(), configFile, env: hookEnv },
    );
    if (act.activated) await countUse(home, act.id?.replace(/^gsk:/, ''));

    if (!resolverKillSwitch && harness === 'claude-code' && act.id && state.install_profile) {
      let routingAllowed = false;
      try {
        const { followRoutingAllowed } = await import('../lib/follow/follows.mjs');
        routingAllowed = Boolean(followRoutingAllowed(hookEnv, 'claude-code'));
      } catch (e) {
        logHookError(home, 'claude-code', 'post-tool-use', e);
        routingAllowed = false;
      }
      if (!routingAllowed) return;
      const session_id = f.session_id && CLAUDE_SESSION_ID_RE.test(f.session_id) ? f.session_id : undefined;
      const rawAgent = f.agent_id || f.subagent_id;
      const agent_id = rawAgent && CLAUDE_SESSION_ID_RE.test(rawAgent) ? rawAgent : undefined;
      const res = await resolveClaudeSkillActivation(
        stateRoot,
        { file_path: rawReadPath, ...(hookCwd ? { cwd: hookCwd } : {}), ...(session_id ? { session_id } : {}), ...(agent_id ? { agent_id } : {}) },
        {
          configFile,
          followRoutingAllowed: routingAllowed,
          env: hookEnv,
          deadlineMs: 500,
          reserve: true,
          pathRouted: Boolean(state.harnesses?.['claude-code']?.resolver_only),
        },
      );
      if (res.error) logHookError(home, 'claude-code', 'post-tool-use', new Error(`${res.error.code}: ${res.error.message}`));
      if (res.block) {
        const delivered = writeStdoutSync(JSON.stringify({
          hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: res.block },
        }) + '\n');
        if (!delivered) await res.rollback?.();
      } else if (!res.error) {
        await res.commit();
      }
    }
  } catch (e) {
    logHookError(home, harness, event, e);
  }
}

async function main() {
  const started = Date.now();
  const args = process.argv.slice(2);
  const event = args[0];
  const harnessIdx = args.indexOf('--harness');
  const harness = harnessIdx >= 0 ? args[harnessIdx + 1] : undefined;
  if (
    !['user-prompt', 'session-start', 'post-tool-use', 'pre-llm-call', 'post-tool-call', 'before-agent', 'after-tool'].includes(event) ||
    !['claude-code', 'codex', 'hermes', 'gemini', 'muse'].includes(harness)
  ) return;
  const resolverKillSwitch = String(process.env.GSKILLS_RESOLVER ?? '').trim().toLowerCase() === 'off';
  // Grok Build inherits ~/.claude/settings.json hooks and injects GROK_HOOK_EVENT.
  // Grok Build stays Level 0 in v1, so exit cleanly without touching Claude's ledger or emitting unverified hook output.
  if (harness === 'claude-code' && typeof process.env.GROK_HOOK_EVENT === 'string' && process.env.GROK_HOOK_EVENT !== '') return;

  const home = process.env.GSKILLS_HOME || path.join(process.env.HOME || os.homedir(), '.gskills');
  let state;
  try {
    state = JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'));
  } catch (e) {
    if (harness === 'hermes') logHookError(home, 'hermes', event, e);
    return;
  }
  if (!state.harnesses?.[harness]) return;

  if (harness === 'hermes') {
    await handleHermes(event, home, state, resolverKillSwitch);
    return;
  }

  if (event === 'post-tool-use' || event === 'after-tool') {
    await handlePostToolActivation(event, harness, home, state, resolverKillSwitch);
    if (harness === 'gemini') writeStdoutSync('{}\n');
    return;
  }
  const isPromptEvent = event === 'user-prompt' || (harness === 'gemini' && event === 'before-agent');
  if (!isPromptEvent && event !== 'session-start') return;
  // Kill switch disables per-turn resolver injection while keeping session-start safety checks
  // (Codex destination consent, level rule, mine-save) and Skill activation tracking intact.
  if (resolverKillSwitch && isPromptEvent) {
    let rule = null;
    try { rule = JSON.parse(fs.readFileSync(new URL('../levels.json', import.meta.url), 'utf8')); } catch {}
    const text = [renderPinned({ ...state, pins: {} }, harness, rule), unattendedNote(home, state, harness, readStdin() ?? {}, (sub) => syncHomeCommand(home, sub))].filter(Boolean).join('\n');
    if (text) writeStdoutSync(JSON.stringify({ hookSpecificOutput: { hookEventName: harness === 'gemini' ? 'BeforeAgent' : 'UserPromptSubmit', additionalContext: text } }) + '\n');
    else if (harness === 'gemini') writeStdoutSync('{}\n');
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
  let update = null;
  let refused = null;

  if (isPromptEvent) {
    text = [renderPinned(state, harness, levels), unattendedNote(home, state, harness, input, (sub) => syncHomeCommand(home, sub))].filter(Boolean).join('\n');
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

    let syncMsg = '';
    const syncRes = syncNoticeDetail(home, nowMs);
    if (syncRes?.line) {
      const fp = notified ? notified.alertFingerprint(harness, 'sync', syncRes.fingerprintPayload) : null;
      const dup = fp ? notified.findActiveEntry(ledger.entries, { harness, kind: 'sync', fingerprint: fp, nowMs, quietWindowMs }) : null;
      if (!dup) {
        syncMsg = '<gskills_sync>\nTell the user this once, alongside your first answer: ' + syncRes.line + '\n</gskills_sync>';
        if (fp) toRecord.push({ harness, kind: 'sync', fingerprint: fp, summary: notified.syncSummaryKey(syncRes.status, syncRes.count) });
      }
    } else if (syncRes?.status === 'clean' && ledger.entries.some((e) => e.harness === harness && e.kind === 'sync')) {
      pendingClearKinds.push({ harness, kind: 'sync' });
    }

    update = await updateLook(home);
    refused = refusedNotice(home, state, harness, input, (sub) => syncHomeCommand(home, sub));
    text = [brief, refused?.text, mine, follow, syncMsg, update?.text].filter(Boolean).join('\n');
    if (heldMsg) text = [text, heldMsg].filter(Boolean).join('\n\n');
    if (toRecord.length || pendingClearKinds.length) {
      pendingRecords = toRecord;
      recordedAtMs = nowMs;
    }
  }
  if (isPromptEvent && state.install_profile) {
    try {
      const { routeTurn } = await import('../lib/install/router-hook.mjs');
      const block = await routeTurn(home, state, harness, input);
      if (block) text = [text, block].filter(Boolean).join('\n\n');
    } catch (e) {
      logHookError(home, harness, event, e);
    }
  }
  if (!text) {
    if (notified && pendingClearKinds.length) {
      try { notified.recordNotifications(home, [], { nowMs: recordedAtMs, clearKinds: pendingClearKinds, requireStateFile: true, requireHarness: harness }); } catch {}
    }
    if (harness === 'gemini') writeStdoutSync('{}\n');
    return;
  }
  const hookEventName = isPromptEvent
    ? (harness === 'gemini' ? 'BeforeAgent' : 'UserPromptSubmit')
    : 'SessionStart';
  const delivered = writeStdoutSync(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext: text } }) + '\n');
  if (delivered) update?.delivered();
  else refused?.undo();
  if (delivered && notified && (pendingRecords?.length || pendingClearKinds.length)) {
    try { notified.recordNotifications(home, pendingRecords ?? [], { nowMs: recordedAtMs, clearKinds: pendingClearKinds, requireStateFile: true, requireHarness: harness }); } catch {}
  } else if (!delivered && emittedFollow && takenFollowNotices.length) {
    await restoreFollowNotices(home, takenFollowNotices);
  }
}

try { await main(); } catch (e) {
  const errHome = process.env.GSKILLS_HOME || path.join(process.env.HOME || os.homedir(), '.gskills');
  if (fs.existsSync(path.join(errHome, 'state.json'))) {
    const argv = process.argv.slice(2);
    const hIdx = argv.indexOf('--harness');
    const errHarness = hIdx >= 0 && argv[hIdx + 1] ? argv[hIdx + 1] : 'unknown';
    logHookError(errHome, errHarness, argv[0] || 'unknown', e);
  }
}
process.exit(0);
