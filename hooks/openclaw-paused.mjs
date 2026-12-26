// Says in the owner's OpenClaw chat that a new gskills version is out, once per
// version, or that automatic updates are paused, why, and what ends it, at most
// once a day. gskills' OpenClaw plugins call it before a prompt.
import fs from 'node:fs';
import { pausedUpdates, readSyncState, syncPaths } from '../lib/install/sync-state.mjs';
import { noticeDelivered, startUpdateCheck, updateNotice } from '../lib/install/update-notice.mjs';
import { startSend } from '../lib/install/telemetry.mjs';
import { gskillsPaths } from '../lib/install/util.mjs';
import { alertFingerprint, findActiveEntry, readLedger, recordNotifications } from './notified.mjs';

const OTHER_SESSION_RE = /(?:^|:)(?:group|channel|room|broadcast|guild|supergroup|subagent|cron|acp|hook|relay):/i;

// A person's own message, in a chat with nobody else in it, from the gateway's
// owner. webchat is the gateway's own chat, open to those who sign in to it.
export function isOwnerChat(event, ctx, ownerIds) {
  const pick = (k) => ctx?.[k] ?? event?.[k];
  const source = pick('inputProvenance')?.kind;
  if ((pick('trigger') ?? 'user') !== 'user' || (source && source !== 'external_user')) return false;
  if (OTHER_SESSION_RE.test(String(pick('sessionKey') ?? ''))) return false;
  const audience = pick('memoryAudience')?.kind;
  if (audience === 'conversation' || pick('senderIsOwner') === false) return false;
  const channel = String(pick('messageProvider') ?? pick('channel') ?? '').trim().toLowerCase();
  if (audience === 'owner-private' || pick('senderIsOwner') === true || channel === 'webchat') return true;
  const sender = String(pick('senderId') ?? '').trim();
  if (!sender) return false;
  const owners = new Set(ownerIds.map((id) => String(id).trim()).filter((id) => id !== '*'));
  return ['', channel + ':', channel + ':user:'].some((prefix) => owners.has(prefix + sender));
}

// GBrain keeps the owner's sender ids per agent.
function gbrainOwnerIds(file, agentId) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).agents[agentId].owner_sender_ids ?? []; } catch { return []; }
}

// The text to add to this prompt, or null. It is recorded before it is returned,
// so a home where nothing can be recorded stays quiet instead of repeating it.
export function takePausedNotice(home, { event, ctx, config, gbrainState = null, env = process.env, nowMs = Date.now() }) {
  const owners = [
    ...(Array.isArray(config?.commands?.ownerAllowFrom) ? config.commands.ownerAllowFrom : []),
    ...(gbrainState ? gbrainOwnerIds(gbrainState, ctx?.agentId || 'main') : []),
  ];
  if (!isOwnerChat(event, ctx, owners)) return null;
  const homeEnv = { ...env, GSKILLS_HOME: home };
  const paths = gskillsPaths(homeEnv);
  const notice = updateNotice(paths, homeEnv);
  startUpdateCheck(paths, homeEnv);
  startSend(paths, homeEnv);
  if (notice) {
    if (!noticeDelivered(paths, notice)) return null;
    return '<gskills_update>\nTell the user this once, alongside your answer, and nobody else. Run none of the commands unless they ask you to.\n' + notice.text + '\n</gskills_update>';
  }
  const entry = { harness: 'openclaw', kind: 'paused', fingerprint: alertFingerprint('openclaw', 'paused', 'paused') };
  if (findActiveEntry(readLedger(home).entries, { ...entry, nowMs })) return null;
  const paused = pausedUpdates(paths, homeEnv);
  if (!paused) return null;
  // The scheduled check still runs for a pin. When it found
  // nothing newer, nothing is held back.
  const stopped = fs.existsSync(syncPaths(paths, homeEnv).disabledFile)
    || ['GSKILLS_UPDATE_CHECK', 'GSKILLS_AUTO_UPDATE'].some((name) => String(env[name] ?? '').toLowerCase() === 'off');
  const { last_status: found, called_back: back } = readSyncState(paths, homeEnv);
  if (!stopped && found === 'up_to_date') return null;
  if (!recordNotifications(home, [entry], { nowMs, requireStateFile: true, requireHarness: 'openclaw' }).written) return null;
  return '<gskills_sync>\nTell the user this once, alongside your answer, and nobody else. Leave the setting as it is unless they ask you to change it.\n'
    + (back && found === 'pinned_update_available' ? 'gskills ' + back.from + ', which is installed here, was called back. The current release is ' + back.to + '. ' : '')
    + 'gskills\' automatic updates are paused: ' + paused.reasons.join(', and ') + '. To end this: ' + paused.resume + '\n</gskills_sync>';
}
