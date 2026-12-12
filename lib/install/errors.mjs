import fs from 'node:fs';
import path from 'node:path';
import { RULES as PRIVACY_RULES } from '../privacy-check.mjs';

export const DOCS = 'https://github.com/garrytan/gskills/blob/main/lib/install/ERRORS.md';

// side: what the failure leaves behind (none, partial, complete, unknown).
// retries: how many times the same command is safe to run again unchanged.
// outcome: for follow and share codes, the command result's outcome, whose
// exit code is in EXITS.
export const CODES = {
  GSKILLS_BUN_MISSING: { side: 'none', retries: 3, exit: 1 },
  GSKILLS_GBRAIN_MISSING: { side: 'none', retries: 3, exit: 1 },
  GSKILLS_GBRAIN_TOO_OLD: { side: 'none', retries: 3, exit: 1 },
  GSKILLS_GBRAIN_RUNTIME_ERROR: { side: 'none', retries: 3, exit: 1 },
  GSKILLS_HARNESS_NOT_FOUND: { side: 'none', retries: 3, exit: 1 },
  GSKILLS_OPENCLAW_NOT_FOUND: { side: 'none', retries: 3, exit: 1 },
  GSKILLS_OPENCLAW_SKILLS_LIST_FAILED: { side: 'none', retries: 3, exit: 1 },
  GSKILLS_GBRAIN_HOME_MISMATCH: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_OPENCLAW_NO_PIN_AGENT: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_OPENCLAW_CONFIG_WRITE_FAILED: { side: 'partial', retries: 2, exit: 1 },
  GSKILLS_OPENCLAW_PLUGIN_INSTALL_FAILED: { side: 'partial', retries: 1, exit: 1 },
  GSKILLS_OPENCLAW_PLUGIN_DENIED: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_OPENCLAW_INDEX_PENDING: { side: 'partial', retries: 2, exit: 1 },
  GSKILLS_PLUGIN_INSTALL_FAILED: { side: 'partial', retries: 2, exit: 1 },
  GSKILLS_PLUGIN_CONFLICT: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_RESOLVER_SETUP_FAILED: { side: 'partial', retries: 2, exit: 1 },
  GSKILLS_PINS_FAILED: { side: 'partial', retries: 2, exit: 1 },
  GSKILLS_HOOKS_FAILED: { side: 'partial', retries: 2, exit: 1 },
  GSKILLS_SETTINGS_CORRUPT: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_HERMES_CONFIG_REFUSED: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_HERMES_CONFIG_UNSUPPORTED: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_HERMES_CONFIG_MANAGED: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_HERMES_CONFIG_CONFLICT: { side: 'none', retries: 3, exit: 1 },
  GSKILLS_HERMES_LOCK_BUSY: { side: 'none', retries: 3, exit: 1 },
  GSKILLS_HERMES_ALLOWLIST_REFUSED: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_HERMES_GBRAIN_HOOK_CONFLICT: { side: 'partial', retries: 0, exit: 1 },
  GSKILLS_DOCTOR_HERMES: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_MUSE_SETTINGS_UNSUPPORTED: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_DOCTOR_CLAUDE_GBRAIN_CONFLICT: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_DOCTOR_RESOLVER_HEALTH: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_GEMINI_HOOKS_DISABLED: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_GROK_BOT_DIR_MISSING: { side: 'none', retries: 3, exit: 1 },
  GSKILLS_GROK_BOT_PATH_UNSAFE: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_GROK_BOT_BRAIN_UNAVAILABLE: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_GROK_BOT_RENDER_FAILED: { side: 'partial', retries: 0, exit: 1 },
  GSKILLS_DOCTOR_GROK_BOT: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_LEVEL_INVALID: { side: 'none', retries: 0, exit: 2 },
  GSKILLS_PARTIAL_INSTALL: { side: 'partial', retries: 1, exit: 1 },
  GSKILLS_UPGRADE_CONFLICT: { side: 'none', retries: 0, exit: 3 },
  GSKILLS_PLUGIN_EDIT_CONFLICT: { side: 'none', retries: 0, exit: 3 },
  GSKILLS_NOT_INSTALLED: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_ROLLBACK_BLOCKED: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_USAGE: { side: 'none', retries: 0, exit: 2 },
  GSKILLS_GUARD_BUSY: { side: 'none', retries: 3, exit: 1 },
  GSKILLS_GUARD_PARTIAL: { side: 'partial', retries: 0, exit: 3 },
  GSKILLS_GUARD_CODEX_REFUSED: { side: 'partial', retries: 0, exit: 1 },
  GSKILLS_GUARD_CODEX_UNAVAILABLE: { side: 'none', retries: 1, exit: 1 },
  GSKILLS_GUARD_CONFIG_UNREADABLE: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_GUARD_ORPHAN: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_RELEASE_MANIFEST_MISMATCH: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_RELEASE_NOT_FOUND: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_RELEASE_FETCH_FAILED: { side: 'none', retries: 3, exit: 1 },
  GSKILLS_RELEASE_DIGEST_MISMATCH: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_RELEASE_NO_MANIFEST: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_RELEASE_INCOMPATIBLE: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_RELEASE_NOT_A_CHECKOUT: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_RELEASE_LINKED_FILE: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_DOCTOR_NO_RECEIPT: { side: 'none', retries: 0, exit: 3 },
  GSKILLS_DOCTOR_RECEIPT_UNREADABLE: { side: 'none', retries: 0, exit: 3 },
  GSKILLS_DOCTOR_MANIFEST_UNREADABLE: { side: 'none', retries: 0, exit: 3 },
  GSKILLS_DOCTOR_WRONG_RELEASE: { side: 'none', retries: 0, exit: 3 },
  GSKILLS_DOCTOR_MISMATCH: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_DOCTOR_CLAUDE_PLUGIN: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_MINE_NO_GIT: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_MINE_BUSY: { side: 'none', retries: 3, exit: 1, quiet_exit: 1 },
  GSKILLS_MINE_DETACHED: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_MINE_MERGE_IN_PROGRESS: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_MINE_DIRTY: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_MINE_FLAGGED: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_MINE_ADMISSION: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_MINE_COMMIT_FAILED: { side: 'none', retries: 1, exit: 1 },
  GSKILLS_MINE_COPIES_DIFFER: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_MINE_SLOW: { side: 'partial', retries: 3, exit: 1 },
  GSKILLS_MINE_MERGE_CONFLICT: { side: 'none', retries: 0, exit: 3 },
  GSKILLS_MINE_BASE_UNKNOWN: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_MINE_SAFETY_BLOCKED: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was merged; your saved and installed skills are unchanged. Review the findings, decline the update with "gskills mine merge <skill> --decline", or explicitly adopt it with "--allow-safety-change".' },
  GSKILLS_MINE_SAFETY_AUDIT_FAILED: { side: 'none', retries: 1, exit: 8, outcome: 'unknown', recovery: 'Nothing was merged; your saved and installed skills are unchanged. Fix the auditor model configuration or credentials and retry, or omit --safety-audit to run the offline deterministic check.' },
  GSKILLS_MINE_NEEDS_PERSON: { side: 'none', retries: 0, exit: 6, outcome: 'waiting' },
  GSKILLS_MINE_REVIEW_STALE: { side: 'none', retries: 0, exit: 7, outcome: 'stale', recovery: 'Nothing was changed. Run the dry-run command again to get a fresh review.' },
  GSKILLS_MINE_TRACK_COLLISION: { side: 'none', retries: 0, exit: 2, outcome: 'refused', recovery: 'Nothing was changed; no source registration was modified. Run the command again with one of the source ids listed above.' },
  GSKILLS_MINE_WAITING: { side: 'none', retries: 0, exit: 4, outcome: 'waiting', recovery: 'Nothing was changed. Review the preview and run the confirm command in next_action to proceed, or do nothing to keep it local-only.' },
  GSKILLS_MINE_OPENCLAW_UNSUPPORTED: { side: 'none', retries: 0, exit: 2, outcome: 'refused', recovery: 'Nothing was changed on this OpenClaw host; its skills and configuration stay as they are.' },
  GSKILLS_MINE_HOST_ROOTS_STALE: { side: 'none', retries: 1, exit: 1, outcome: 'stale', recovery: 'Recorded host versions are unchanged. Refresh roots with the gateway\'s OpenClaw settings, then run "gskills mine save" again.' },
  GSKILLS_MINE_HOST_ROOTS_UNREADABLE: { side: 'none', retries: 0, exit: 1, outcome: 'refused', recovery: 'Nothing was changed. Refresh host roots to rebuild host-roots.json with the same neutral labels from the host records.' },
  GSKILLS_MINE_HOST_NO_ROOTS: { side: 'none', retries: 1, exit: 4, outcome: 'offline', recovery: 'Nothing was changed. Check that openclaw answers as the gateway\'s user, then run "gskills mine save" again.' },
  GSKILLS_MINE_HOST_UNREADABLE: { side: 'none', retries: 1, exit: 1, outcome: 'partial', recovery: 'That root or skill was skipped and earlier versions stay as they are. Fix its permissions for the gateway\'s user, then run "gskills mine save" again.' },
  GSKILLS_MINE_HOST_CHANGING: { side: 'none', retries: 3, exit: 1, outcome: 'partial', recovery: 'That skill was skipped whole so no half-written copy was saved. Run "gskills mine save" again once edits to it finish.' },
  GSKILLS_MINE_HOST_LINKED: { side: 'none', retries: 0, exit: 1, outcome: 'refused', recovery: 'Nothing was copied from the linked folder. Replace the symbolic link with a real directory if you want host history for it.' },
  GSKILLS_MINE_HOST_OWN_GIT: { side: 'none', retries: 0, exit: 1, outcome: 'refused', recovery: 'That skill already keeps its own git history, so gskills left it alone.' },
  GSKILLS_MINE_HOST_TOO_LARGE: { side: 'none', retries: 0, exit: 1, outcome: 'refused', recovery: 'That skill exceeds the storage limit (200 files, 16 MB total, or 256 KB SKILL.md), so gskills left it out. Remove large generated files or move them outside the skill folder.' },
  GSKILLS_MINE_HOST_WRONG_USER: { side: 'none', retries: 0, exit: 1, outcome: 'refused', recovery: 'Nothing was changed. Run the command as the user that owns GSKILLS_HOME and its repository.' },
  GSKILLS_MINE_HOST_PARTIAL: { side: 'partial', retries: 3, exit: 1, quiet_exit: 1, outcome: 'partial', recovery: 'The roots that were walked are saved; skipped, unreadable, or stale roots kept their earlier versions and will be retried on the next save.' },
  GSKILLS_MINE_HOST_NOTHING_SAVED: { side: 'none', retries: 3, exit: 4, quiet_exit: 4, outcome: 'partial', recovery: 'No host root was walked, so nothing was saved and existing history is unchanged. Fix the root or OpenClaw error above and run "gskills mine save" again.' },
  GSKILLS_MINE_HOST_ROLLED_BACK: { side: 'none', retries: 0, exit: 1, quiet_exit: 1, outcome: 'refused', recovery: 'Scheduled host capture is stopped after rolling back to a release without host capture. Remove the scheduled entry or upgrade to a supported release.' },
  GSKILLS_MINE_HOST_LIVE_CHANGED: { side: 'none', retries: 0, exit: 1, outcome: 'stale', recovery: 'Nothing in the host skill folder was moved. Run "gskills mine restore" again to generate a fresh put-back script for the current live folder.' },
  GSKILLS_MINE_HOST_PUTBACK_FAILED: { side: 'partial', retries: 0, exit: 1, outcome: 'partial', recovery: 'Check the put-back error message and run "gskills mine status" or "gskills mine host recover" to inspect the live folder and recorded paths.' },
  GSKILLS_FOLLOW_SOURCE_INVALID: { side: 'none', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_FOLLOW_FETCH_FAILED: { side: 'none', retries: 2, exit: 8, outcome: 'offline' },
  GSKILLS_FOLLOW_NO_SKILLS: { side: 'none', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_FOLLOW_TOO_BIG: { side: 'none', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_FOLLOW_GH_MISSING: { side: 'none', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_FOLLOW_GH_SIGNED_OUT: { side: 'none', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_FOLLOW_AUTH_SCOPE: { side: 'none', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_FOLLOW_REFUSED: { side: 'none', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_CHECK_REFUSED: { side: 'none', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_CHECK_NO_SKILLS: { side: 'none', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_CHECK_INCOMPLETE: { side: 'none', retries: 1, exit: 8, outcome: 'unknown' },
  GSKILLS_NEEDS_PERSON: { side: 'none', retries: 0, exit: 6, outcome: 'waiting' },
  GSKILLS_FOLLOW_DIGEST_STALE: { side: 'none', retries: 0, exit: 7, outcome: 'stale' },
  GSKILLS_FOLLOW_NAME_TAKEN: { side: 'none', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_FOLLOW_DIRS_FULL: { side: 'none', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_FOLLOW_DRIFT: { side: 'none', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_FOLLOW_PATH_ESCAPE: { side: 'none', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_FOLLOW_PATH_TAKEN: { side: 'none', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_FOLLOW_INCOMPLETE: { side: 'partial', retries: 0, exit: 8, outcome: 'unknown' },
  GSKILLS_FOLLOW_NOW_REFUSED: { side: 'complete', retries: 0, exit: 5, outcome: 'refused' },
  GSKILLS_FOLLOW_SAFETY_BLOCKED: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was changed; the version you approved keeps loading. Review the findings, keep the approved version, or re-run with "--allow-safety-change" if you intend to adopt the safety change.' },
  GSKILLS_FOLLOW_SAFETY_AUDIT_FAILED: { side: 'none', retries: 1, exit: 8, outcome: 'unknown', recovery: 'Nothing was changed; the version you approved keeps loading. Fix the auditor model configuration or credentials and retry, or omit --safety-audit to run the offline deterministic check.' },
  GSKILLS_COMPOSE_NOT_FOUND: { side: 'none', retries: 0, exit: 1, recovery: 'Nothing was changed; this command only reads.' },
  GSKILLS_RESOLVER_INSPECT_FAILED: { side: 'none', retries: 1, exit: 1, recovery: 'Nothing was changed; this command only reads.' },
  GSKILLS_INDEX_INCOMPATIBLE: { side: 'none', retries: 0, exit: 1, recovery: 'Nothing was changed; this command only reads.' },
  GSKILLS_INDEX_CORRUPT: { side: 'none', retries: 0, exit: 1, recovery: 'Nothing was changed; this command only reads.' },
  GSKILLS_ORIGIN_STALE: { side: 'none', retries: 0, exit: 1, recovery: 'Nothing was changed. Point origin at a reachable repository or reset it to the default origin, then retry.' },
  GSKILLS_SYNC_LOCK_BUSY: { side: 'none', retries: 3, exit: 1, recovery: 'Nothing was changed. Wait for the active sync process to finish, then run gskills sync again.' },
  GSKILLS_SYNC_DIRTY_CHECKOUT: { side: 'none', retries: 0, exit: 6, outcome: 'waiting', recovery: 'Nothing was changed. Save or clean local checkout edits, then adopt a tracking channel with --adopt-channel stable or --adopt-channel main.' },
  GSKILLS_SYNC_RUNTIME_SWAP_FAILED: { side: 'partial', retries: 1, exit: 1, recovery: 'The previous runtime generation stays intact. Inspect gskills status or run gskills rollback.' },
  GSKILLS_SYNC_REEXEC_FAILED: { side: 'unknown', retries: 0, exit: 1, recovery: 'Read the stderr tail or trace file, inspect gskills status, and run gskills rollback if needed.' },
  GSKILLS_SYNC_DISPATCH_FAILED: { side: 'none', retries: 1, exit: 1, recovery: 'Stage-1 updates stay intact and the failed merge attempt was discarded. Run gskills sync --context or gskills sync retry <item_id>.' },
  GSKILLS_SYNC_DISPATCH_APPROVAL_STALL: { side: 'none', retries: 0, exit: 1, recovery: 'Stage-1 updates stay intact; the stalled item is marked human_only. Inspect with gskills sync --context and apply manually.' },
  GSKILLS_SYNC_VERIFY_FAILED: { side: 'partial', retries: 1, exit: 1, recovery: 'Fix the failing skill or harness named above, then run gskills sync --verify.' },
  GSKILLS_SYNC_SCHEDULE_FAILED: { side: 'none', retries: 2, exit: 1, recovery: 'Nothing was scheduled. Inspect backend output or run gskills sync schedule --backend print for manual setup.' },
  GSKILLS_SYNC_SCHEDULE_REMOVE_FAILED: { side: 'none', retries: 2, exit: 1, recovery: 'Nothing in your gskills home was deleted. Remove the scheduled entry with the command printed above, or pass --force.' },
  GSKILLS_SYNC_OFFLINE: { side: 'none', retries: 2, exit: 8, outcome: 'offline', recovery: 'Nothing was changed. Check your network connection or origin reachability, then retry.' },
  GSKILLS_SYNC_APPLY_STALE: { side: 'none', retries: 0, exit: 7, outcome: 'stale', recovery: 'Nothing was changed because the live skill or sync state changed since the merge was prepared. Run gskills sync again.' },
  GSKILLS_SYNC_FAILING: { side: 'none', retries: 1, exit: 1, recovery: 'Inspect gskills sync status and the run log to diagnose repeated sync failures.' },
  GSKILLS_SYNC_NO_ADAPTER: { side: 'none', retries: 0, exit: 1, recovery: 'Configure a supported adapter or pass --dispatch-cmd, or inspect queued items with gskills sync status.' },
  GSKILLS_SYNC_RUNTIME_UPGRADE_REQUIRED: { side: 'none', retries: 0, exit: 6, outcome: 'waiting', recovery: 'Nothing was changed because this target requires a newer installer format while runtime upgrades are frozen. Run gskills sync interactively to upgrade the runtime.' },
  GSKILLS_MIGRATE_STALE: { side: 'none', retries: 0, exit: 7, outcome: 'stale', recovery: 'Nothing was changed because Codex skills or symlinks changed since preview. Re-run preview to get a fresh plan token.' },
  GSKILLS_MIGRATE_FAILED: { side: 'none', retries: 1, exit: 1, recovery: 'Migration rolled back cleanly; Codex symlinks and gskills state remain at their prior working set.' },
  GSKILLS_REMOTE_AUTH_FAILED: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_REMOTE_UNREACHABLE: { side: 'none', retries: 3, exit: 1 },
  GSKILLS_REMOTE_UNSUPPORTED: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_REMOTE_NOT_CONFIGURED: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_REMOTE_LAUNCHER_BROKEN: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_REMOTE_HOST_ONLY_DEPENDENCY: { side: 'none', retries: 0, exit: 1 },
  GSKILLS_LOCKED_REGISTRY_INVALID: { side: 'none', retries: 0, exit: 1, recovery: 'Nothing was changed. Restore config/locked-upstream-skills.json or run gskills sync to repair your runtime.' },
  GSKILLS_STAMP_INVALID: { side: 'none', retries: 0, exit: 2, outcome: 'usage', recovery: 'Nothing was changed. Fix the invalid provenance, date, or eval argument and run gskills mine stamp again.' },
  GSKILLS_STAMP_DECLINED: { side: 'partial', retries: 0, exit: 4, outcome: 'partial', recovery: 'SKILL.md was left untouched while eval-stamp.json was written in the eval output folder. Fix the reported eval validity defect and re-run.' },
  GSKILLS_STAMP_LOCKED_UPSTREAM: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was changed. Upstream-locked GBrain skills stay byte-identical in gskills; stamp provenance upstream in garrytan/gbrain and pull via a gskills.json floor bump.' },
  GSKILLS_STAMP_STALE: { side: 'none', retries: 1, exit: 7, outcome: 'stale', recovery: 'SKILL.md was not overwritten and the concurrent edit was preserved. Inspect the staged patch file, then re-run gskills mine stamp.' },
  GSKILLS_STAMP_UNEXPECTED: { side: 'unknown', retries: 0, exit: 1, recovery: 'gskills mine stamp hit an unexpected error and never touched the install journal. Inspect the trace and SKILL.md before retrying.' },
  GSKILLS_UNEXPECTED: { side: 'unknown', retries: 0, exit: 1 },
};

// The exit codes follow and share commands use (ERRORS.md, "Exit codes"),
// one per outcome of a command's result.
export const EXITS = { success: 0, usage: 2, partial: 4, refused: 5, waiting: 6, stale: 7, offline: 8, unknown: 8 };

export class GskillsError extends Error {
  constructor(code, message, opts = {}) {
    super(message);
    if (!CODES[code]) throw new Error('unknown error code ' + code);
    this.code = code;
    this.fix = opts.fix;
    this.recovery = opts.recovery;
    this.cause = opts.cause;
    this.context = opts.context ?? {};
    this.side = opts.side ?? CODES[code].side;
    this.retries = opts.retries ?? CODES[code].retries;
    this.exit = opts.exit ?? CODES[code].exit;
    this.outcome = opts.outcome ?? CODES[code].outcome;
  }
}

const RECOVERY = {
  none: 'Nothing was changed. Run the fix, then run the same command again.',
  partial: 'Some changes were made and recorded in the install journal. Run the fix, then "install.mjs --resume" to finish, or "install.mjs --rollback" to undo them.',
  complete: 'The change finished; only a follow-up step failed.',
  unknown: 'The installer stopped somewhere unexpected. "install.mjs --rollback" restores every file it recorded before the stop.',
};

const SECRET_RULES = PRIVACY_RULES.filter((r) => r.kind === 'secret');
const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const SECRET_KEY_RE = /(?:api[_-]?key|private[_-]?key|secret|token|password|passwd|auth(?:orization)?(?:[_-]?header)?)(?:$|[_-])|^tokens$/i;
const AUTH_QUOTED_HEADER_RE = /((?:\\?["'])?)(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]*authorization)\1(\s*[:=]\s*)(\\?["'])(?:(Bearer|Basic|Token)\s+)?(?!\[redacted\]\4)(?:(?!\4)(?:\\[^\r\n]|[^\\\r\n]))+\4/gi;
const AUTH_UNQUOTED_HEADER_RE = /((?:\\?["'])?)(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]*authorization)\1(\s*[:=]\s*)((?:\\?["'])?)(?!(?:(?:Bearer|Basic|Token)\s+)?\[redacted\])(?:(Bearer|Basic|Token)\s+)?((?:\\?["'])?)(?!\[redacted\])[^\s'",;)}\]`]{4,}\6/gi;
const BEARER_RE = /\bBearer\s+(["']?)(?!\[redacted\])[^\s'",;)}\]`]{6,}\1/gi;
const BASIC_RE = /\bBasic\s+(["']?)(?!\[redacted\])([A-Za-z0-9+/=_-]{6,})\1/gi;
const SECRET_QUOTED_KV_RE = /((?:\\?["'])?)(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]*(?:api[_-]?key|secret(?:[_-]?(?:access[_-]?)?key)?|private[_-]?key|access[_-]?key|token|password|passwd))\1(\s*[:=]\s*)(\\?["'])(?!\[redacted\]\4)(?:(?!\4)(?:\\[^\r\n]|[^\\\r\n]))+\4/gi;
const SECRET_UNQUOTED_KV_RE = /((?:\\?["'])?)(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]*(?:api[_-]?key|secret(?:[_-]?(?:access[_-]?)?key)?|private[_-]?key|access[_-]?key|token|password|passwd))\1(\s*[:=]\s*)((?:\\?["'])?)(?!\[redacted\])[^\s'",;)}\]`]{4,}/gi;

function scrubSecrets(raw) {
  let out = String(raw ?? '')
    .replace(PEM_BLOCK_RE, '[redacted]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(AUTH_QUOTED_HEADER_RE, (_, qk, key, sep, qv, scheme) => qk + key + qk + sep + qv + (scheme ? scheme + ' ' : '') + '[redacted]' + qv)
    .replace(AUTH_UNQUOTED_HEADER_RE, (_, qk, key, sep, qo, scheme, qv) => qk + key + qk + sep + qo + (scheme ? scheme + ' ' : '') + qv + '[redacted]' + qv)
    .replace(BEARER_RE, (_, q) => 'Bearer ' + q + '[redacted]' + q)
    .replace(BASIC_RE, (m, q, tok) => (/^[A-Za-z][a-z]+$/.test(tok) ? m : 'Basic ' + q + '[redacted]' + q))
    .replace(SECRET_QUOTED_KV_RE, (_, qk, key, sep, qv) => qk + key + qk + sep + qv + '[redacted]' + qv)
    .replace(SECRET_UNQUOTED_KV_RE, (_, qk, key, sep, qo) => qk + key + qk + sep + qo + '[redacted]');
  for (const r of SECRET_RULES) {
    out = out.replace(r.re, (m) => (r.ok && r.ok(m) ? m : '[redacted]'));
  }
  return out;
}

function scrubContextValue(val, depth = 0, seen = new WeakSet(), secret = false) {
  if (val == null) return val;
  if (secret && typeof val !== 'object') return '[redacted]';
  if (typeof val === 'string') return scrubSecrets(val);
  if (typeof val !== 'object') return val;
  if (depth > 8) return '[truncated]';
  if (seen.has(val)) return '[circular]';
  seen.add(val);
  if (Array.isArray(val)) return val.map((item) => scrubContextValue(item, depth + 1, seen, secret));
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    const cleanKey = scrubSecrets(k);
    out[cleanKey] = scrubContextValue(v, depth + 1, seen, secret || SECRET_KEY_RE.test(k));
  }
  return out;
}

function causeText(cause) {
  if (!cause) return undefined;
  const s = scrubSecrets((cause.message ?? String(cause)).trim());
  return s.length > 600 ? s.slice(0, 600) + '...' : s;
}

function scrubTraceLines(raw) {
  return scrubSecrets(raw)
    .split(/\r?\n/)
    .slice(0, 6)
    .join(' | ');
}

// Prints the error on stderr and returns the process exit code.
export function reportError(err, { json = false, traceDir, context = {}, unexpected = null } = {}) {
  let e = err;
  let trace;
  let compactTrace;
  const rawErr = !(e instanceof GskillsError) ? err : (e.cause ?? e);
  if (!(e instanceof GskillsError)) {
    if (unexpected?.code && CODES[unexpected.code]) {
      e = new GskillsError(unexpected.code, unexpected.message || 'The command hit an unexpected error.', {
        cause: err,
        fix: unexpected.fix,
      });
    } else {
      e = new GskillsError('GSKILLS_UNEXPECTED', 'The installer hit an error it does not know how to name.', { cause: err, fix: 'Read the trace file, then run "install.mjs --rollback" or "install.mjs --resume".' });
    }
  }
  const needsTrace = !(err instanceof GskillsError) || e.code.endsWith('_UNEXPECTED');
  if (needsTrace) {
    if (traceDir) {
      try {
        fs.mkdirSync(traceDir, { recursive: true, mode: 0o700 });
        const prefix = e.code === 'GSKILLS_UNEXPECTED' ? '' : e.code.toLowerCase() + '-';
        trace = path.join(traceDir, prefix + new Date().toISOString().replace(/[:.]/g, '-') + '.txt');
        const safeTraceCtx = scrubContextValue({ ...context, ...e.context });
        const traceBody = scrubSecrets([e.code, String(rawErr?.stack ?? rawErr), '', 'context: ' + JSON.stringify(safeTraceCtx, null, 2)].join('\n'));
        fs.writeFileSync(trace, traceBody, { mode: 0o600 });
      } catch {
        trace = undefined;
        compactTrace = scrubTraceLines(rawErr?.stack ?? rawErr);
      }
    } else {
      compactTrace = scrubTraceLines(rawErr?.stack ?? rawErr);
    }
  }
  const ctx = scrubContextValue({ ...context, ...e.context });
  const cause = causeText(e.cause);
  if (cause) ctx.cause = cause;
  if (compactTrace && !trace) ctx.trace_summary = compactTrace;
  const out = {
    code: e.code,
    message: scrubSecrets(e.message),
    fix: e.fix ? scrubSecrets(e.fix) : e.fix,
    recovery: scrubSecrets(e.recovery ?? CODES[e.code]?.recovery ?? RECOVERY[e.side]),
    ...(e.outcome ? { outcome: e.outcome } : {}),
    side_effects: e.side,
    retries_safe: e.retries,
    context: ctx,
    ...(trace ? { trace } : {}),
    docs: DOCS + '#' + e.code.toLowerCase(),
  };
  if (json) {
    process.stderr.write(JSON.stringify({ error: out }) + '\n');
  } else {
    const lines = ['gskills: error ' + out.code, '  What failed:   ' + out.message];
    if (out.fix) lines.push('  Fix:           ' + out.fix);
    lines.push('  Recovery:      ' + out.recovery);
    lines.push('  Changes made:  ' + out.side_effects + '. Safe to retry unchanged: ' + (out.retries_safe ? 'up to ' + out.retries_safe + ' time' + (out.retries_safe > 1 ? 's' : '') : 'no, change something first') + '.');
    const c = Object.entries(ctx).filter(([, v]) => v !== undefined && v !== '');
    if (c.length) lines.push('  Context:       ' + c.map(([k, v]) => k + '=' + (typeof v === 'string' ? v : JSON.stringify(v))).join('\n                 '));
    if (trace) lines.push('  Trace:         ' + trace);
    lines.push('  Docs:          ' + out.docs);
    process.stderr.write(lines.join('\n') + '\n');
  }
  return e.exit;
}
