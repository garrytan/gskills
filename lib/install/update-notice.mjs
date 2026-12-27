// What gskills says about new versions of itself: the one-time line about what
// an update did to the update setting, and one line per version. The look at
// the release repository runs in a process of its own, so nothing waits for it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isCommitPinnedReceipt, readSyncState, syncPaths, updateMode } from './sync-state.mjs';
import { BUN_SAFE_FLAGS, homeCommand, readJson, writeFileAtomic } from './util.mjs';

const DAY_MS = 24 * 3600_000;
const checkFile = (paths) => path.join(syncPaths(paths).root, 'update-check.json');
const toldFile = (paths) => path.join(syncPaths(paths).root, 'update-told.json');
const read = (file) => { try { return readJson(file, null) ?? {}; } catch { return {}; } };
const write = (file, data) => writeFileAtomic(file, JSON.stringify(data, null, 2) + '\n', 0o600);
const installed = (paths) => read(paths.receipt).source?.commit ?? null;

const SAYS = {
  off: 'gskills does not look for new versions by itself.',
  notify: 'gskills tells you once when a new version is out, and installs nothing without you.',
  auto: 'gskills installs new versions by itself.',
};

export function updateChoices(paths, env, mode) {
  const cmd = (word) => homeCommand(paths, env, 'updates ' + word);
  const why = mode.source !== 'env' ? '' : ' ' + mode.switches.map((s) => s + '=off').join(' and ') + (mode.switches.length > 1 ? ' are' : ' is') + ' set. That wins until you run: unset ' + mode.switches.join(' ');
  return 'Updates: ' + mode.mode + '. ' + SAYS[mode.mode] + why
    + '\n  Only tell me: ' + cmd('notify') + '    Install them by itself: ' + cmd('auto') + '    Neither: ' + cmd('off');
}

const KEPT = {
  off: 'Nothing changed for you: updates were off here, and they stay off.',
  notify: 'What changed for you: gskills now tells you once when a new version is out.',
  auto: 'Nothing changed for you: this install updated itself, and it keeps doing that.',
};

// The one-time line for an install that got the setting with an update.
export function settledNotice(paths, env, state = readSyncState(paths, env)) {
  if (!state.updates_note || read(toldFile(paths)).note === state.updates_note) return null;
  const mode = updateMode(paths, env, state);
  return { text: 'gskills now has one setting for its own updates. ' + KEPT[mode.mode] + '\n' + updateChoices(paths, env, mode), told: { note: state.updates_note } };
}

// Automatic updates with a working job need no notice: the job installs.
function watching(paths, env, state) {
  const { mode } = updateMode(paths, env, state);
  return mode === 'notify' || (mode === 'auto' && !state.schedule?.enabled) ? mode : null;
}

// What to say now, or null. Call noticeDelivered once it reached the person; it
// returns whether that could be saved.
export function updateNotice(paths, env) {
  const state = readSyncState(paths, env);
  const settled = settledNotice(paths, env, state);
  if (settled) return settled;
  const mode = watching(paths, env, state);
  if (!mode) return null;
  const { offer } = read(checkFile(paths));
  if (!offer || offer.installed !== installed(paths) || read(toldFile(paths)).offer === offer.key) return null;
  const cmd = (sub) => homeCommand(paths, env, sub);
  const pinned = !state.config.track_channel_explicit && isCommitPinnedReceipt(read(paths.receipt)) === 'pinned';
  return {
    text: (offer.withdrawn ? 'gskills ' + offer.current + ', which you have, was called back. The current version is ' + offer.latest + '.\n'
      : 'gskills ' + offer.latest + ' is out (you have ' + (offer.current ?? 'an older version') + ').\n')
      + 'Install it: ' + cmd('sync') + (pinned ? ' (this also ends the pin)' : '') + (mode === 'notify' ? '    Always do this: ' + cmd('updates auto') : '') + '    Stop telling me: ' + cmd('updates off'),
    told: { offer: offer.key },
  };
}

export function noticeDelivered(paths, notice) {
  try { write(toldFile(paths), { ...read(toldFile(paths)), ...notice.told }); return true; } catch { return false; }
}

// Starts the look at the release repository at most once a day, and returns at once.
export function startUpdateCheck(paths, env, nowMs = Date.now()) {
  try {
    if (env.CI === 'true' || env.CI === '1' || !fs.existsSync(paths.state) || !watching(paths, env, readSyncState(paths, env))) return false;
    const last = read(checkFile(paths));
    if (Math.abs(nowMs - Date.parse(last.started_at)) < DAY_MS) return false;
    const cli = path.join(paths.app, 'lib', 'install', 'cli.mjs');
    if (!fs.existsSync(cli)) return false;
    write(checkFile(paths), { ...last, started_at: new Date(nowMs).toISOString() });
    const child = spawn(process.execPath, [...(process.versions.bun ? BUN_SAFE_FLAGS : []), cli, 'updates', '--background'], { detached: true, stdio: 'ignore', windowsHide: true, cwd: paths.gskills, env: { ...env, GSKILLS_HOME: paths.gskills } });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
}

// Saves what the background look found. status is the update_status block.
export function saveUpdateCheck(paths, status, targetCommit) {
  const last = read(checkFile(paths));
  const from = installed(paths);
  write(checkFile(paths), {
    started_at: last.started_at ?? new Date().toISOString(),
    checked_at: status.checked_at,
    offer: status.update_available === null ? last.offer ?? null
      : status.update_available ? { key: status.withdrawn ? 'withdrawn:' + from + ':' + targetCommit : targetCommit, withdrawn: Boolean(status.withdrawn), latest: status.latest, current: status.current, installed: from } : null,
  });
}

export const lastUpdateCheck = (paths) => read(checkFile(paths)).checked_at ?? null;
