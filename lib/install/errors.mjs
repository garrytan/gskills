import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RULES as PRIVACY_RULES } from '../privacy-check.mjs';
import { assertNoSymlinkSegments } from './util.mjs';

const SECRET_RULES = PRIVACY_RULES.filter((r) => r.kind === 'secret');
const SECRET_KEY_CORE = String.raw`(?:[A-Za-z0-9_-]+[_-])?(?:api[_-]?key|apikey|access[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|token|secret|password|passwd|(?:proxy-)?authorization|(?:set-)?cookie)`;
const PREFIXED_SECRET_KEY_CORE = String.raw`(?:[A-Za-z0-9_-]+[_-](?:api[_-]?key|apikey|access[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|token|secret|password|passwd)|api[_-]?key|apikey|access[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key)`;
const AUTH_SCHEME_OPT = String.raw`(?:(?:bearer|basic|token)\s+)?`;
const JSON_ESCAPED_INNER = String.raw`(?:\\\\\\\\|\\\\\\"|\\\\|\\[^"\r\n]|[^"\\\r\n])*`;
const UNQUOTED_SECRET_VAL = String.raw`(?:\[REDACTED\]|[^\s'",;)\]}&\r\n])+`;
const SECRET_VAL_RE = AUTH_SCHEME_OPT + String.raw`(?:\\"` + JSON_ESCAPED_INNER + String.raw`(?:\\")?|"(?:\\.|[^"\\\r\n])*"?|'(?:[^'\r\n]|'\\'')*'?|` + UNQUOTED_SECRET_VAL + String.raw`)`;
const COLON_VAL_RE = AUTH_SCHEME_OPT + String.raw`(?:(\\")` + JSON_ESCAPED_INNER + String.raw`(?:\\")?|(")(?:\\.|[^"\\\r\n])*"?|(')(?:[^'\r\n]|'\\'')*'?|` + UNQUOTED_SECRET_VAL + String.raw`)`;
const QUERY_SECRET_RE = /([?&](?:api[_-]?key|apikey|access[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|auth|key|secret|password|passwd|sig|signature|client_secret)=)(?:\[REDACTED\]|[^&\s'"#<>]+)/gi;
const HEADER_SECRET_RE = /\b((?:authorization|proxy-authorization)\s*:\s*(?:bearer|basic|token)\s+|(?:x-api-key|x-auth-token|api-key)\s*:\s*(?:(?:bearer|basic|token)\s+)?)(?:\[REDACTED\](?=[\s'",;\r\n]|$)|"(?:\\.|[^"\\\r\n])*"?|'(?:[^'\r\n]|'\\'')*'?|[^\s'",;\r\n]+)/gi;
const COOKIE_HEADER_RE = /\b((?:set-)?cookie\s*:\s*)(?:"(?:\\.|[^"\\\r\n])*"?|'(?:[^'\r\n]|'\\'')*'?|[^\r\n"'])+/gi;
const ENV_SECRET_RE = new RegExp(String.raw`\b(` + SECRET_KEY_CORE + String.raw`\s*=\s*)` + SECRET_VAL_RE, 'gi');
const QUOTED_COLON_SECRET_RE = new RegExp(String.raw`((?:\\?"|')` + SECRET_KEY_CORE + String.raw`(?:\\?"|')\s*:\s*)` + COLON_VAL_RE, 'gi');
const PREFIXED_COLON_SECRET_RE = new RegExp(String.raw`\b(` + PREFIXED_SECRET_KEY_CORE + String.raw`\s*:\s*)` + COLON_VAL_RE, 'gi');
const SENSITIVE_KEY_RE = /authorization|cookie|api[-_]?key|token|secret|pass(?:word|wd)|credential|private[-_]?key/i;
const ROLLBACK_ADVICE_RE = /--rollback\b|--resume\b|\bgskills\s+rollback\b/i;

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
  GSKILLS_ROLLBACK_BUSY: { side: 'none', retries: 3, exit: 1 },
  GSKILLS_SETTINGS_COPY_FAILED: { side: 'none', retries: 3, exit: 1 },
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
  GSKILLS_METADATA_UNREADABLE: { side: 'none', retries: 0, exit: 1, recovery: 'Nothing was changed; this command only reads.' },
  GSKILLS_RESOLVER_INSPECT_FAILED: { side: 'none', retries: 1, exit: 1, recovery: 'Nothing was changed; this command only reads.' },
  GSKILLS_INDEX_INCOMPATIBLE: { side: 'none', retries: 0, exit: 1, recovery: 'Nothing was changed; this command only reads.' },
  GSKILLS_INDEX_CORRUPT: { side: 'none', retries: 0, exit: 1, recovery: 'Nothing was changed; this command only reads.' },
  GSKILLS_RESOLVER_CONFIG_INVALID: { side: 'none', retries: 0, exit: 2, recovery: 'Nothing was changed; this command only reads.' },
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
  GSKILLS_RECONCILE_STALE: { side: 'none', retries: 1, exit: 7, outcome: 'stale', recovery: 'Nothing was changed; this command only reads. Re-run reconcile status once the concurrent install or update finishes.' },
  GSKILLS_RECONCILE_UNEXPECTED: { side: 'none', retries: 0, exit: 1, recovery: 'Nothing was changed; this command only reads.' },
  GSKILLS_PROPOSE_BASE_UNVERIFIED: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was written or staged. Repair the install coherence or release verification issue named above, then retry.' },
  GSKILLS_PROPOSE_KEPT_LOCAL: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was written or staged; this skill remains local-only as configured.' },
  GSKILLS_PROPOSE_LOCKED_UPSTREAM: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was written or staged. Report improvements to the upstream repository named above instead.' },
  GSKILLS_PROPOSE_NOT_UPSTREAM: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was written or staged; this skill is not in the installed gskills catalog.' },
  GSKILLS_PROPOSE_NO_CHANGES: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was written or staged because there are no proposable text changes against verified upstream.' },
  GSKILLS_PROPOSE_DIVERGED: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was written or staged. Inspect the diff against upstream first, or re-run with --allow-diverged to proceed with a warning banner.' },
  GSKILLS_PROPOSE_INVALID_COPY: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was written or staged. Fix the skill folder issue named above, then retry.' },
  GSKILLS_PROPOSE_TOO_LARGE: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was written or staged. Keep each changed text file <= 48 KiB, the diff <= 52,000 chars, and the rendered proposal <= 60,000 chars.' },
  GSKILLS_PROPOSE_PRIVACY_BLOCKED: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was written or staged. Remove or redact the flagged items and retry.' },
  GSKILLS_PROPOSE_SAFETY_BLOCKED: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was written or staged. Review the flagged safety-diff rules, remove unintended changes, or re-run with --ack-safety-review if intentional.' },
  GSKILLS_PROPOSE_SECURITY_REDIRECT: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was written or staged. Report security vulnerabilities privately via GitHub Security Advisories.' },
  GSKILLS_PROPOSE_SECURITY_CONFIRM: { side: 'none', retries: 0, exit: 6, outcome: 'waiting', recovery: 'Nothing was written or staged. Re-run with --security for the private advisory link, or --not-a-security-report if this is not a security report.' },
  GSKILLS_PROPOSE_AMBIGUOUS_COPY: { side: 'none', retries: 0, exit: 2, outcome: 'refused', recovery: 'Nothing was written or staged. Re-run with --from <skill-dir> naming the copy you want to propose.' },
  GSKILLS_PROPOSE_BUNDLE_WRITE_FAILED: { side: 'none', retries: 0, exit: 1, recovery: 'Check permissions and symlinks on ~/.gskills/proposals, then retry.' },
  GSKILLS_PROPOSE_UNEXPECTED: { side: 'unknown', retries: 0, exit: 1, recovery: 'Inspect the scrubbed trace file or error detail, check ~/.gskills/proposals for temporary files, then retry.' },
  GSKILLS_LESSON_PRIVACY_BLOCKED: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was written or staged. Remove or replace the flagged source-repo symbols or sensitive material and retry.' },
  GSKILLS_LESSON_DENYLIST_MISSING: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was written or staged. Pass --repo <project-root> pointing at a readable non-symlink source repository and ensure any explicit --denylist is a regular 0600 file.' },
  GSKILLS_LESSON_SCHEMA_INVALID: { side: 'none', retries: 0, exit: 2, outcome: 'refused', recovery: 'Nothing was written or staged. Fix the lesson frontmatter, boundary lint, or provenance metadata errors above and retry.' },
  GSKILLS_LESSON_SAFETY_BLOCKED: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was written or staged. Review and remove the flagged Layer-1 safety findings, then retry.' },
  GSKILLS_LESSON_BUNDLE_WRITE_FAILED: { side: 'none', retries: 0, exit: 1, recovery: 'Check permissions and symlinks on ~/.gskills/lessons/staged, then retry.' },
  GSKILLS_LESSON_AMBIGUOUS_REV: { side: 'none', retries: 0, exit: 2, outcome: 'refused', recovery: 'Nothing was changed. Specify the full 64-character content_sha256 or a longer unique prefix and retry.' },
  GSKILLS_REVOCATION_STORE_INVALID: { side: 'none', retries: 0, exit: 7, outcome: 'stale', recovery: 'Scoped lessons stay blocked while public catalog skills remain available. Repair or refresh ~/.gskills/lessons/revocations.json and retry.' },
  GSKILLS_SCOPE_BINDINGS_INVALID: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Scoped lessons stay blocked while public catalog skills remain available. Repair permissions (0600) or JSON in ~/.gskills/private/scope-bindings.json and retry.' },
  GSKILLS_LESSON_SCOPE_UNBOUND: { side: 'none', retries: 0, exit: 5, outcome: 'refused', recovery: 'Nothing was changed. Bind this repository workspace to an authorized tenant before requesting scoped lessons.' },
  GSKILLS_LESSON_UNAVAILABLE: { side: 'none', retries: 0, exit: 7, outcome: 'stale', recovery: 'Nothing was changed. Re-admit or re-index the lesson, or refresh revocations with "gskills lesson refresh-revocations".' },
  GSKILLS_LESSON_UNEXPECTED: { side: 'unknown', retries: 0, exit: 1, recovery: 'Inspect the scrubbed trace file or error detail, check ~/.gskills/lessons/staged for temporary files, then retry.' },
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

const READ_ONLY_UNEXPECTED_RECOVERY = 'Nothing was changed; this command only reads.';

export function scrubErrorText(text) {
  let s = String(text ?? '');
  if (!s) return s;
  s = s.replace(/(Unexpected (?:token '[\s\S]'|token[^,\n]*|end of JSON input[^,\n]*)),\s*(?:\.\.\.)?"[\s\S]*?"(?:\.\.\.)?\s+is not valid JSON/gi, '$1 (input snippet redacted) is not valid JSON');
  s = s.replace(/(JSON Parse error:[^\n"]*?)"[\s\S]*?"/gi, '$1(input snippet redacted)');
  s = s.replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, '[REDACTED]');
  const replaceColonSecret = (_m, prefix, escQ, dblQ, sglQ) => {
    const q = escQ || dblQ || sglQ || '';
    return q ? prefix + q + '[REDACTED]' + q : prefix + '[REDACTED]';
  };
  s = s.replace(QUERY_SECRET_RE, '$1[REDACTED]');
  s = s.replace(HEADER_SECRET_RE, '$1[REDACTED]');
  s = s.replace(QUOTED_COLON_SECRET_RE, replaceColonSecret);
  s = s.replace(PREFIXED_COLON_SECRET_RE, replaceColonSecret);
  s = s.replace(COOKIE_HEADER_RE, '$1[REDACTED]');
  s = s.replace(ENV_SECRET_RE, '$1[REDACTED]');
  for (const rule of SECRET_RULES) {
    const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : rule.re.flags + 'g');
    s = s.replace(re, (match, ...args) => {
      const offset = args[args.length - 2];
      const whole = args[args.length - 1];
      const g1 = args.length > 2 ? args[0] : undefined;
      if (rule.ok(match, whole, offset, g1)) return match;
      return '[REDACTED]';
    });
  }
  s = s.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/?#\s]+@)/gi, '$1[REDACTED]@');
  s = s.replace(/\b(Bearer\s+)(?:\[REDACTED\]|[^\s"';,)\]}]+)/gi, '$1[REDACTED]');
  s = s.replace(/\b(Basic\s+)(\[REDACTED\]|[A-Za-z0-9+/_-]{8,}={0,2})(?=$|[\s"';,)\]}:.!?])/g, (m, prefix, tok) => {
    if (tok === '[REDACTED]') return prefix + '[REDACTED]';
    const std = tok.replace(/-/g, '+').replace(/_/g, '/');
    const padded = std.length % 4 === 0 ? std : std + '='.repeat(4 - (std.length % 4));
    try {
      const buf = Buffer.from(padded, 'base64');
      if (buf.length >= 3 && buf.toString('base64').replace(/=+$/, '') === std.replace(/=+$/, '')) {
        const decoded = buf.toString('utf8');
        if (/^[\x20-\x7e]+:[\x20-\x7e]*$/.test(decoded)) return prefix + '[REDACTED]';
      }
    } catch {}
    if (tok.length >= 16 && /[0-9+/=]/.test(tok)) return prefix + '[REDACTED]';
    return m;
  });
  return s;
}

function scrubErrorObject(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubErrorText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth > 8) return '[TRUNCATED]';
  if (value instanceof Error) return scrubErrorText(value.message || String(value));
  if (typeof value !== 'object') return scrubErrorText(String(value));
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => scrubErrorObject(item, seen, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : scrubErrorObject(v, seen, depth + 1);
  }
  return out;
}

function causeText(cause, { scrub = false } = {}) {
  if (!cause) return undefined;
  const raw = (cause.message ?? String(cause)).trim();
  const s = scrub ? scrubErrorText(raw) : raw;
  return s.length > 600 ? s.slice(0, 600) + '...' : s;
}

function scrubbedStackDetail(err) {
  const raw = String(err?.stack ?? err?.message ?? err ?? '').trim();
  if (!raw) return undefined;
  const cleaned = scrubErrorText(raw)
    .split(/\r?\n/)
    .slice(0, 10)
    .join('\n');
  return cleaned.length > 1200 ? cleaned.slice(0, 1197) + '...' : cleaned;
}

function openSafeTraceDir(traceDir) {
  const absDir = path.resolve(traceDir);
  const parent = path.dirname(absDir);
  const st = fs.lstatSync(absDir, { throwIfNoEntry: false });
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  assertNoSymlinkSegments(parent, absDir);
  if (!st) fs.mkdirSync(absDir, { recursive: true, mode: 0o700 });
  const after = fs.lstatSync(absDir, { throwIfNoEntry: false });
  if (!after || after.isSymbolicLink() || !after.isDirectory()) return false;
  try { fs.chmodSync(absDir, 0o700); } catch {}
  return true;
}

// Prints the error on stderr and returns the process exit code.
export function reportError(err, { json = false, traceDir, readOnly = false, context = {} } = {}) {
  let e = err;
  let trace;
  let unexpected = false;
  if (!(e instanceof GskillsError)) {
    unexpected = true;
    const isReadOnly = Boolean(readOnly);
    if (!isReadOnly && traceDir) {
      try {
        if (openSafeTraceDir(traceDir)) {
          trace = path.join(traceDir, new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(4).toString('hex') + '.txt');
          const safeStack = scrubErrorText(String(err?.stack ?? err));
          const safeCtx = scrubErrorObject(context);
          fs.writeFileSync(trace, [safeStack, '', 'context: ' + JSON.stringify(safeCtx, null, 2)].join('\n'), { flag: 'wx', mode: 0o600 });
          try { fs.chmodSync(trace, 0o600); } catch {}
        }
      } catch { trace = undefined; }
    }
    if (isReadOnly) {
      const detail = scrubbedStackDetail(err);
      e = new GskillsError('GSKILLS_UNEXPECTED', 'The read-only command hit an unexpected error.', {
        cause: err,
        side: 'none',
        retries: 0,
        fix: 'Inspect the error detail and your local config or metadata files, then retry the command.',
        recovery: READ_ONLY_UNEXPECTED_RECOVERY,
        context: detail ? { detail } : {},
      });
    } else if (trace) {
      e = new GskillsError('GSKILLS_UNEXPECTED', 'The installer hit an error it does not know how to name.', {
        cause: err,
        fix: 'Read the trace file, then run "install.mjs --rollback" or "install.mjs --resume".',
      });
    } else {
      const detail = scrubbedStackDetail(err);
      e = new GskillsError('GSKILLS_UNEXPECTED', 'The installer hit an error it does not know how to name.', {
        cause: err,
        fix: 'Inspect the error detail above, then run "install.mjs --rollback" or "install.mjs --resume".',
        context: detail ? { detail } : {},
      });
    }
  }
  const isReadOnly = Boolean(readOnly);
  const isUnexpectedCode = e.code === 'GSKILLS_UNEXPECTED' || e.code.endsWith('_UNEXPECTED');
  const forceReadOnlySafe = isReadOnly && (isUnexpectedCode || e.side === 'unknown');
  const shouldScrub = unexpected || isUnexpectedCode || forceReadOnlySafe || e.code.startsWith('GSKILLS_PROPOSE_') || e.code.startsWith('GSKILLS_LESSON_') || e.code === 'GSKILLS_REVOCATION_STORE_INVALID' || e.code === 'GSKILLS_SCOPE_BINDINGS_INVALID';
  if (!trace && (e.code === 'GSKILLS_PROPOSE_UNEXPECTED' || e.code === 'GSKILLS_LESSON_UNEXPECTED') && !isReadOnly && traceDir) {
    try {
      if (openSafeTraceDir(traceDir)) {
        trace = path.join(traceDir, new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(4).toString('hex') + '.txt');
        const safeStack = scrubErrorText(String(e.cause?.stack ?? e.stack ?? e.message ?? e));
        const safeCtx = scrubErrorObject({ ...context, ...e.context });
        fs.writeFileSync(trace, [safeStack, '', 'context: ' + JSON.stringify(safeCtx, null, 2)].join('\n'), { flag: 'wx', mode: 0o600 });
        try { fs.chmodSync(trace, 0o600); } catch {}
      }
    } catch { trace = undefined; }
  }
  const merged = { ...context, ...e.context };
  const ctx = shouldScrub ? scrubErrorObject(merged) : merged;
  const cause = causeText(e.cause, { scrub: shouldScrub });
  const message = shouldScrub ? scrubErrorText(e.message) : e.message;
  let fix = shouldScrub && e.fix ? scrubErrorText(e.fix) : e.fix;
  if (forceReadOnlySafe && (!fix || ROLLBACK_ADVICE_RE.test(fix))) {
    fix = 'Inspect the error detail and your local config or metadata files, then retry the command.';
  }
  const sideEffects = forceReadOnlySafe ? 'none' : e.side;
  const rawRecovery = e.recovery ?? CODES[e.code]?.recovery ?? RECOVERY[sideEffects];
  const recovery = forceReadOnlySafe && (!e.recovery || ROLLBACK_ADVICE_RE.test(rawRecovery))
    ? READ_ONLY_UNEXPECTED_RECOVERY
    : rawRecovery;
  if (cause) ctx.cause = cause;
  const out = {
    code: e.code,
    message,
    fix,
    recovery,
    ...(e.outcome ? { outcome: e.outcome } : {}),
    side_effects: sideEffects,
    retries_safe: forceReadOnlySafe ? 0 : e.retries,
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
    if (c.length) {
      lines.push('  Context:       ' + c.map(([k, v]) => {
        const formatted = typeof v === 'string' ? v.replace(/\n/g, '\n                 ') : JSON.stringify(v);
        return k + '=' + formatted;
      }).join('\n                 '));
    }
    if (trace) lines.push('  Trace:         ' + trace);
    lines.push('  Docs:          ' + out.docs);
    process.stderr.write(lines.join('\n') + '\n');
  }
  return e.exit;
}
