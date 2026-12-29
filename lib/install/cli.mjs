import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as claude from './claude.mjs';
import * as codex from './codex.mjs';
import * as gemini from './gemini.mjs';
import * as grokBot from './grok-bot.mjs';
import * as hermes from './hermes.mjs';
import * as pi from './pi.mjs';
import { catalogFor, configPathFor, getHarness, harnessLabel, hooksWiredFor, resolverSourceFor } from './harnesses.mjs';
import { claimNewSlot, FOLDER_HOST_DIGEST_V2, folderInventoryDigest, inspectFolderInventory, inventoryDigest, inventoryDigestFromFilesMap, isSlotContained, removeManagedSlotIfUnedited } from './folder-host.mjs';
import { digestAt, editNote, keepsChanging, keptEditsFolder, moveFolder, recoverSwaps, swapFolder } from './install-run.mjs';
import { nonFollowingTreeStamp } from './plugin-bundle.mjs';
import { minePluginStamp, PLUGIN_HOST_IDS, refreshPluginHosts, statusPluginHost } from './plugin-host.mjs';
import { GskillsError, reportError } from './errors.mjs';
import { findGbrain, Gbrain, gbrainVersion, resolveBunRuntime } from './gbrain.mjs';
import { hasLocalGbrain, isRemoteProfile, isStandaloneProfile, normalizeInstallProfile, usesLocalResolver } from './profile.mjs';
import { applyLevel, levelNotice, loadLevels, parseLevel, refuseRule, refuseUnverifiedLevel } from './levels.mjs';
import { GO_BACK, homeCommand, install, saveFirst, takeLock } from './main.mjs';
import { applyPins, checkGbrainHome, indexStatus, openclawStateDir, pinAgents, pinLines, realPath, refuseLevelUnpinning, refuseOtherSetup, refusePinLevel } from './openclaw.mjs';
import { uninstall } from './uninstall.mjs';
import { formatPendingRestoreLines, gitWarnings, mineCommand, status as mineStatus, statusLine as mineLine } from './mine.mjs';
import { findSymlinkUnderRoot, safeReadRegularFile } from './mine-lint.mjs';
import { inspectPendingHostRestoreOps } from './mine-host-restore.mjs';
import { grokBotWithBrainFix, isGrokBotOnlyState, loadInstallMetadata } from './availability.mjs';
import { checkInstalledComposeClosure, keptLines, loadSets, selectedSets, setOf } from './sets.mjs';
import { moreCommand } from './more.mjs';
import { mirrorCatalogDirForReadOnly, skillsResolveCommand, skillsTreeCommand } from './compose-cli.mjs';
import { calledLine, renamedSkills, shippedCopy } from './loaded-name.mjs';
import { resolveSkillAlias, sourceSkills } from './skills.mjs';
import { doctor, inspectResolverIndexes, legacyMigrationOffer, pausedUpdates, readResolverLogStats24h } from './receipt.mjs';
import { lessonCommand } from './lesson-vet.mjs';
import { proposeCommand, summarizeStagedProposals } from './propose.mjs';
import { reconcileCommand } from './reconcile-status.mjs';
import { credentialDoctorSummary, credentialStatus, credentialStatusLines } from './credentials.mjs';

import { catalogStatus, resolveSkills } from '../core/resolver.js';
import { indexStandalone, linkedEnvironment, reindexStandaloneCatalogs, resolverRuntime } from './resolver.mjs';
import { followPaths, standaloneDirs } from '../follow/follows.mjs';
import { CODEX_LAUNCH_GAPS, guardError, guardLine, guardOf, guardStatus, LAUNCH_GAPS, loadTable, localAllowLine, newlyLines, reguard, ruleOf, STATE_WORDS, syncGuard, tableNames, validTool, wholeServer } from './guard.mjs';
import { checkUpdates, updateStatus } from './release.mjs';
import { setUpdateMode } from './schedule.mjs';
import { noticeDelivered, saveUpdateCheck, startUpdateCheck, updateChoices, updateNotice } from './update-notice.mjs';
import { effectiveHarnessLoads, originCommand, summarizeSyncStatus, syncCommand } from './sync.mjs';
import { count, installedCommit, installedVersion, startSend, telemetryCommand } from './telemetry.mjs';
import { acquireSyncLock, channelName, readSyncState, UPDATE_MODES, updateMode, updateSyncState } from './sync-state.mjs';
import { checkCommand, followCommand, unfollowCommand } from '../follow/commands.mjs';
import { followHealth } from '../follow/apply.mjs';
import { readModel } from './guard-codex.mjs';
import { ask, BUN_SAFE_FLAGS, checkoutInstallCommand, gskillsPaths, hashTree, ignoreClosedPipe, isTTY, readJson, sha256, shellQuote, treeDigest, writeFileAtomic, writeJson } from './util.mjs';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const HELP = 'Usage: gskills <command>\n\n' +
  '  gskills level            show the initiative level\n' +
  '  gskills level <0-3>      set it: rewrites the pinned skills and the session-start list\n' +
  '                           (on OpenClaw, above 0: --rule host lets the host\'s send policy\n' +
  '                           stand in for the ask-first line; --rule default takes that back)\n' +
  '  gskills status [--json]  what is installed, for which harness, and whether the hooks are wired\n' +
  '  gskills doctor [--json]  check every installed skill against the install receipt and its release\n' +
  '  gskills reconcile status [<skill>] [--diff] [--from <skill-dir>] [--root <dir>] [--json]\n' +
  '                           read-only drift scan across installed and harness skill copies\n' +
  '  gskills propose <slug> [--from <skill-dir>] --summary "<why>" [--repro "<example>"] [--dry-run] [--allow-diverged] [--ack-safety-review] [--security | --not-a-security-report] [--json]\n' +
  '                           zero-network, privacy-firewalled upstream skill proposal drafter\n' +
  '                           (Your configured AI provider may process private skill content to draft this proposal. Nothing is published until you approve the exact text.)\n' +
  '  gskills propose --list [--json]  list staged local skill proposals under ~/.gskills/proposals/\n' +
  '  gskills sync [subcmd]    update gskills (Stage 1 + --context, schedule, discover, adopt-discovered, status, config, apply, submit, --verify, ack-shadow)\n' +
  '  gskills upgrade          alias for gskills sync\n' +
  '  gskills origin show|set|reset  inspect or change the active sync/update origin\n' +
  '  gskills updates [--origin <url>] [--channel stable|latest] [--json]  check whether an update is available\n' +
  '  gskills updates notify   say once when a new version is out, and install nothing (a new install does this)\n' +
  '  gskills updates auto     install new versions automatically, with a job that looks every 6 hours\n' +
  '  gskills updates off      never look for new versions; gskills sync still updates when you run it\n' +
  '  gskills telemetry show   what gskills counts about its own use, and the exact text it sends\n' +
  '  gskills telemetry anonymous|community|off   send usage counts without any ID, with a random ID, or not at all\n' +
  '  gskills telemetry forget  delete what was sent with a random ID, and turn it off\n' +
  '  gskills link-brain [--dry-run]  use your configured GBrain and unlock brain-backed skills\n' +
  '  gskills migrate codex [--preview|--dry-run | --apply --confirm <token>] [--select safe|identical|<skills>] [--baseline <file>] [--standalone] [--yes] [--json]\n' +
  '                           preview or explicitly adopt Codex-only skill symlinks into gskills management\n' +
  '  gskills skills index build --catalog <name>  refresh an installed standalone catalog\n' +
  '  gskills skills resolve <slug | --text "<q>" | --stdin> [--json]  inspect a skill\'s composed dependency DAG or offline prompt match\n' +
  '  gskills skills tree [slug] [--json]  show the composed dependency tree for one skill or all composable skills\n' +
  '  gskills skills off <name> [--json]  disable an installed skill (honored by install/upgrade/indexing)\n' +
  '  gskills skills on <name> [--json]   re-enable a disabled skill\n' +
  '  gskills sets [--skills] [--json]  every set of skills, what it is for, and whether it is installed\n' +
  '  gskills more [--told <skill>]  the skills you could add, one line each; --told stops offering one\n' +
  '  gskills add <set>...     install optional sets or single skills (--keep-mine, --take-upstream, --yes, --dry-run)\n' +
  '  gskills remove <set>...  remove installed optional sets (the same options)\n' +
  '  gskills uninstall [--harness <list>] [--dry-run] [--yes]  remove gskills (or one harness); keeps GBrain, your brain and the skills you edited\n' +
  '  gskills guard [--json]   which tools you made ask first, per harness (none unless you lock some)\n' +
  '  gskills guard on|off|auto   make every send, spend, delete and publish tool gskills knows ask\n' +
  '                           first, or none, or only the ones you locked (the default)\n' +
  '  gskills guard allow <tool>  stop one tool asking first, on every server and harness (lock <tool>\n' +
  '                           makes one ask, reset <tool> takes your choice back); each takes\n' +
  '                           --dry-run. codex:<server>/<tool> in place of <tool> changes one Codex server\n' +
  '  gskills guard sync [--check]  write your locks again and take out any gskills no longer needs, or with --check show it\n' +
  '  gskills mine status [--json]  your own and edited skills, and whether each is saved\n' +
  '  gskills mine lint [<skill | folder>] [--json]  read-only lint for your own and edited skills\n' +
  '  gskills mine save [<skill>...]  save them as dated versions in ~/.gskills/mine (made on first use)\n' +
  '  gskills mine log [--source host] [<skill | host/<label>/<path>>]  every saved version, newest first\n' +
  '  gskills mine diff <skill | host/<label>/<path>> [<version>]  what changed since the last save, or since a version\n' +
  '  gskills mine off|on            on OpenClaw, stop or resume every automatic save before any scan\n' +
  '  gskills mine host <cmd>        OpenClaw host controls: on, off, preview, refresh, skip, unskip, roots, recover, schedule\n' +
  '  gskills mine autosave on|off   whether gskills saves them on its own, before installs and upgrades\n' +
  '  gskills mine merge [<skill>... | --all]  merge an update from gskills that waits into your\n' +
  '                           edited skill after the safety-diff check (with no skill: list them);\n' +
  '                           --decline keeps yours, --apply <folder> uses a folder merged by hand,\n' +
  '                           --allow-safety-change overrides a safety block, --safety-audit-model\n' +
  '                           <provider/model> opts into a cross-family LLM diff audit\n' +
  '  gskills mine undo <skill>      put back the version before the newest one, as a new version\n' +
  '  gskills mine restore <skill | source-id | host/<label>/<path>> <version> [--write-back]\n' +
  '                           put back a saved version (checked put-back script for OpenClaw host skills)\n' +
  '  gskills mine drop <skill> [--yes]  go back to gskills\' own copy; restore brings yours back\n' +
  '  gskills mine add <folder | source-id> [--as <name>] [--local-only]  copy or promote a skill folder in as your own\n' +
  '  gskills mine link [<folder> [--load]]  record a skill repository you keep (read-only; --load wires it, materializing copies for Claude Code)\n' +
  '  gskills mine refresh [--force] [<source-id | folder>]  re-materialize loaded linked skills into Claude Code and clean up removed skills\n' +
  '  gskills mine unlink <source-id | folder>  unlink a linked skill repository and remove its materialized copies and links\n' +
  '  gskills mine untrack <source-id | skill | folder>  stop tracking a harness or linked folder\n' +
  '  gskills mine sync include <source-id> --dry-run | --confirm <review-id> | --cancel <review-id>\n' +
  '                           review and opt a tracked or linked source into future sync\n' +
  '  gskills mine sync exclude <source-id | skill>  keep a source or skill local-only for good\n' +
  '  gskills mine keep-local <skill | host/<label>/<path>>  keep a held-back skill in your history, never pushed\n' +
  '  gskills mine unkeep <host/<label>/<path> | skill>  stop keeping an OpenClaw host skill local-only\n' +
  '  gskills mine forget <skill> --dry-run | --confirm <digest> | --cancel <review id>\n' +
  '                           delete a skill\'s versions that were never pushed, for good;\n' +
  '                           a person confirms in a terminal\n' +
  '  gskills follow <source> --dry-run [--ref <ref>] [--path <folder>] [--auth gh] [--json]\n' +
  '                           fetch someone else\'s skills and show which would load; installs nothing\n' +
  '  gskills follow <source> [--only <skill>] [--skip <skill>] [--replace <skill>] [--as <name>]\n' +
  '                           [--harness claude-code,codex]  load them after your yes in a terminal;\n' +
  '                           --confirm <digest> applies a dry run you read, from what it fetched\n' +
  '  gskills follow list      every followed source and its skills\n' +
  '  gskills follow status <review id>   which steps of a follow finished; changes nothing\n' +
  '  gskills follow --resume <review id> | --undo <review id>   finish or undo a follow that stopped\n' +
  '  gskills follow fetch [<source>] [--deepen]   look for new versions now (a session start does\n' +
  '                           this once a day); --deepen fetches more history when the result is unknown\n' +
  '  gskills follow review [<source>]   show a new version, run the safety-diff check, and load it\n' +
  '                           after your yes in a terminal (--allow-safety-change overrides a block,\n' +
  '                           --safety-audit-model <provider/model> opts into a cross-family LLM audit)\n' +
  '  gskills follow --pin <source> | --unpin <source>   keep a source on the version you approved\n' +
  '  gskills follow auto off|on   stop or resume the daily look at session start\n' +
  '  gskills follow <new source> --replace-source <followed source>   move to another source in one step\n' +
  '  gskills follow report-refusal <source> [<skill>]   draft a report of a refusal for its author\n' +
  '  gskills unfollow <source>  stop loading a followed source (gskills follow --undo brings it back)\n' +
  '  gskills check <folder> [--json]  check the skills in a folder the same way\n' +
  '  gskills check --installed [--json]  check every skill your harnesses load on this machine\n' +
  '  gskills lesson <vet|admit|bind|revoke|unrevoke|refresh-revocations|status|read> [...]\n' +
  '                           offline clean-room lesson vetting, isolated vault admission, workspace scope binding, and revocation\n\n' +
  'Install or upgrade by running install.mjs from a gskills checkout.\n\n' +
  'Exit codes of follow, unfollow, check, reconcile status, propose and lesson vet: 0 everything done, 2 usage, 4 partial\n' +
  '(some skills refused or scan incomplete), 5 refused, 6 needs a person, 7 stale review or scan,\n' +
  '8 offline or unknown.\n';

// Followed sources are listed apart from gskills' own skills.
const followedLines = (f) => (f ? ['followed: ' + f.sources + ' source' + (f.sources === 1 ? '' : 's') + ', ' + f.skills + ' skill' + (f.skills === 1 ? '' : 's') + ' gskills checked and did not write (gskills follow list)', ...f.problems.map((p) => 'followed: ' + p)] : []);

function loadState(paths) {
  try { return readJson(paths.state); } catch (e) {
    if (e.code === 'ENOENT') throw new GskillsError('GSKILLS_NOT_INSTALLED', 'gskills is not installed for this user (' + paths.state + ' is missing).', { fix: 'Run install.mjs from a gskills checkout.' });
    throw e;
  }
}

// The harness versions a guard sync records: asked again where it can be, else
// the version the install recorded.
function harnessVersions(st, env) {
  const out = Object.fromEntries(Object.entries(st.harnesses ?? {}).map(([h, r]) => [h, r?.version ?? null]));
  if ('claude-code' in out) out['claude-code'] = claude.claudeVersion(env) ?? out['claude-code'];
  if ('codex' in out) out.codex = codex.codexVersion(env) ?? out.codex;
  if ('hermes' in out) out.hermes = hermes.hermesVersion(env) ?? out.hermes;
  return out;
}

const GUARD_USAGE = 'gskills guard [on|off|auto | allow <target> | lock <target> | reset <target> | sync [--check]] [--dry-run] [--json], where <target> is a tool name (every harness and server) or codex:<server>/<tool> (one Codex server)';

// The Codex server and tool a codex:<server>/<tool> target names. The server
// must be one config.toml defines.
function codexTarget(sub, target, g, table, { state, paths, usage }) {
  const m = /^codex:([^/]+)\/(.+)$/.exec(target);
  if (!m) throw usage('"' + target + '" is not a Codex target.', 'gskills guard ' + sub + ' codex:<server>/<tool>   (a server defined in ' + paths.codexConfig + ' and one of its tools)');
  if (!state.harnesses?.codex) throw usage('gskills is not installed for Codex in this home, so it has no Codex server to change.', 'gskills guard ' + sub + ' <tool>');
  const [, server, tool] = m;
  if (!validTool(tool)) throw usage('"' + tool + '" is not an MCP tool name (letters, digits, _, -, . and spaces).', 'gskills guard   (lists the guarded tools)');
  let model = null;
  try { model = readModel(fs.readFileSync(paths.codexConfig, 'utf8')); } catch {}
  if (!model || model.error || !model.defined(server)) throw usage(paths.codexConfig + ' defines no MCP server named ' + JSON.stringify(server) + '.', 'gskills guard   (lists the Codex servers and their guarded tools)');
  const same = (x) => x.server === server && x.tool === tool;
  const known = tableNames(table).includes(tool) || g.lock.includes(tool) || g.codex.lock.some(same) || g.codex.allow.some(same) || g.removed_unconfirmed.some((r) => r.harness === 'codex' && same(r)) || (g.entries.codex?.keys ?? []).some(same);
  if (sub !== 'lock' && !known) throw usage(target + ' is not a tool gskills guards on that server.', 'gskills guard   (lists them; gskills guard lock ' + shellQuote(target) + ' adds one)');
  return { server, tool };
}

// The tool a guard target names, or a usage refusal before anything is written.
function guardTarget(sub, target, g, table, ctx) {
  const usage = (message, fix) => new GskillsError('GSKILLS_USAGE', message + ' Nothing was changed.', { fix, context: { target } });
  if (target.startsWith('codex:')) return codexTarget(sub, target, g, table, { ...ctx, usage });
  if (target.startsWith('mcp__') || target.includes('/')) throw usage('On Claude Code one ask rule covers a tool name on every server, so gskills guard takes a tool name, or codex:<server>/<tool> for one Codex server, not a server\'s tool (' + target + ').', 'gskills guard ' + sub + ' ' + (target.split(/__|\//).filter(Boolean).pop() ?? '<tool>') + '   (on every server)');
  if (!validTool(target)) throw usage('"' + target + '" is not an MCP tool name (letters, digits, _, -, . and spaces).', 'gskills guard   (lists the guarded tools)');
  const names = table.table ? tableNames(table) : [];
  const proxy = (table.table?.proxies ?? []).some((p) => p.tool === target);
  const known = [...names, ...g.lock, ...Object.keys(g.allow), ...g.removed_unconfirmed.map((r) => r.tool)].find((t) => ruleOf(t) === ruleOf(target));
  if (sub !== 'lock' && !known) throw usage(proxy ? target + ' is not guarded: it sends or notifies only for some arguments, and a rule cannot lock a tool by its arguments.' : target + ' is not a tool gskills guards.', 'gskills guard   (lists them; gskills guard lock ' + target + ' adds one)');
  return known ?? target;
}

function guardCommand(argv, { paths, env, json, log, state }) {
  const flags = argv.filter((a) => a.startsWith('--'));
  const words = argv.filter((a) => !a.startsWith('--'));
  const sub = words[0] ?? 'status';
  const bad = flags.filter((f) => !['--dry-run', '--check'].includes(f) || (f === '--check' && sub !== 'sync'));
  const arity = { status: 1, on: 1, off: 1, auto: 1, sync: 1, allow: 2, lock: 2, reset: 2 }[sub];
  if (!arity || bad.length || words.length > arity || (arity === 2 && words.length < 2)) throw new GskillsError('GSKILLS_USAGE', 'gskills guard does not take ' + (argv.join(' ') || 'that') + '.', { fix: GUARD_USAGE });
  const table = loadTable(APP);
  if (sub === 'status') return showGuard(paths, state, { json, log });
  const dryRun = flags.includes('--dry-run') || flags.includes('--check');
  const target = arity === 2 ? guardTarget(sub, words[1], guardOf(state), table, { state, paths }) : null;
  const cx = target && typeof target === 'object' ? target : null;
  const named = cx ? 'codex:' + cx.server + '/' + cx.tool : target;
  const notes = [];
  const change = (g) => {
    if (['on', 'off', 'auto'].includes(sub)) g.mode = sub;
    if (cx) {
      const at = (x) => x.server === cx.server && x.tool === cx.tool;
      const drop = () => { g.codex.allow = g.codex.allow.filter((x) => !at(x)); g.codex.lock = g.codex.lock.filter((x) => !at(x)); g.removed_unconfirmed = g.removed_unconfirmed.filter((r) => !(r.harness === 'codex' && at(r))); };
      if (sub === 'allow') { if (g.codex.lock.some(at)) notes.push('This replaces gskills guard lock ' + named + ': the later choice wins.'); drop(); g.codex.allow.push(cx); }
      if (sub === 'lock') { if (g.codex.allow.some(at)) notes.push('This replaces gskills guard allow ' + named + ': the later choice wins.'); drop(); g.codex.lock.push(cx); }
      if (sub === 'reset') drop();
      return g;
    }
    if (target) {
      const onCodex = (x) => x.tool === target;
      if (sub !== 'lock') g.codex.lock = g.codex.lock.filter((x) => !onCodex(x));
      if (sub !== 'allow') g.codex.allow = g.codex.allow.filter((x) => !onCodex(x));
    }
    const same = (t) => ruleOf(t) === ruleOf(target);
    const dropRemoved = () => { g.removed_unconfirmed = g.removed_unconfirmed.filter((r) => !same(r.tool)); };
    const dropAllow = () => { for (const t of Object.keys(g.allow)) if (same(t)) delete g.allow[t]; };
    if (sub === 'allow') { if (g.lock.some(same)) notes.push('This replaces gskills guard lock ' + target + ': the later choice wins.'); dropAllow(); g.allow[target] = { by: 'command' }; g.lock = g.lock.filter((t) => !same(t)); dropRemoved(); }
    if (sub === 'lock') { if (Object.keys(g.allow).some(same)) notes.push('This replaces your allow for ' + target + ': the later choice wins.'); dropAllow(); g.lock = g.lock.filter((t) => !same(t) || t === target); if (!g.lock.includes(target)) g.lock.push(target); dropRemoved(); }
    if (sub === 'reset') { dropAllow(); g.lock = g.lock.filter((t) => !same(t)); dropRemoved(); }
    return g;
  };
  const versions = harnessVersions(state, env);
  let g = guardOf(state);
  let out;
  const settled = target ? [named] : [];
  if (dryRun) out = syncGuard(paths, { tableDir: APP, versions, check: true, guard: change(g), settled, env });
  else {
    const unlock = takeLock(paths);
    try {
      const st = readJson(paths.state);
      g = change(guardOf(st));
      writeJson(paths.state, { ...st, guard: { ...(st.guard ?? {}), mode: g.mode, allow: g.allow, lock: g.lock, codex: g.codex, removed_unconfirmed: g.removed_unconfirmed } }, 0o600);
      out = syncGuard(paths, { tableDir: APP, versions, settled, env });
    } finally { unlock(); }
  }
  const result = Object.fromEntries(Object.entries(out.harnesses).map(([h, r]) => [h, { state: r.state, result: r.result, reason: r.reason ?? null, add: r.add ?? [], remove: r.remove ?? [], honoured: r.honoured ?? [], overrides: r.blanket ?? [], vanished: r.vanished ?? [], ...(h === 'codex' ? { code: r.code ?? null, gaps: r.gaps ?? [], refused_servers: r.refused_servers ?? [] } : {}) }]));
  if (json) log(JSON.stringify({ guard: { command: sub, target: named, dry_run: dryRun, mode: g.mode, table: out.table, harnesses: result } }));
  else {
    const verb = { committed: 'written', pending: dryRun ? 'would change' : 'pending', unchanged: 'unchanged', busy: 'not written (busy)', refused: 'not written' };
    const where = Object.keys(state.harnesses ?? {}).filter((h) => getHarness(h)?.guard).map(harnessLabel).join(' and ') || harnessLabel('claude-code');
    const shown = shellQuote(named ?? '');
    if (cx && sub === 'allow') log(shown + ' no longer asks first in Codex, on that server only (allowed by you); its other servers' + (state.harnesses?.['claude-code'] ? ' and Claude Code' : '') + ' still ask. gskills guard reset ' + shown + ' undoes this.');
    if (cx && sub === 'lock') log(shown + ' asks first in Codex, on that server. gskills guard reset ' + shown + ' undoes this.');
    if (!cx && target && sub === 'allow') log(target + ' no longer asks first, on every server in ' + where + ' (allowed by you). gskills guard reset ' + target + ' undoes this.');
    if (!cx && target && sub === 'lock') log(target + ' asks first on every server in ' + where + '. gskills guard reset ' + target + ' undoes this.');
    if (target && sub === 'reset') log('Your own choice for ' + shown + ' is taken back.');
    if (['on', 'off', 'auto'].includes(sub)) log('Guard ' + sub + (sub === 'auto' ? ': only the tools you lock with gskills guard lock ask first' : sub === 'on' ? ': every tool gskills guard lists asks first at every level above 0; in a run nobody watches, those calls are refused' : ': no tool asks first; the rules gskills wrote are taken out') + '.');
    for (const n of notes) log(n);
    for (const [h, r] of Object.entries(out.harnesses)) {
      const changes = [...(r.add ?? []).map((x) => '+' + x), ...(r.remove ?? []).map((x) => '-' + x)];
      log('  ' + h + ': ' + (verb[r.result] ?? r.result) + (changes.length ? ' (' + changes.join(', ') + ')' : '') + (r.active ? '' : ', ' + STATE_WORDS[r.state] + (r.reason ? ': ' + r.reason : '')));
      if (r.blanket?.length && (dryRun || !out.newly?.[h]?.added?.length)) log('    asks even though your allow rules cover it: ' + r.blanket.join(', ') + '; gskills guard allow <tool> stops one asking');
    }
    if (!dryRun) for (const line of newlyLines(out)) log(line);
    if (dryRun) log('Dry run: nothing was changed.');
  }
  if (out.failed.length && !dryRun) throw guardError(out);
  return 0;
}

function showGuard(paths, state, { json, log }) {
  const s = guardStatus(paths, state, { tableDir: APP });
  const table = loadTable(APP);
  if (json) { log(JSON.stringify({ guard: { ...s, level: state.level ?? 0, launch_gaps: LAUNCH_GAPS, codex_launch_gaps: CODEX_LAUNCH_GAPS } })); return 0; }
  log('gskills guard: mode ' + s.mode + ', level ' + (state.level ?? 0) + (s.mode === 'on' ? ', action table ' + (s.table_version ? 'version ' + s.table_version + ' (' + s.table_refreshed + ')' : 'missing') : '') + '.');
  for (const [h, x] of Object.entries(s.harnesses)) {
    log('  ' + h + ': ' + guardLine(h, { ...x, gaps: [] }).replace(/^guard /, ''));
    if (h === 'codex' && (x.state === 'asks_first' || x.state === 'partly')) {
      log('    asks first, in ' + paths.codexConfig + ': ' + (x.configured.join(', ') || 'nothing yet'));
      for (const o of x.overrides) log('    asks even though you approved every tool of ' + o);
      for (const gap of x.gaps) log('    ' + (gap.tool ? gap.tool + ': ' : '') + gap.reason);
      if (x.version_note) log('    ' + x.version_note);
      continue;
    }
    if (h !== 'claude-code' || !(x.state === 'asks_first' || x.state === 'partly')) continue;
    const names = x.configured.map((r) => r.replace(/^mcp__\*__/, ''));
    log('    asks first, on any server: ' + names.join(', '));
    for (const a of x.allowed) log('    ' + (a.by === 'settings' ? 'left alone, because you allowed it yourself (' + a.rules.join(', ') + '), which covers it on every server: ' + a.tool + '; gskills guard lock ' + a.tool + ' guards it' : 'allowed by you: ' + a.tool + '; gskills guard reset ' + a.tool + ' guards it again'));
    for (const t of x.removed_unconfirmed) log('    removed, not confirmed: ' + t + ' (its ask rule is gone from ' + paths.claudeSettings + '); gskills guard allow ' + t + ' confirms, ' + reguard(t, guardOf(state), table) + ' guards it again');
    for (const gap of x.gaps.filter((y) => y.reason.startsWith('not written'))) log('    ' + gap.tool + ': ' + gap.reason);
    const servers = x.overrides.filter(wholeServer);
    const wildcards = x.overrides.filter((r) => !wholeServer(r));
    if (servers.length) log('    asks even though you allowed every tool of a server: ' + servers.join(', '));
    if (wildcards.length) log('    asks even though your wildcard allow covers it: ' + wildcards.join(', '));
    if (x.proxies?.length) log('    can\'t lock by argument (not guarded): ' + x.proxies.join(', '));
    for (const a of x.local_allows) log('    ' + localAllowLine(a));
    if (x.version_note) log('    ' + x.version_note);
  }
  const asks = (h) => ['asks_first', 'partly'].includes(s.harnesses[h]?.state);
  if (asks('claude-code')) {
    log('Where Claude Code skips the question, which no settings file shows:');
    for (const l of LAUNCH_GAPS) log('  - ' + l);
    log('An ask rule wins over --allowedTools and --settings, so a guarded tool has no per-run escape on Claude Code. To stop one tool asking: gskills guard allow <tool>.');
  }
  if (asks('codex')) {
    log('Where Codex skips the question, which no config file shows:');
    for (const l of CODEX_LAUNCH_GAPS) log('  - ' + l);
    log('To stop one Codex tool asking on one server: gskills guard allow codex:<server>/<tool>; on every server and harness: gskills guard allow <tool>.');
  }
  if (s.mode === 'on' && !table.table) log('This gskills has no action table, so every harness has the reminder only.');
  return 0;
}

function isReadOnlyCliCommand(args) {
  const cmd = args[0];
  if (!cmd || cmd === 'help' || args.includes('--help') || args.includes('-h')) return true;
  if (cmd === 'telemetry') return !args[1] || args[1] === 'show';
  if (cmd === 'updates') return !UPDATE_MODES.includes(args[1]);
  if (['doctor', 'status', 'sets', 'check', 'reconcile', 'version', '--version', '-v'].includes(cmd)) return true;
  if (cmd === 'more') return !args.includes('--told');
  if (cmd === 'propose') return args.includes('--list') || args.includes('--dry-run') || args[1] === 'help';
  if (cmd === 'lesson') return !args[1] || args[1] === 'help' || args.includes('--dry-run');
  if (cmd === 'level' && args.slice(1).filter((a) => !a.startsWith('-')).length === 0) return true;
  if (cmd === 'guard') {
    const words = args.slice(1).filter((a) => !a.startsWith('-'));
    const sub = words[0] ?? 'status';
    return sub === 'status' || args.includes('--dry-run') || (sub === 'sync' && args.includes('--check'));
  }
  if (cmd === 'mine') {
    const sub = args[1];
    if (!sub || ['lint', 'status', 'log', 'diff', 'help'].includes(sub)) return true;
    if (sub === 'autosave' && args.slice(2).filter((a) => !a.startsWith('-')).length === 0) return true;
    if (sub === 'link' && !args.includes('--load') && args.slice(2).filter((a) => !a.startsWith('-')).length === 0) return true;
    if (sub === 'host' && [undefined, 'help', 'roots', 'preview', 'recover', 'schedule'].includes(args[2])) return true;
    return false;
  }
  if (cmd === 'follow') {
    const sub = args[1];
    return !sub || ['list', 'status', 'help'].includes(sub);
  }
  if (cmd === 'skills') return args[1] === 'resolve' || args[1] === 'tree';
  if (cmd === 'origin') return !args[1] || args[1] === 'show';
  if (cmd === 'sync' || cmd === 'upgrade') {
    const schedMutating = new Set(['install', 'on', 'remove', 'off', 'run']);
    const backendIdx = args.lastIndexOf('--backend');
    const schedPrint = backendIdx >= 0 && args[backendIdx + 1] === 'print';
    const schedSub = args[2] && !args[2].startsWith('-') ? args[2] : null;
    return args[1] === 'help'
      || args[1] === 'status'
      || args[1] === 'discover'
      || (args[1] === 'config' && args.length === 2)
      || args.includes('--check')
      || args.includes('--dry-run')
      || args.includes('--context')
      || (args[1] === 'schedule' && (schedPrint || !schedSub || !schedMutating.has(schedSub)));
  }
  if (['link-brain', 'add', 'remove', 'uninstall'].includes(cmd)) return args.includes('--dry-run');
  if (cmd === 'migrate') return !args.includes('--apply') && !args.includes('--confirm') && !args.includes('--migrate-confirm');
  return false;
}

// gskills updates off|notify|auto
function updatesModeCommand(mode, { paths, env, json, log }) {
  const state = fs.existsSync(paths.state) ? readJson(paths.state) : null;
  if (!state) throw new GskillsError('GSKILLS_NOT_INSTALLED', 'gskills is not installed for this user (' + paths.state + ' is missing).', { fix: 'Run install.mjs from a gskills checkout.' });
  const lock = acquireSyncLock(paths, env, { mode: 'updates', homeCmd: (sub) => homeCommand(paths, env, sub) });
  try {
    const res = setUpdateMode(paths, env, mode, { harnesses: Object.keys(state.harnesses ?? {}) });
    const now = updateMode(paths, env);
    const manual = mode === 'auto' && res.degraded ? homeCommand(paths, env, 'sync schedule --backend print') : null;
    if (json) { log(JSON.stringify({ updates_mode: { schema_version: 1, mode: now.mode, chosen: mode, switches: now.switches, job: mode === 'auto' ? res.backend : null, reason: res.reason ?? null, command: manual } })); return 0; }
    log(updateChoices(paths, env, now));
    if (now.mode !== mode) log('  Your choice, ' + mode + ', is saved and starts when you run: unset ' + now.switches.join(' '));
    if (manual) log('  This machine has no scheduler gskills can use (' + res.reason + '), so until you add a job it tells you about new versions instead. To add one: ' + manual);
    else if (mode === 'auto') log('  A job looks every ' + (res.schedule?.interval_hours ?? 6) + ' hours (' + res.backend + ') and installs a version once it has been out for ' + readSyncState(paths, env).config.soak_hours + ' hours.');
    return 0;
  } finally {
    lock.release();
  }
}

// Commands a person runs and reads. The others print for a program, or are
// about updates already.
const NOTICE_COMMANDS = new Set(['status', 'doctor', 'level', 'guard', 'sets', 'add', 'remove', 'skills', 'mine', 'link-brain']);

function sayUpdateNotice(args) {
  const [cmd, sub] = args;
  if (!NOTICE_COMMANDS.has(cmd) || (cmd === 'skills' && ['resolve', 'tree', 'index'].includes(sub)) || (cmd === 'mine' && ['save', 'lint'].includes(sub))) return;
  if (args.some((a) => ['--json', '--quiet', '-q', '--dry-run', '--help', '-h'].includes(a))) return;
  try {
    const env = linkedEnvironment(process.env, false);
    const paths = gskillsPaths(env);
    if (!fs.existsSync(paths.state)) return;
    const notice = updateNotice(paths, env);
    if (notice) {
      process.stderr.write('\n' + notice.text + '\n');
      noticeDelivered(paths, notice);
    }
    startUpdateCheck(paths, env);
  } catch {}
}

// Counts an update that changed the installed commit, or one that failed.
async function countedSync(args, { paths, env }, run) {
  const looks = isReadOnlyCliCommand(args) || (args[1] && !args[1].startsWith('-') && args[1] !== 'run-scheduled');
  const from = installedVersion(paths);
  const commit = installedCommit(paths);
  const note = (failed) => {
    const moved = commit && installedCommit(paths) !== commit;
    if (moved || (failed && !looks)) count(paths, env, { event: 'update', ok: !failed, from, to: moved ? installedVersion(paths) : null });
  };
  let exit;
  try { exit = await run(); } catch (e) {
    note(!['GSKILLS_USAGE', 'GSKILLS_SYNC_LOCK_BUSY', 'GSKILLS_NOT_INSTALLED'].includes(e?.code));
    throw e;
  }
  note(exit === 1);
  return exit;
}

export async function cli(argv, { env = process.env, log = (s) => process.stdout.write(s + '\n') } = {}) {
  const json = argv.includes('--json');
  const args = argv.filter((a) => a !== '--json');
  let paths = gskillsPaths(env);
  try {
    if (!(args[0] === 'mine' && args[1] === 'lint')) {
      env = linkedEnvironment(env, args[0] === 'link-brain');
      paths = gskillsPaths(env);
    }
    const [cmd, arg] = args;
    if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { log(HELP); return 0; }
    if (cmd === 'follow') return await followCommand(args.slice(1), { env, json, log, terminal: { isTTY: isTTY(), ask } });
    if (cmd === 'unfollow') return await unfollowCommand(args.slice(1), { env, json, log });
    if (cmd === 'check') return await checkCommand(args.slice(1), { env, json, log });
    if (cmd === 'origin') return originCommand(args.slice(1), { paths, env, json, log });
    if (cmd === 'telemetry') return await telemetryCommand(args.slice(1), { paths, env, json, log });
    const own = path.join(paths.app, 'lib', 'install', 'cli.mjs');
    if (realPath(paths.app) !== realPath(APP) && fs.existsSync(own) && !env.GSKILLS_HANDED_OFF) {
      const r = spawnSync(process.execPath, [...(process.versions.bun ? BUN_SAFE_FLAGS : []), own, ...argv], { env: { ...env, GSKILLS_HANDED_OFF: '1' }, stdio: 'inherit' });
      if (r.error) throw new GskillsError('GSKILLS_USAGE', 'This gskills command belongs to another home, and the copy of gskills in ' + paths.gskills + ' did not start (' + r.error.message + '). Nothing was changed.', { fix: 'GSKILLS_HOME=' + shellQuote(paths.gskills) + ' install.mjs   (from a gskills checkout, to repair that home), then run the command again' });
      if (r.status === null) throw new GskillsError('GSKILLS_USAGE', 'This gskills command belongs to another home, and the copy of gskills in ' + paths.gskills + ' was stopped by ' + r.signal + ' part way, so it may have changed that home.', { side: 'unknown', fix: homeCommand(paths, env, 'status') + '   (to see what it left), then run the same command again' });
      return r.status;
    }
    if (env.GSKILLS_HANDED_OFF) {
      env = { ...env };
      delete env.GSKILLS_HANDED_OFF;
      delete process.env.GSKILLS_HANDED_OFF;
    }
    // Decision 2L: if an operator-run host put-back script stopped hard, surface
    // the read-only recovery inspection on the next gskills command.
    if (!json && !['status', 'doctor', 'mine', 'origin', 'reconcile', 'propose', 'lesson', 'sync', 'upgrade', 'help', '--help', '-h', 'version', '--version', '-v'].includes(cmd)) {
      const pendingOps = inspectPendingHostRestoreOps(paths, { includePaths: false, env });
      if (pendingOps.length) {
        for (const l of formatPendingRestoreLines(pendingOps, { indent: '' })) process.stderr.write(l + '\n');
      }
    }
    if (cmd === 'reconcile') {
      return reconcileCommand(args.slice(1), { paths, env, json, log });
    }
    if (cmd === 'propose') {
      return await proposeCommand(args.slice(1), { paths, env, json, log, terminal: { isTTY: isTTY(), ask } });
    }
    if (cmd === 'lesson') {
      return await lessonCommand(args.slice(1), { paths, env, json, log });
    }
    const levels = loadLevels(APP);
    if (cmd === 'sync' || cmd === 'upgrade') {
      const syncExit = await countedSync(args, { paths, env }, () => syncCommand(args.slice(1), { paths, appDir: APP, env, json, log }));
      const isMainSyncHuman = !json && (!args[1] || args[1].startsWith('-')) && !args.includes('--help') && !args.includes('-h') && !args.includes('--context') && !args.includes('--quiet') && !args.includes('--scheduled');
      if (syncExit === 0 && isMainSyncHuman) {
        const stagedProposals = summarizeStagedProposals(paths, env);
        if (stagedProposals.line) log(stagedProposals.line);
      }
      return syncExit;
    }
    if (cmd === 'skills' && args[1] === 'resolve') {
      return await skillsResolveCommand(args.slice(2), { paths, appDir: APP, env, json, log });
    }
    if (cmd === 'skills' && args[1] === 'tree') {
      return await skillsTreeCommand(args.slice(2), { paths, appDir: APP, env, json, log });
    }
    const EXIT_WARNINGS = 3;
    const normalizePluginRefresh = (pluginRes) => Object.entries(pluginRes ?? {}).map(([h, r]) => ({
      harness: h,
      catalog: null,
      kind: 'plugin-host',
      ok: r?.status === 'refreshed' || r?.status === 'unchanged' || r?.status === 'skipped',
      status: r?.status ?? 'stale',
      ...(r?.code ? { code: r.code } : {}),
      ...(r?.error ? { error: r.error } : {}),
      ...(r?.status === 'stale' ? { fix: 'Run install.mjs or gskills doctor to refresh ' + h + '.' } : {}),
    }));

    if (cmd === 'skills' && args[1] === 'index' && args[2] === 'build') {
      if (args.includes('--help') || args.includes('-h')) {
        log('Usage: gskills skills index build --catalog <name> [--json]');
        return 0;
      }
      const rest = args.slice(3);
      let reqCatalog = null;
      const reqDirs = [];
      let reqClaudePlugins = null;
      let reqHarness = null;
      for (let i = 0; i < rest.length; i++) {
        const flag = rest[i];
        const val = rest[i + 1];
        if (flag === '--catalog') {
          if (reqCatalog !== null || !val || val.startsWith('-')) {
            throw new GskillsError('GSKILLS_USAGE', 'gskills skills index build takes one --catalog <name>.', { fix: homeCommand(paths, env, 'skills index build --catalog <name>') });
          }
          reqCatalog = val;
          i++;
        } else if (flag === '--dir') {
          if (!val || val.startsWith('-')) {
            throw new GskillsError('GSKILLS_USAGE', 'Missing value for --dir.', { fix: homeCommand(paths, env, 'skills index build --catalog <name>') });
          }
          reqDirs.push(val);
          i++;
        } else if (flag === '--claude-plugins') {
          if (reqClaudePlugins !== null || !val || val.startsWith('-')) {
            throw new GskillsError('GSKILLS_USAGE', 'Invalid --claude-plugins option for gskills skills index build.', { fix: homeCommand(paths, env, 'skills index build --catalog <name>') });
          }
          reqClaudePlugins = val;
          i++;
        } else if (flag === '--harness') {
          if (reqHarness !== null || !val || val.startsWith('-')) {
            throw new GskillsError('GSKILLS_USAGE', 'Invalid --harness option for gskills skills index build.', { fix: homeCommand(paths, env, 'skills index build --catalog <name>') });
          }
          reqHarness = val;
          i++;
        } else {
          throw new GskillsError('GSKILLS_USAGE', 'Unknown option "' + flag + '" for gskills skills index build.', { fix: homeCommand(paths, env, 'skills index build --catalog <name>') });
        }
      }
      if (!reqCatalog) {
        throw new GskillsError('GSKILLS_USAGE', 'gskills skills index build requires --catalog <name>.', { fix: homeCommand(paths, env, 'skills index build --catalog <name>') });
      }
      const unlock = takeLock(paths);
      try {
        const st = loadState(paths);
        const isLocalHarnessRec = (h, rec) => Boolean(
          (h === 'hermes' && rec?.gbrain_coexistence === 'gbrain-fallback') ||
          h === 'gemini' ||
          h === 'pi' ||
          rec?.resolver_only,
        );
        const validCatalogs = [...new Set(
          Object.keys(st.harnesses ?? {})
            .filter((h) => st.harnesses?.[h]?.status !== 'failed')
            .map((h) => {
              const rec = st.harnesses?.[h];
              const cat = rec?.catalog ?? catalogFor(h, st);
              return cat && (isLocalHarnessRec(h, rec) || usesLocalResolver(st)) ? cat : null;
            })
            .filter(Boolean),
        )].sort();
        const harness = reqCatalog && !reqCatalog.startsWith('-')
          ? Object.keys(st.harnesses ?? {}).find((h) => st.harnesses?.[h]?.status !== 'failed' && (st.harnesses[h]?.catalog ?? catalogFor(h, st)) === reqCatalog)
          : null;
        const hRec = harness ? st.harnesses?.[harness] : null;
        const isLocalHarness = harness ? isLocalHarnessRec(harness, hRec) : false;
        if ((!isLocalHarness && !usesLocalResolver(st)) || !harness) {
          const safeCatalogs = validCatalogs.filter((c) => typeof c === 'string' && /^[a-z0-9][a-z0-9._-]*$/i.test(c) && !c.includes('..'));
          const msg = safeCatalogs.length
            ? 'Catalog "' + (reqCatalog ?? '') + '" is not a valid local-resolver catalog for this install. Valid catalogs: ' + safeCatalogs.join(', ') + '.'
            : 'Choose a catalog from this local-resolver install (no local-resolver catalogs are configured).';
          const fix = safeCatalogs.length
            ? homeCommand(paths, env, 'skills index build --catalog ' + shellQuote(safeCatalogs[0])) + (safeCatalogs.length > 1 ? '   (valid catalogs: ' + safeCatalogs.join(', ') + ')' : '')
            : homeCommand(paths, env, 'status --json');
          throw new GskillsError('GSKILLS_USAGE', msg, { fix, context: { catalog: reqCatalog ?? null, valid_catalogs: safeCatalogs } });
        }
        const expectedDirs = standaloneDirs(paths, env, harness);
        const expectedSrc = resolverSourceFor(harness, paths, expectedDirs, st);
        const samePath = (a, b) => {
          const ra = path.resolve(a);
          const rb = path.resolve(b);
          if (ra === rb) return true;
          const la = realPath(ra);
          const lb = realPath(rb);
          return Boolean(la && lb && la === lb);
        };
        const catalogFix = homeCommand(paths, env, 'skills index build --catalog ' + shellQuote(reqCatalog));
        if (reqHarness !== null && reqHarness !== harness) {
          throw new GskillsError('GSKILLS_USAGE', 'Catalog "' + reqCatalog + '" belongs to harness "' + harness + '", not "' + reqHarness + '".', { fix: catalogFix });
        }
        if (reqDirs.length > 0 && reqClaudePlugins !== null) {
          throw new GskillsError('GSKILLS_USAGE', 'Cannot combine --dir and --claude-plugins for gskills skills index build.', { fix: catalogFix });
        }
        if (reqDirs.length > 0) {
          const exp = Array.isArray(expectedSrc?.dirs) ? expectedSrc.dirs : null;
          const fp = followPaths(env);
          const pluginsRoot = path.resolve(fp.market, 'plugins');
          const pluginsRootReal = realPath(pluginsRoot);
          const isOwnedStandaloneDir = (d) => {
            if (!exp) return false;
            if (exp.some((e) => samePath(d, e))) return true;
            if (samePath(d, paths.skills)) return true;
            if (harness === 'codex' && samePath(d, fp.codexSkills)) return true;
            if (harness === 'hermes' && samePath(d, fp.hermesSkills)) return true;
            if (harness === 'claude-code') {
              for (const [rootBase, target] of [
                [pluginsRoot, path.resolve(d)],
                ...(pluginsRootReal && realPath(path.resolve(d)) ? [[pluginsRootReal, realPath(path.resolve(d))]] : []),
              ]) {
                const rel = path.relative(rootBase, target);
                if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
                  const parts = rel.split(path.sep);
                  if (parts.length === 2 && parts[0] && parts[0] !== '.' && parts[0] !== '..' && parts[1] === 'skills') return true;
                }
              }
            }
            return false;
          };
          if (!exp || !reqDirs.every(isOwnedStandaloneDir)) {
            throw new GskillsError('GSKILLS_USAGE', 'gskills skills index build only rebuilds installed catalog "' + reqCatalog + '" from its configured skill directories.', { fix: catalogFix });
          }
        }
        if (reqClaudePlugins !== null) {
          const expPlugins = typeof expectedSrc?.claudePlugins === 'string' ? expectedSrc.claudePlugins : null;
          if (!expPlugins || !samePath(reqClaudePlugins, expPlugins)) {
            throw new GskillsError('GSKILLS_USAGE', 'gskills skills index build only rebuilds installed catalog "' + reqCatalog + '" from its configured Claude plugins directory.', { fix: catalogFix });
          }
        }
        const idxState = isLocalHarness && !usesLocalResolver(st) ? { ...st, resolver_state_root: paths.gskills } : st;
        const result = await indexStandalone(paths, idxState, harness, expectedDirs, env);
        log(json ? JSON.stringify(result) : 'Indexed ' + result.receipt.skill_count + ' skills for ' + harness + '.');
        return 0;
      } finally { unlock(); }
    }
    if (cmd === 'skills' && (args[1] === 'off' || args[1] === 'on')) {
      const action = args[1];
      const rawName = args[2];
      if (!rawName || args.length !== 3 || !/^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$/.test(rawName)) {
        throw new GskillsError('GSKILLS_USAGE', 'gskills skills ' + action + ' takes one skill name.', { fix: 'gskills skills ' + action + ' <skill-name>' });
      }
      const unlock = takeLock(paths);
      let changed = false;
      let disabledSkills = [];
      let name = rawName;
      const notes = [];
      const note = (line) => { notes.push(line); if (json) process.stderr.write(line + '\n'); else log(line); };
      try {
        recoverSwaps(paths, note);
        const st = loadState(paths);
        const cur = new Set(Array.isArray(st.disabled_skills) ? st.disabled_skills : []);
        const lowerRaw = rawName.toLowerCase();
        const gbState = st.harnesses?.['grok-bot'] ?? null;
        const ocState = st.harnesses?.openclaw ?? null;
        const ocDirectWs = ocState?.standalone_workspace ?? null;
        const directNamesLower = new Set();
        const addDirect = (n) => {
          if (typeof n === 'string' && n) directNamesLower.add(n.toLowerCase());
        };
        for (const n of Object.keys(st.skills ?? {})) addDirect(n);
        for (const n of cur) addDirect(n);
        for (const n of Object.keys(gbState?.installed ?? {})) addDirect(n);
        for (const n of Object.keys(gbState?.skipped ?? {})) addDirect(n);
        for (const n of Array.isArray(ocState?.workspace_skills) ? ocState.workspace_skills : []) addDirect(n);
        for (const n of Array.isArray(ocState?.workspace_disabled_skills) ? ocState.workspace_disabled_skills : []) addDirect(n);
        for (const dir of [
          paths.skills,
          path.join(paths.gskills, 'disabled'),
          paths.app ? path.join(paths.app, 'skills') : null,
          gbState?.workflows_dir ?? null,
          ocDirectWs ? path.join(ocDirectWs, 'skills') : null,
          claude.pluginSkills(paths),
        ]) {
          if (!dir) continue;
          try {
            for (const ent of fs.readdirSync(dir)) addDirect(ent);
          } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
          }
        }
        const lstatPresent = (p) => Boolean(fs.lstatSync(p, { throwIfNoEntry: false }));
        const hasDirectInstalled =
          directNamesLower.has(lowerRaw) ||
          lstatPresent(path.join(paths.skills, rawName)) ||
          lstatPresent(path.join(paths.skills, lowerRaw)) ||
          lstatPresent(path.join(paths.gskills, 'disabled', rawName)) ||
          lstatPresent(path.join(paths.gskills, 'disabled', lowerRaw));
        name = hasDirectInstalled ? rawName : resolveSkillAlias(rawName, directNamesLower);
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
          throw new GskillsError('GSKILLS_USAGE', 'gskills skills ' + action + ' takes one skill name.', { fix: 'gskills skills ' + action + ' <skill-name>' });
        }
        const disabledDir = path.join(paths.gskills, 'disabled', name);
        const activeDir = path.join(paths.skills, name);
        // The person's copy is only ever in one of these two folders, and moves
        // whole. While it moves, the skill counts as off and state.json says that
        // the command hasn't finished, so running off or on again does.
        const stopped = Boolean(st.toggling?.[name]);
        const stateBefore = fs.readFileSync(paths.state, 'utf8');
        const saveState = () => {
          if (cur.size) st.disabled_skills = [...cur].sort();
          else delete st.disabled_skills;
          writeJson(paths.state, st, 0o600);
        };
        const begin = () => { cur.add(name); st.toggling = { ...st.toggling, [name]: action }; saveState(); };
        const pluginOwned = Boolean(st.harnesses?.['claude-code']) && !st.harnesses['claude-code'].resolver_only && !st.skills?.[name]?.left_out?.includes('claude-code');
        const pluginDir = pluginOwned ? path.join(claude.pluginSkills(paths), name) : null;
        const ocWs = usesLocalResolver(st) && !st.harnesses?.openclaw?.resolver_only ? st.harnesses?.openclaw?.standalone_workspace ?? null : null;
        const ocWsOwnedList = Array.isArray(st.harnesses?.openclaw?.workspace_skills) ? st.harnesses.openclaw.workspace_skills : null;
        const ocWsDisabledList = Array.isArray(st.harnesses?.openclaw?.workspace_disabled_skills) ? st.harnesses.openclaw.workspace_disabled_skills : [];
        const ocOwned = Boolean(ocWs) && !st.skills?.[name]?.left_out?.includes('openclaw') && (!ocWsOwnedList || ocWsOwnedList.includes(name) || ocWsDisabledList.includes(name));
        const ocWsDir = ocOwned ? path.join(ocWs, 'skills', name) : null;
        const gbRec = st.harnesses?.['grok-bot'] ?? null;
        const gbRoot = gbRec?.workflows_dir ?? null;
        const gbRootReal = gbRec?.workflows_dir_real ?? (gbRoot ? realPath(gbRoot) : null);
        const gbOwned = Boolean(gbRec?.installed?.[name]);
        const gbDir = gbRoot ? path.join(gbRoot, name) : null;
        const resealGrokBotReceipt = (nextGbRec) => {
          let rec;
          try { rec = readJson(paths.receipt, null); } catch { return; }
          if (!rec || typeof rec !== 'object') return;
          const { receipt_sha256: sealed, ...body } = rec;
          if (sealed !== sha256(JSON.stringify(body))) return;
          const summary = grokBot.buildGrokBotReceiptSummary(nextGbRec);
          const nextBody = { ...body, ...(summary ? { grok_bot: summary } : {}) };
          if (!summary) delete nextBody.grok_bot;
          writeFileAtomic(paths.receipt, JSON.stringify({ ...nextBody, receipt_sha256: sha256(JSON.stringify(nextBody)) }, null, 2) + '\n');
        };
        const ocWsContained = (target) => {
          if (!ocWs || !target) return false;
          const wsRoot = path.resolve(ocWs);
          return isSlotContained(wsRoot, realPath(wsRoot), target);
        };
        const inspectManagedDir = (dir) => {
          let lst;
          try { lst = fs.lstatSync(dir); } catch (err) {
            if (err && err.code === 'ENOENT') return { kind: 'missing', digest: null };
            return { kind: 'unreadable', digest: null };
          }
          if (!lst.isDirectory()) return { kind: 'non_directory', digest: null };
          try {
            return { kind: 'directory', digest: treeDigest(hashTree(dir, { markLinks: true })) };
          } catch {
            return { kind: 'unreadable', digest: null };
          }
        };
        if (action === 'off') {
          if (!cur.has(name) || stopped) {
            const activeInfo = inspectManagedDir(!lstatPresent(activeDir) && lstatPresent(disabledDir) ? disabledDir : activeDir);
            if (activeInfo.kind === 'missing' && !st.skills?.[name] && !gbOwned && !stopped) {
              throw new GskillsError('GSKILLS_USAGE', 'Skill "' + name + '" is not installed.', { fix: 'gskills status --json' });
            }
            if (gbOwned && gbDir) {
              const gbLst = fs.lstatSync(gbDir, { throwIfNoEntry: false });
              if (gbLst && (gbLst.isSymbolicLink() || !isSlotContained(gbRoot, gbRootReal, gbDir))) {
                throw new GskillsError(
                  'GSKILLS_MINE_COPIES_DIFFER',
                  'Cannot disable "' + name + '": Grok Bot workflow path ' + gbDir + ' is a symlink or escapes ' + gbRoot + '. Nothing was changed.',
                  { fix: 'Remove the symlink at ' + gbDir + ' before running gskills skills off ' + name + '.' },
                );
              }
              const gbInv = inspectFolderInventory(gbDir);
              if (gbInv.kind === 'directory') {
                if (gbInv.hasSymlink || gbInv.unreadable) {
                  throw new GskillsError(
                    'GSKILLS_MINE_COPIES_DIFFER',
                    'Cannot disable "' + name + '": Grok Bot workflow ' + gbDir + ' contains a symlink or unreadable file. Nothing was changed.',
                    { fix: 'Inspect ' + gbDir + ' before running gskills skills off ' + name + '.' },
                  );
                }
                const gbLiveDigest = inventoryDigest(gbInv);
                const gbRecDigest = gbRec.installed[name]?.rendered_digest;
                if (gbRecDigest && gbLiveDigest !== gbRecDigest) {
                  throw new GskillsError(
                    'GSKILLS_MINE_COPIES_DIFFER',
                    'Cannot disable "' + name + '": Grok Bot workflow at ' + gbDir + ' has local edits; refusing to delete them. Nothing was changed.',
                    { fix: 'Inspect or back up ' + gbDir + ' (or run install.mjs --take-upstream-skill ' + name + ') before running gskills skills off ' + name + '.' },
                  );
                }
              }
            }
            if (ocWsDir && fs.lstatSync(ocWsDir, { throwIfNoEntry: false }) && !ocWsContained(ocWsDir)) {
              throw new GskillsError('GSKILLS_USAGE', 'Refusing to remove symlinked or escaped OpenClaw workspace skill path: ' + ocWsDir);
            }
            if (activeInfo.kind === 'non_directory' || activeInfo.kind === 'unreadable') {
              throw new GskillsError(
                'GSKILLS_MINE_COPIES_DIFFER',
                'Cannot disable "' + name + '": primary copy ' + activeDir + ' is not a readable skill directory; refusing to delete or overwrite without a verified backup. Nothing was changed.',
                { fix: 'Inspect and reconcile ' + activeDir + ' before running gskills skills off ' + name + '.' },
              );
            }
            const drifted = [];
            const unverifiable = [];
            const survivingCopies = [];
            const copies = [];
            for (const [label, copyDir] of [['Claude Code plugin copy', pluginDir], ['OpenClaw workspace copy', ocWsDir]]) {
              if (!copyDir) continue;
              let now = '';
              try { now = digestAt(copyDir); } catch {} // One that can't be read is reported below.
              const copyInfo = inspectManagedDir(copyDir);
              if (copyInfo.kind === 'missing') continue;
              survivingCopies.push(label + ' (' + copyDir + ')');
              copies.push([copyDir, copyInfo.digest && copyInfo.digest === activeInfo.digest ? now : '']);
              if (stopped) continue;
              if (copyInfo.kind !== 'directory' || !copyInfo.digest) {
                unverifiable.push(label + ' (' + copyDir + ')');
              } else if (activeInfo.kind === 'directory' && activeInfo.digest && copyInfo.digest !== activeInfo.digest) {
                drifted.push(label + ' (' + copyDir + ')');
              }
            }
            if (activeInfo.kind !== 'directory' && survivingCopies.length) {
              throw new GskillsError(
                'GSKILLS_MINE_COPIES_DIFFER',
                'Cannot disable "' + name + '": primary copy ' + activeDir + ' is missing while ' + survivingCopies.join(' and ') + ' still exist(s); refusing to delete without a verified backup. Nothing was changed.',
                { fix: 'Copy or save ' + survivingCopies[0] + ' into ' + activeDir + ' (or run gskills mine save ' + name + ') before running gskills skills off ' + name + '.' },
              );
            }
            if (unverifiable.length) {
              throw new GskillsError(
                'GSKILLS_MINE_COPIES_DIFFER',
                'Cannot disable "' + name + '": ' + unverifiable.join(' and ') + ' is not a readable skill directory; refusing to delete without a verified matching digest. Nothing was changed.',
                { fix: 'Inspect and reconcile ' + unverifiable[0] + ' before running gskills skills off ' + name + '.' },
              );
            }
            if (drifted.length) {
              throw new GskillsError(
                'GSKILLS_MINE_COPIES_DIFFER',
                'Cannot disable "' + name + '": unsaved edits differ from ' + activeDir + ' in ' + drifted.join(' and ') + '. Nothing was changed.',
                { fix: 'Run gskills mine save ' + name + ' (or reconcile those copies) before running gskills skills off ' + name + '.' },
              );
            }
            begin();
            let touched = stopped;
            try {
              if (gbOwned && gbDir && st.harnesses?.['grok-bot']) {
                const gbRm = removeManagedSlotIfUnedited(gbDir, {
                  rootAbs: gbRoot,
                  rootReal: gbRootReal,
                  fallbackStageParent: paths.gskills,
                  log: note,
                  expectedDigest: gbRec.installed[name]?.rendered_digest ?? null,
                  digestVersion: FOLDER_HOST_DIGEST_V2,
                });
                if (gbRm.status !== 'removed' && gbRm.status !== 'already_missing') {
                  throw new GskillsError(
                    'GSKILLS_USAGE',
                    'Could not remove Grok Bot workflow "' + name + '" at ' + gbDir + ' (' + gbRm.status + (gbRm.error ? ': ' + gbRm.error.message : '') + '). Ownership was kept intact.',
                    { fix: 'Inspect ' + gbDir + ' and retry gskills skills off ' + name + '.' },
                  );
                }
                delete st.harnesses['grok-bot'].installed[name];
                st.harnesses['grok-bot'].skipped = { ...(st.harnesses['grok-bot'].skipped ?? {}), [name]: 'disabled' };
                touched = true;
                resealGrokBotReceipt(st.harnesses['grok-bot']);
              }
              if (lstatPresent(activeDir)) {
                // Left by an off that an older gskills didn't finish.
                const left = digestAt(disabledDir);
                if (left && left === digestAt(activeDir)) swapFolder(paths, disabledDir, left, null, { anyway: true, log: note });
                else if (left) {
                  const kept = path.join(keptEditsFolder(paths, name), 'copy');
                  moveFolder(paths, disabledDir, kept, note);
                  note(editNote(disabledDir, kept));
                }
                moveFolder(paths, activeDir, disabledDir, note);
              }
              touched = true;
              for (const [dir, seen] of copies) if (!swapFolder(paths, dir, seen, null, { anyway: true, log: note })) throw keepsChanging(dir);
            } catch (err) {
              if (touched) saveState();
              else writeFileAtomic(paths.state, stateBefore, 0o600);
              throw err;
            }
            changed = true;
            if (ocOwned && st.harnesses?.openclaw) {
              if (Array.isArray(st.harnesses.openclaw.workspace_skills)) {
                st.harnesses.openclaw.workspace_skills = st.harnesses.openclaw.workspace_skills.filter((n) => n !== name).sort();
              }
              if (st.harnesses.openclaw.workspace_skill_digests && typeof st.harnesses.openclaw.workspace_skill_digests === 'object') {
                delete st.harnesses.openclaw.workspace_skill_digests[name];
              }
              const disWs = new Set(Array.isArray(st.harnesses.openclaw.workspace_disabled_skills) ? st.harnesses.openclaw.workspace_disabled_skills : []);
              disWs.add(name);
              st.harnesses.openclaw.workspace_disabled_skills = [...disWs].sort();
            }
          }
        } else {
          if (cur.has(name)) {
            const moved = stopped && lstatPresent(activeDir) && (!lstatPresent(disabledDir) || digestAt(disabledDir) === digestAt(activeDir));
            const restoreSrc = moved
              ? activeDir
              : fs.existsSync(disabledDir)
              ? disabledDir
              : fs.existsSync(path.join(paths.app, 'skills', name))
                ? path.join(paths.app, 'skills', name)
                : null;
            if (restoreSrc) {
              let gbPlan = null;
              if (gbDir && st.harnesses?.['grok-bot'] && fs.existsSync(gbRoot)) {
                const bm = readJson(path.join(paths.app, 'brain-modes.json'), null)?.skills ?? {};
                const entry = bm[name] ?? null;
                const brainMode = entry?.brain_mode ?? 'none';
                const gbAdapter = gbRec.with_brain
                  ? {
                      kind: gbRec.brain_adapter ?? 'none',
                      bin: gbRec.gbrain_bin ?? null,
                      bridge: gbRec.brain_bridge ?? null,
                      scopes: gbRec.brain_scopes ?? [],
                      write_source: 'brain_write_source' in gbRec ? gbRec.brain_write_source : undefined,
                      direct_write_prefixes: gbRec.brain_direct_write_prefixes ?? null,
                      available_operations: gbRec.brain_ops ?? null,
                      capabilities_status: Array.isArray(gbRec.brain_ops) ? 'known' : 'unknown',
                    }
                  : { kind: 'none' };
                const canProject = brainMode !== 'required' || (gbRec.with_brain && grokBot.evaluateRemoteSkillEligibility(name, entry, gbAdapter).ok);
                const reserved = grokBot.effectiveReservedSet(gbRec.extra_reserved ?? []);
                const inSelectedSets = !Array.isArray(gbRec.selected_sets)
                  || gbRec.selected_sets.includes(setOf(loadSets(paths.app, st), name));
                if (canProject && !reserved.has(name) && inSelectedSets) {
                  gbPlan = { brainMode, gbAdapter };
                }
              }
              const otherHarnessesInstalled = Object.keys(st.harnesses ?? {}).some((h) => h !== 'grok-bot');
              const existingTargets = [];
              if (!moved && lstatPresent(activeDir)) existingTargets.push(activeDir);
              if (!stopped && pluginDir && lstatPresent(pluginDir)) existingTargets.push(pluginDir);
              if (!stopped && ocWsDir && lstatPresent(ocWsDir)) existingTargets.push(ocWsDir);
              if (!stopped && gbPlan && !otherHarnessesInstalled && lstatPresent(gbDir)) existingTargets.push(gbDir);
              if (existingTargets.length) {
                throw new GskillsError(
                  'GSKILLS_SKILL_EXISTS',
                  'Cannot re-enable "' + name + '": a file or directory already exists at ' + existingTargets.join(', ') + '. Nothing was changed.',
                  { fix: 'Move or remove the existing copy at ' + existingTargets[0] + ' before running gskills skills on ' + name + '.' },
                );
              }
              if (ocWsDir && fs.existsSync(path.dirname(ocWsDir)) && !ocWsContained(ocWsDir)) {
                throw new GskillsError('GSKILLS_USAGE', 'Refusing to write symlinked or escaped OpenClaw workspace skill path: ' + ocWsDir);
              }
              let gbSymlinkUnsafeSkip = false;
              if (gbPlan) {
                const gbLst = fs.lstatSync(gbDir, { throwIfNoEntry: false });
                if (gbLst && gbLst.isSymbolicLink()) {
                  if (otherHarnessesInstalled) {
                    gbSymlinkUnsafeSkip = true;
                  } else {
                    throw new GskillsError('GSKILLS_GROK_BOT_PATH_UNSAFE', 'Refusing to write symlinked Grok Bot workflow path: ' + gbDir, { fix: 'Remove the symlink at ' + gbDir + ' before running gskills skills on ' + name + '.' });
                  }
                }
              }
              const wsDigest = (dir) => (st.harnesses.openclaw.digest_v === FOLDER_HOST_DIGEST_V2 ? folderInventoryDigest(dir).digest : inspectManagedDir(dir).digest);
              const placed = [];
              let ocDigest = null;
              const restoreActive = moved || fs.existsSync(disabledDir) || Boolean(st.skills?.[name]) || !gbRec;
              begin();
              try {
                if (restoreActive) {
                  // One that a stopped command left, and that isn't the skill as it is now.
                  for (const dir of [pluginDir, ocWsDir]) if (stopped && dir && lstatPresent(dir) && digestAt(dir) !== digestAt(restoreSrc)) {
                    if (!swapFolder(paths, dir, '', null, { anyway: true, log: note })) throw keepsChanging(dir);
                  }
                  const put = (dir, from, onCopy = () => {}) => {
                    let digest;
                    if (swapFolder(paths, dir, null, (to) => { fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true }); digest = digestAt(to); onCopy(to); }, { log: note })) placed.push([dir, digest]);
                  };
                  if (restoreSrc === disabledDir) moveFolder(paths, disabledDir, activeDir, note);
                  else if (!moved) put(activeDir, restoreSrc);
                  else if (lstatPresent(disabledDir)) swapFolder(paths, disabledDir, digestAt(activeDir), null, { anyway: true, log: note });
                  if (pluginDir && fs.existsSync(path.dirname(pluginDir)) && !lstatPresent(pluginDir)) put(pluginDir, activeDir);
                  if (ocWsDir && fs.existsSync(path.dirname(ocWsDir))) {
                    if (!lstatPresent(ocWsDir)) put(ocWsDir, activeDir, (to) => { ocDigest = wsDigest(to); });
                    ocDigest ??= wsDigest(activeDir);
                  }
                }
                if (gbPlan) {
                  if (gbSymlinkUnsafeSkip) {
                    st.harnesses['grok-bot'].skipped = { ...(st.harnesses['grok-bot'].skipped ?? {}), [name]: 'symlink_unsafe' };
                  } else {
                    const { brainMode, gbAdapter } = gbPlan;
                    const gbRendered = grokBot.renderSkillTreeForGrokBot(name, {
                      paths,
                      srcDir: paths.app,
                      dryRun: false,
                      brainMode,
                      adapter: gbAdapter,
                      env,
                    });
                    if (!gbRendered.ok) {
                      throw new GskillsError('GSKILLS_GROK_BOT_RENDER_FAILED', 'Could not render Grok Bot workflow "' + name + '": ' + gbRendered.detail, { fix: 'Re-run install.mjs --harness grok-bot --yes.' });
                    }
                    const claimed = claimNewSlot(gbDir, gbRendered.files, {
                      rootAbs: gbRoot,
                      rootReal: gbRootReal,
                      fallbackStageParent: paths.gskills,
                      log: note,
                      label: 'Grok Bot workflows',
                      errorCode: 'GSKILLS_GROK_BOT_PATH_UNSAFE',
                    });
                    // A stopped run may have put it there already.
                    if (claimed.status === 'installed' || (stopped && inventoryDigest(inspectFolderInventory(gbDir)) === inventoryDigestFromFilesMap(gbRendered.files))) {
                      st.harnesses['grok-bot'].installed ??= {};
                      st.harnesses['grok-bot'].installed[name] = {
                        rendered_digest: claimed.digest ?? inventoryDigestFromFilesMap(gbRendered.files),
                        scripts_digest: gbRendered.scriptsDigest,
                        brain_mode: brainMode,
                        installed_at: new Date().toISOString(),
                      };
                      if (st.harnesses['grok-bot'].skipped) delete st.harnesses['grok-bot'].skipped[name];
                      resealGrokBotReceipt(st.harnesses['grok-bot']);
                    } else if (claimed.status === 'preexisting_folder') {
                      st.harnesses['grok-bot'].skipped = { ...(st.harnesses['grok-bot'].skipped ?? {}), [name]: 'preexisting_folder' };
                    }
                  }
                }
              } catch (err) {
                try {
                  for (const [dir, digest] of placed) swapFolder(paths, dir, digest, null, { anyway: true, log: note });
                  if (restoreSrc !== path.join(paths.app, 'skills', name) && lstatPresent(activeDir) && !lstatPresent(disabledDir)) moveFolder(paths, activeDir, disabledDir, note);
                  if (!stopped) writeFileAtomic(paths.state, stateBefore, 0o600);
                } catch {}
                throw err;
              }
              if (ocOwned && st.harnesses?.openclaw) {
                const wsSet = new Set(Array.isArray(st.harnesses.openclaw.workspace_skills) ? st.harnesses.openclaw.workspace_skills : []);
                wsSet.add(name);
                st.harnesses.openclaw.workspace_skills = [...wsSet].sort();
                if (ocWsDir) {
                  const useV2 = st.harnesses.openclaw.digest_v === FOLDER_HOST_DIGEST_V2;
                  if (ocDigest) {
                    st.harnesses.openclaw.workspace_skill_digests = {
                      ...(st.harnesses.openclaw.workspace_skill_digests ?? {}),
                      [name]: ocDigest,
                    };
                    if (useV2 && st.harnesses.openclaw.workspace_skill_digest_v1) {
                      delete st.harnesses.openclaw.workspace_skill_digest_v1[name];
                      if (!Object.keys(st.harnesses.openclaw.workspace_skill_digest_v1).length) delete st.harnesses.openclaw.workspace_skill_digest_v1;
                    }
                  }
                }
                if (Array.isArray(st.harnesses.openclaw.workspace_disabled_skills)) {
                  const nextDis = st.harnesses.openclaw.workspace_disabled_skills.filter((n) => n !== name);
                  if (nextDis.length) st.harnesses.openclaw.workspace_disabled_skills = nextDis;
                  else delete st.harnesses.openclaw.workspace_disabled_skills;
                }
              }
              if (!st.skills?.[name] && fs.existsSync(path.join(paths.app, 'skills', name))) {
                const appDir = path.join(paths.app, 'skills', name);
                const appInfo = inspectManagedDir(appDir);
                const restoredInfo = inspectManagedDir(activeDir);
                if (appInfo.kind === 'directory' && restoredInfo.kind === 'directory' && appInfo.digest) {
                  if (appInfo.digest === restoredInfo.digest || shippedCopy(appDir, name, restoredInfo.digest) !== null) {
                    st.skills ??= {};
                    st.skills[name] = { digest: restoredInfo.digest };
                  }
                }
              }
            }
            cur.delete(name);
            changed = true;
          }
        }
        disabledSkills = [...cur].sort();
        if (changed) {
          if (st.toggling) delete st.toggling[name];
          if (!Object.keys(st.toggling ?? {}).length) delete st.toggling;
          saveState();
        }
      } finally {
        unlock();
      }
      const catalogReindex = changed ? await reindexStandaloneCatalogs(paths, env, { whenUnfinished: true }) : [];
      const pluginRes = changed ? refreshPluginHosts(paths, loadState(paths), env, json ? () => {} : log, { whenUnfinished: true }) : {};
      const reindex = [...catalogReindex, ...normalizePluginRefresh(pluginRes)];
      const degraded = reindex.some((r) => !r.ok);
      if (json) {
        log(JSON.stringify({ command: 'skills ' + action, skill: name, disabled: action === 'off', changed, disabled_skills: disabledSkills, reindex, ...(notes.length ? { notes } : {}) }));
      } else {
        log(changed
          ? (action === 'off' ? 'Disabled skill "' + name + '".' : 'Re-enabled skill "' + name + '".')
          : (action === 'off' ? 'Skill "' + name + '" is already disabled.' : 'Skill "' + name + '" is already enabled.'));
        for (const r of reindex.filter((x) => !x.ok)) {
          log('Warning: failed to refresh ' + r.harness + (r.catalog ? ' (' + r.catalog + ')' : '') + ': ' + (r.error || r.status) + (r.fix ? ' Fix: ' + r.fix : ''));
        }
      }
      return degraded ? EXIT_WARNINGS : 0;
    }
    const hooksMissing = (st) => Object.keys(st.harnesses ?? {}).filter((h) => {
      const rec = st.harnesses?.[h];
      const hasHooks = Boolean(getHarness(h)?.hooks) || h === 'gemini' || (h === 'muse' && Boolean(rec?.resolver_only));
      if (!hasHooks) return false;
      if (h === 'hermes') {
        if (rec?.gbrain_coexistence === 'gbrain-split' || rec?.hooks_disabled) return false;
        const hh = hermes.inspectHermesHealth(paths, st, env);
        return !hh.hooks_wired;
      }
      return !hooksWiredFor(h, paths, st, env);
    });
    const hookWarning = (h) => 'Warning: gskills\' hooks are missing for ' + h + ', so the pinned block and the session-start brief do not reach the model there. Run install.mjs again from your gskills checkout to put them back.';
    if (cmd === 'level') {
      if (arg === undefined) {
        const st = loadState(paths);
        const def = levels.levels[String(st.level)];
        log('Level ' + st.level + ' (' + def.name + '): ' + def.summary);
        const harnessIds = Object.keys(st.harnesses ?? {});
        if (harnessIds.some((h) => PLUGIN_HOST_IDS.includes(h))) {
          for (const h of harnessIds) {
            if (PLUGIN_HOST_IDS.includes(h)) {
              const ps = statusPluginHost(h, paths, st.harnesses[h], env);
              log('  ' + h + ': ' + (ps?.claude_hooks_inherited ? 'inherits claude-code hooks (unverified)' : h === 'grok' ? '0 (no native hooks)' : '0'));
            } else {
              log('  ' + h + ': ' + st.level);
            }
          }
        }
        if (st.harnesses?.openclaw) for (const line of pinLines(st, levels.rule)) log(line);
        for (const line of levelNotice(levels, st.level, harnessIds)) log(line);
        if (st.level > 0) for (const h of hooksMissing(st)) log(hookWarning(h));
        return 0;
      }
      const n = parseLevel(arg, levels);
      const extra = args.slice(2);
      if (extra.length && (extra.length !== 2 || extra[0] !== '--rule')) throw new GskillsError('GSKILLS_USAGE', 'gskills level does not take ' + extra.join(' ') + '.', { fix: 'gskills level <0-3> [--rule host|default]' });
      const rule = extra[1] ?? null;
      const unlock = takeLock(paths);
      let st; let plan; let guardOut = null; let levelMineSave = null;
      try {
        st = loadState(paths);
        const hs = Object.keys(st.harnesses ?? {});
        refuseUnverifiedLevel(levels, n, hs);
        refuseRule(levels, rule, hs);
        const localGb = hasLocalGbrain(st);
        const bin = localGb ? findGbrain(paths, env) : null;
        const gb = bin ? new Gbrain(bin, env) : null;
        const onOpenclaw = hs.includes('openclaw');
        let agents = null;
        if (onOpenclaw) {
          const stateDir = openclawStateDir(env);
          refuseOtherSetup(st.harnesses.openclaw, stateDir, env);
          if (rule === 'default') delete st.rule;
          if (n > 0) {
            if (!localGb) {
              refusePinLevel({ n, version: null, agents: { resolver: false }, retry: homeCommand(paths, env, 'level 0') });
            }
            agents = pinAgents(paths, env, stateDir, { rule: rule === 'default' ? null : rule ?? st.rule, ruleText: levels.rule });
            refuseLevelUnpinning(gb, { n, version: bin ? gbrainVersion(bin, env) : null, agents, retry: homeCommand(paths, env, 'level ' + n + (rule ? ' --rule ' + rule : '')), paths, st, save: (s) => writeJson(paths.state, s, 0o600) });
          } else if (localGb && Object.keys(st.openclaw_pins ?? {}).length) checkGbrainHome(paths, stateDir);
          if (rule && rule !== 'default') st.rule = rule;
          saveFirst(paths, env, st, log, { onMineSave: (m) => { levelMineSave = m; } });
        }
        plan = applyLevel(paths, st, levels, n, gb);
        if (onOpenclaw && localGb && (n > 0 || Object.keys(st.openclaw_pins ?? {}).length)) applyPins(gb, { paths, st, n, agents, save: (s) => writeJson(paths.state, s, 0o600), retry: homeCommand(paths, env, 'level ' + n + (st.rule === 'host' ? ' --rule host' : '')) });
        if (!onOpenclaw) guardOut = syncGuard(paths, { tableDir: APP, versions: harnessVersions(st, env), env });
      } finally {
        unlock();
      }
      const def = levels.levels[String(n)];
      log('Level ' + n + ' (' + def.name + '): ' + def.summary);
      for (const [h, pins] of Object.entries(plan.pins)) if (h !== 'openclaw') log('  ' + h + ': ' + pins.length + ' pinned, ' + plan.session_start[h].length + ' at session start');
      if (st.harnesses?.openclaw) for (const line of pinLines(st, levels.rule)) log(line);
      else log('  ' + levels.rule);
      for (const line of levelNotice(levels, n, Object.keys(st.harnesses ?? {}))) log(line);
      if (n > 0) for (const h of hooksMissing(st)) log(hookWarning(h));
      if (guardOut) {
        for (const [h, r] of Object.entries(guardOut.harnesses)) log('  ' + h + ': ' + guardLine(h, { ...r, configured: (r.guarded ?? []).map((t) => t), gaps: [] }));
        for (const line of newlyLines(guardOut)) log(line);
      }
      log('New sessions use it.');
      if (json && levelMineSave) log(JSON.stringify({ mine_save: levelMineSave }));
      if (guardOut?.failed.length) throw guardError(guardOut, { partial: true, applied: 'Level ' + n + ' is set.' });
      return 0;
    }
    if (cmd === 'status') {
      const unknown = args.slice(1).filter((a) => !a.startsWith('-'));
      if (unknown.length) throw new GskillsError('GSKILLS_USAGE', 'gskills status does not take ' + unknown.join(' ') + '.', { fix: 'gskills status [--json]' });
      const st = loadState(paths);
      let stale = [];
      let unchecked = null;
      let clearLevel = st.level;
      if (st.harnesses?.openclaw && Object.keys(st.openclaw_pins ?? {}).length) {
        const held = (id) => Object.entries(st.openclaw_pins).filter(([k]) => k.split('@')[0] === id).flatMap(([, r]) => r.pins.map((x) => x.name));
        const holders = [...new Set(Object.keys(st.openclaw_pins).map((k) => k.split('@')[0]))].filter((id) => held(id).length);
        try {
          if ((st.level ?? 0) > 0) refuseOtherSetup(st.harnesses.openclaw, openclawStateDir(env), env);
          const { resolver, agents, left, keep = [] } = (st.level ?? 0) > 0 ? pinAgents(paths, env, openclawStateDir(env), { rule: st.rule, ruleText: levels.rule }) : { resolver: true, agents: [], left: holders.map((id) => ({ id, why: 'the level is 0, which pins nothing' })) };
          const listed = new Set([...agents, ...left].map((a) => a.id));
          if (!resolver) clearLevel = 0;
          stale = [...left.filter((l) => !keep.includes(l.id)), ...holders.filter((id) => !listed.has(id)).map((id) => ({ id, why: resolver ? 'OpenClaw no longer lists it' : 'GBrain\'s OpenClaw skill resolver is not installed' }))].flatMap((l) => { const pins = held(l.id); return pins.length ? [{ id: l.id, pins, why: l.why }] : []; });
          const waiting = keep.filter((id) => held(id).length);
          if (waiting.length) unchecked = { agents: waiting, why: 'OpenClaw did not answer whether its direct messages share one main session' };
        } catch (e) {
          stale = null;
          unchecked = { agents: [...new Set(Object.keys(st.openclaw_pins).map((k) => k.split('@')[0]))], why: e.message };
        }
      }
      const out = {
        home: paths.gskills,
        install_profile: normalizeInstallProfile(st),
        ...(isRemoteProfile(st) ? {
          remote: {
            transport: st.remote_transport ?? null,
            gbrain_bin: st.gbrain_bin ?? null,
            gbrain_root: st.gbrain_root ?? null,
            connection_id: st.remote_connection_id ?? null,
            probe: st.remote_probe ?? 'unverified',
            capabilities_status: st.remote_capabilities?.capabilities_status ?? null,
            profile: st.remote_capabilities?.profile ?? null,
            surface: st.remote_capabilities?.surface ?? null,
            scopes: st.remote_capabilities?.scopes ?? [],
            write_source: st.remote_capabilities?.write_source ?? null,
            read_sources: st.remote_capabilities?.read_sources ?? [],
            direct_write: st.remote_capabilities?.direct_write ?? null,
            host_only_skipped: (st.remote_skipped ?? []).filter((s) => s.reason === 'host_only').map((s) => s.name),
            grant_skipped: (st.remote_skipped ?? []).filter((s) => s.reason !== 'host_only'),
            include_host_only: Boolean(st.include_host_only),
          },
        } : {}),
        version: (() => { try { const src = readJson(paths.receipt, null)?.source; return src?.tag ?? (src?.commit ? 'commit ' + src.commit.slice(0, 12) : null); } catch { return null; } })(),
        level: st.level,
        skills: Object.keys(st.skills ?? {}).length,
        disabled_skills: Array.isArray(st.disabled_skills) ? [...st.disabled_skills].sort() : [],
        skipped: (st.skipped ?? []).map((s) => s.name),
        mine: (() => { try { return mineStatus(paths, env, st); } catch (e) { return { error: e.message }; } })(),
        harnesses: Object.fromEntries(await Promise.all(Object.keys(st.harnesses ?? {}).map(async (h) => {
          const hRec = st.harnesses[h] ?? {};
          const isPlugin = PLUGIN_HOST_IDS.includes(h);
          const ps = isPlugin ? statusPluginHost(h, paths, hRec, env) : null;
          let codexHookInfo = null;
          if (h === 'codex') {
            codexHookInfo = codex.inspectCodexHookApproval(paths, env);
          }
          const hh = h === 'hermes' ? hermes.inspectHermesHealth(paths, st, env) : null;
          const gbHealth = h === 'grok-bot' ? grokBot.inspectGrokBotHealth(paths, st, env) : null;
          const expectsHooks = Boolean(getHarness(h)?.hooks) || h === 'gemini' || (h === 'muse' && Boolean(hRec.resolver_only));
          const hooksWiredVal = h === 'hermes'
            ? Boolean(hh?.hooks_wired)
            : (expectsHooks ? hooksWiredFor(h, paths, st, env) : false);
          const hookState = h === 'hermes'
            ? (hh.discovery_only ? 'disabled' : hh.mode === 'gbrain-split' ? 'gbrain-managed' : hh.hooks_wired ? 'wired' : 'missing')
            : (!expectsHooks ? 'none' : hooksWiredVal ? 'wired' : 'missing');
          const isResolverOnlyHarness = Boolean(hRec.resolver_only) || h === 'gemini' || h === 'pi';
          let resolverOnlyFields = null;
          if (isResolverOnlyHarness) {
            const rt = resolverRuntime(paths, st, env, h);
            const catName = catalogFor(h, st);
            let catSkills = null;
            let idxFresh = null;
            if (catName) {
              try {
                const cs = await catalogStatus(catName, { runtime: rt, env });
                catSkills = typeof cs?.receipt?.skill_count === 'number' ? cs.receipt.skill_count : null;
                idxFresh = Boolean(cs?.present && cs?.fresh && cs?.index_verified);
              } catch {
                idxFresh = false;
              }
            }
            let lastActivatedAt = null;
            try {
              const actDoc = readJson(path.join(rt.paths.stateRoot, 'skill-activated.json'), null);
              lastActivatedAt = actDoc?.harnesses?.[h]?.last ?? null;
            } catch {}
            const sinceMs = typeof hRec.resolver_only_since === 'string' && Number.isFinite(Date.parse(hRec.resolver_only_since))
              ? Date.parse(hRec.resolver_only_since)
              : null;
            const logStats = readResolverLogStats24h(rt.paths.stateRoot, h, Date.now(), { sinceMs });
            const gemHealth = h === 'gemini' ? gemini.inspectGeminiHealth(paths, hRec) : null;
            const piHealth = h === 'pi' ? pi.inspectPiHealth(paths, hRec) : null;
            resolverOnlyFields = {
              hooks_wired: hooksWiredVal,
              resolver_only: true,
              catalog: catName,
              catalog_skills: catSkills,
              index_fresh: idxFresh,
              pending_restart: Boolean(hRec.pending_restart),
              runtime_errors_24h: logStats.errors,
              last_activated_at: lastActivatedAt,
              gbrain_coexistence: piHealth ? piHealth.gbrain_coexistence : (hRec.gbrain_coexistence ?? null),
              ...(gemHealth ? {
                settings_file: gemHealth.settings_file,
                hooks_disabled: gemHealth.hooks_disabled,
                include_dir_present: gemHealth.include_dir_present,
              } : {}),
              ...(piHealth ? {
                extension_dir: piHealth.extension_dir,
                extension_present: piHealth.extension_present,
                ...(piHealth.gbrain_state_path ? { gbrain_state_path: piHealth.gbrain_state_path } : {}),
              } : {}),
            };
          }
          const migrationOffer = legacyMigrationOffer(h, hRec, { state: st, paths });
          return [h, {
            hooks: hookState,
            ...(resolverOnlyFields ?? {}),
            ...(migrationOffer ? { migration_offer: migrationOffer } : {}),
            ...(gbHealth ? {
              effective_level: 0,
              status: gbHealth.status,
              workflows_dir: gbHealth.workflows_dir,
              with_brain: gbHealth.with_brain,
              brain_adapter: gbHealth.brain_adapter,
              installed_count: gbHealth.installed_count,
              warnings: gbHealth.warnings,
              problems: gbHealth.problems,
            } : {}),
            ...(hh ? {
              home: hh.home,
              profile: hh.profile,
              config_file: hh.config_file,
              mode: hh.mode,
              resolver_only: hh.resolver_only,
              discovery_only: hh.discovery_only,
              external_dirs_present: hh.external_dirs_present,
              allowlist_approved: hh.allowlist_approved,
              revoked_by_user: hh.revoked_by_user,
              hooks_auto_accept: hh.hooks_auto_accept,
              safe_mode: hh.safe_mode,
              warnings: hh.warnings,
              problems: hh.problems,
            } : {}),
            ...(ps ? {
              effective_level: 0,
              effective_level_note: ps.effective_level_note,
              status: ps.status,
              version: ps.version,
              bundle_version: ps.bundle_version ?? null,
              plugin_path: ps.plugin_path ?? null,
              enabled: ps.enabled ?? false,
              stale: ps.stale ?? false,
              ...(ps.stale_reason ? { stale_reason: ps.stale_reason } : {}),
              ...(ps.code ? { code: ps.code, error: ps.error, fix: ps.fix } : {}),
              ...(h === 'grok' ? { claude_hooks_inherited: ps.claude_hooks_inherited } : {}),
            } : {}),
            ...(codexHookInfo ? { hooks_approved: codexHookInfo.approved, hooks_approval_status: codexHookInfo.approval_status } : {}),
            ...(h === 'openclaw' ? { state_dir: st.harnesses[h].state_dir ?? null, resolver_index: st.harnesses[h].state_dir ? indexStatus(paths, st.harnesses[h].state_dir) : null, rule: st.rule ?? null, agents: Object.fromEntries(Object.entries(st.openclaw_pins ?? {}).map(([id, a]) => [id, { catalog: a.catalog, pins: a.pins.filter((p) => !p.brief && !p.pending).map((p) => p.name), brief: a.pins.filter((p) => p.brief && !p.pending).map((p) => p.name), rule: st.openclaw_report?.agents?.[id]?.rule ?? null }])), left_out: st.openclaw_report?.left ?? [], ...(st.harnesses[h].resolver_only ? { resolver_only: true, openclaw_mode: st.harnesses[h].openclaw_mode ?? (st.harnesses[h].meta_skill_only ? 'meta-skill' : 'plugin'), ...(st.harnesses[h].plugin_id ? { plugin_id: st.harnesses[h].plugin_id, plugin_path: st.harnesses[h].plugin_path ?? null, pending_restart: Boolean(st.harnesses[h].pending_restart) } : {}), ...(st.harnesses[h].meta_skill_path ? { meta_skill_path: st.harnesses[h].meta_skill_path } : {}) } : {}) } : {}),
            pinned: h === 'openclaw' ? new Set(Object.values(st.openclaw_pins ?? {}).flatMap((a) => a.pins.filter((p) => !p.pending).map((p) => p.name))).size : (st.pins?.[h] ?? []).length,
            session_start: (st.session_start?.[h] ?? []).length,
            // A tested harness still delivers nothing until the person approves the hooks there.
            delivery_verified: levels.delivery_verified?.[h] === true
              && (!codexHookInfo || codexHookInfo.approved === true)
              && (!hh || hh.allowlist_approved),
            ...(h === 'openclaw' ? { no_longer_qualify: stale, ...(unchecked ? { qualify_unchecked: unchecked } : {}) } : {}),
          }];
        }))),
        ...(st.pending_detach && Object.keys(st.pending_detach).length ? { pending_detach: st.pending_detach } : {}),
        followed: followHealth(env),
      };
      const gs = guardStatus(paths, st, { tableDir: APP });
      out.guard = { mode: gs.mode, table_version: gs.table_version };
      for (const [h, s] of Object.entries(gs.harnesses)) if (out.harnesses[h]) out.harnesses[h].guard = s;
      const bunRt = resolveBunRuntime(paths, env);
      out.runtime = {
        install_profile: normalizeInstallProfile(st),
        standalone_explicit: Boolean(st.standalone_explicit),
        bun: {
          selected: bunRt.selected ? { path: bunRt.selected.path, version: bunRt.selected.version, source: bunRt.selected.source } : null,
          candidates: bunRt.candidates.map((c) => ({ source: c.source, path: c.path, version: c.version, ok: c.ok, exit_code: c.exit_code })),
          shadowed_by_older_path: bunRt.shadowed_by_older_path,
        },
      };
      for (const [h, hEntry] of Object.entries(out.harnesses)) {
        if (!hEntry?.resolver_only || !hEntry.catalog) continue;
        try {
          const cs = await catalogStatus(hEntry.catalog, { runtime: resolverRuntime(paths, st, env, h), env });
          hEntry.index_fresh = Boolean(cs.fresh && cs.index_verified);
          if (typeof cs.receipt?.skill_count === 'number') hEntry.catalog_skills = cs.receipt.skill_count;
        } catch {}
      }
      if (out.harnesses.codex) {
        let cxCatStatus = null;
        if (usesLocalResolver(st)) {
          try { cxCatStatus = await catalogStatus(codex.CATALOG, { runtime: resolverRuntime(paths, st, env, 'codex'), env }); } catch {}
        }
        const cxStatus = codex.inspectCodexStatus(paths, st, env, { guard: gs.harnesses.codex ?? null, catalogStatusResult: cxCatStatus });
        out.harnesses.codex.codex_status = cxStatus;
        out.harnesses.codex.binaries = cxStatus.binaries;
        out.harnesses.codex.skills_index = cxStatus.skills.index;
        out.harnesses.codex.guard_enforcement = cxStatus.guard;
      }
      try {
        out.effective_load = effectiveHarnessLoads(paths, st, env);
        out.sync = summarizeSyncStatus(paths, env);
      } catch {}
      try {
        out.credentials = await credentialStatus(paths, st, env);
      } catch {
        out.credentials = {
          backend: 'env',
          summary: { total_installed: Object.keys(st.skills ?? {}).length, with_credentials: 0, ready: 0, missing: 0, not_checked: Object.keys(st.skills ?? {}).length, not_required: 0 },
          skills: [],
          error: 'credential status check failed',
        };
      }
      try {
        const compose = checkInstalledComposeClosure(paths, st, { appDir: APP, env });
        if (compose.warnings.length || compose.composable_skills) out.compose = compose;
      } catch {}
      const stagedProposals = summarizeStagedProposals(paths, env);
      if (stagedProposals.count > 0) out.proposals = stagedProposals;
      if (json) { log(JSON.stringify(out)); return 0; }
      log('gskills ' + (out.version ?? '(no release or commit recorded; gskills doctor checks the install receipt)') + ' in ' + out.home + ', level ' + out.level + ', ' + out.skills + ' skills' + (out.skipped.length ? ' (skipped as duplicates: ' + out.skipped.join(', ') + ')' : ''));
      if (out.remote) {
        const hostSkipped = out.remote.host_only_skipped.length;
        const grantSkipped = out.remote.grant_skipped.length;
        log('Profile: remote (' + (out.remote.transport ?? 'unknown') + ', ' + (out.remote.gbrain_bin ?? '(unset)') + '; ' + out.skills + ' installed, ' + hostSkipped + ' host-only skipped' + (grantSkipped ? ', ' + grantSkipped + ' grant-skipped' : '') + '; probe ' + out.remote.probe + ')');
        if (out.remote.probe === 'unverified') {
          log('  Verify remote probe online with: ' + (out.remote.gbrain_bin ? out.remote.gbrain_bin + ' whoami --json && ' : '') + 'gskills link-brain');
        }
      }
      for (const [h, s] of Object.entries(out.harnesses)) {
        if (h === 'openclaw') {
          if (s.resolver_only) {
            const modeLabel = s.openclaw_mode === 'meta-skill' ? 'stdin meta-skill (' + (s.meta_skill_path ?? '') + ')' : 'linked plugin ' + (s.plugin_id ?? 'gskills-skill-resolver') + (s.pending_restart ? ' (pending gateway restart)' : '');
            log('  openclaw (resolver-only): ' + modeLabel + '; skills in ' + paths.skills + (s.index_fresh === false ? ' [index stale]' : ''));
          } else {
            for (const [name, as] of Object.entries(renamedSkills(paths, st))) log('  ' + calledLine(name, as));
            log('  openclaw: skills in ' + paths.skills + ' for the OpenClaw state folder ' + s.state_dir + '; no gskills hooks' + (s.delivery_verified ? '' : ', level 0 only'));
          }
          for (const line of pinLines(st, levels.rule)) log('  ' + line);
          if (unchecked) log('  gskills could not check whether OpenClaw agent ' + unchecked.agents.join(', ') + ' still qualifies: ' + unchecked.why + '. Nothing was changed; run gskills status again once OpenClaw answers.');
          for (const s of stale ?? []) log('  OpenClaw agent ' + s.id + ' still holds gskills pins (' + s.pins.join(', ') + ') but no longer qualifies: ' + s.why + '. To take them out, run: ' + homeCommand(paths, env, 'level ' + clearLevel + (clearLevel > 0 && st.rule === 'host' ? ' --rule host' : '')) + (clearLevel === st.level ? '' : '   (a level above 0 needs GBrain\'s resolver, so this also sets the level to 0)'));
          const ix = s.resolver_index;
          if (!ix) continue;
          if (ix.resolver === 'installed') log('  GBrain\'s OpenClaw resolver index: ' + (ix.fresh ? 'current; it can suggest gskills\' skills to ' + (ix.suggests.join(', ') || 'no agent') : 'behind the last install. Refresh it with: ' + ix.fix));
          else log('  GBrain\'s OpenClaw resolver: ' + ix.resolver);
        }
        else if (PLUGIN_HOST_IDS.includes(h)) {
          if (s.resolver_only) {
            log('  ' + h + ': resolver-only, hooks ' + s.hooks + ', catalog ' + (s.catalog ?? 'none') + (s.catalog_skills != null ? ' (' + s.catalog_skills + ' skills)' : '') + (s.delivery_verified ? '' : ' (delivery to the model not yet verified)'));
          } else {
            const lvlLabel = s.claude_hooks_inherited ? 'inherits claude-code hooks (unverified)' : h === 'grok' ? '0 (no native hooks)' : '0';
            log('  ' + h + ': ' + lvlLabel + ', plugin ' + s.status + (s.stale ? ' (stale)' : '') + (s.plugin_path ? ' (' + s.plugin_path + ')' : ''));
            if (s.status === 'failed' && s.fix) log('    fix: ' + s.fix);
          }
        }
        else if (h === 'grok-bot') {
          log('  grok-bot (' + s.workflows_dir + '): ' + s.installed_count + ' workflows, with_brain ' + (s.with_brain ? s.brain_adapter : 'off') + ', ' + s.status);
          for (const w of s.warnings ?? []) log('    warning (' + w.code + '): ' + w.message);
          for (const p of s.problems ?? []) log('    problem (' + p.code + '): ' + p.message + (p.fix ? ' Fix: ' + p.fix : ''));
        }
        else if (h === 'hermes') {
          log('  hermes (' + (s.profile ?? 'default') + ', ' + s.home + '): mode ' + s.mode + (s.resolver_only ? ' (resolver-only)' : '') + ', hooks ' + s.hooks + ', ' + s.pinned + ' pinned, ' + s.session_start + ' at session start' + (s.delivery_verified ? '' : ' (delivery to the model not yet verified)'));
          for (const w of s.warnings ?? []) log('    warning (' + w.code + '): ' + w.message);
          for (const p of s.problems ?? []) log('    problem (' + p.code + '): ' + p.message + (p.fix ? ' Fix: ' + p.fix : ''));
        }
        else if (h === 'gemini') {
          log('  gemini (resolver-only, ' + (s.settings_file ?? paths.geminiSettings) + '): hooks ' + (s.hooks_disabled ? 'disabled (hooksConfig.enabled=false)' : s.hooks) + ', catalog ' + (s.catalog ?? gemini.CATALOG) + (s.catalog_skills != null ? ' (' + s.catalog_skills + ' skills)' : '') + ', includeDirectories ' + (s.include_dir_present ? 'ok' : 'missing') + (s.delivery_verified ? '' : ' (delivery to the model not yet verified)'));
          if (s.hooks_disabled) log('    warning (GEMINI_HOOKS_DISABLED): ' + gemini.geminiHooksDisabledFix(s.settings_file ?? paths.geminiSettings));
        }
        else if (h === 'pi') {
          log('  pi (resolver-only, ' + (s.extension_dir ?? pi.piExtensionDir(paths)) + '): extension ' + (s.extension_present ? 'ok' : 'missing') + ', catalog ' + (s.catalog ?? pi.CATALOG) + (s.catalog_skills != null ? ' (' + s.catalog_skills + ' skills)' : '') + (s.gbrain_coexistence === 'gbrain-pi-present' ? ', gbrain_coexistence: gbrain-pi-present (yielding to GBrain)' : '') + (s.delivery_verified ? '' : ' (delivery to the model not yet verified)'));
          if (s.gbrain_coexistence === 'gbrain-pi-present') {
            log('    note: GBrain Pi resolver is live (' + (s.gbrain_state_path ?? 'pi-skill-resolver.json') + '); gskills-resolver yields until GBrain Pi skill loading is turned off.');
          }
        }
        else {
          log('  ' + h + ': ' + (s.resolver_only ? 'resolver-only, ' : '') + 'hooks ' + s.hooks + (s.resolver_only && s.catalog ? ', catalog ' + s.catalog + (s.catalog_skills != null ? ' (' + s.catalog_skills + ' skills)' : '') : '') + ', ' + s.pinned + ' pinned, ' + s.session_start + ' at session start' + (s.delivery_verified ? '' : ' (delivery to the model not yet verified)'));
          if (s.codex_status) {
            for (const line of codex.formatCodexStatusLines(s.codex_status, { indent: '    ' })) log(line);
          }
        }
        if (s.migration_offer) log('    ' + s.migration_offer);
        if (s.guard) {
          log('    ' + guardLine(h, s.guard));
          for (const a of s.guard.local_allows) log('    ' + localAllowLine(a));
          if (s.guard.state === 'asks_first' || s.guard.state === 'partly') {
            const cfg = configPathFor(h, paths);
            if (cfg) log('    configured in ' + cfg + '; not visible from here: how each session is launched (gskills guard lists those cases)');
          }
        }
      }
      log('  ' + mineLine(out.mine));
      for (const l of formatPendingRestoreLines(out.mine?.host?.pending_restores, { indent: '    ' })) log(l);
      for (const line of followedLines(out.followed)) log('  ' + line);
      for (const line of credentialStatusLines(out.credentials)) log('  ' + line);
      if (stagedProposals.line) log('  ' + stagedProposals.line);
      for (const w of out.compose?.warnings ?? []) log('  compose warning (' + w.code + '): ' + w.message + (w.fix ? ' Fix: ' + w.fix : ''));
      for (const [h, s] of Object.entries(out.harnesses)) if (s.hooks === 'missing') log(hookWarning(h));
      return 0;
    }
    if (cmd === 'updates') {
      const rest = args.slice(1);
      let cliOrigin = null;
      const syncCfg = readSyncState(paths, env).config;
      let cliChannel = syncCfg.channel ?? 'stable';
      if (UPDATE_MODES.includes(rest[0]) && rest.length === 1) return updatesModeCommand(rest[0], { paths, env, json, log });
      const background = rest[0] === '--background';
      if (background) rest.shift();
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === '--origin' && rest[i + 1] && !rest[i + 1].startsWith('-')) cliOrigin = rest[++i];
        else if (a === '--channel' && ['stable', 'main', 'latest'].includes(rest[i + 1])) cliChannel = channelName(rest[++i]);
        else throw new GskillsError('GSKILLS_USAGE', 'gskills updates does not take ' + a + '.', { fix: 'gskills updates [off | notify | auto]   or   gskills updates [--origin <url>] [--channel stable|latest] [--json]' });
      }
      let u;
      try { u = checkUpdates(paths, env, {
        origin: cliOrigin,
        channel: cliChannel,
        syncConfig: syncCfg,
        homeCmd: (sub) => homeCommand(paths, env, sub),
      }); } catch (e) {
        if (json && fs.existsSync(paths.state)) log(JSON.stringify({ update_status: updateStatus(paths, env, null, { channel: cliChannel }) }));
        throw e;
      }
      if (background) { saveUpdateCheck(paths, updateStatus(paths, env, u, { channel: cliChannel }), (u.target ?? u.stable)?.commit); return 0; }
      if (json) { log(JSON.stringify({ updates: u, update_status: updateStatus(paths, env, u, { channel: cliChannel }) })); return 0; }
      const at = (r) => (r ? (r.tag ? r.tag + ' (' + r.commit + ')' : r.commit) : 'unknown');
      const channelLabel = cliChannel === 'main' ? 'latest' : 'stable';
      const targetLabel = cliChannel === 'main' ? 'the main branch' : 'the stable release';
      const shown = u.target ?? u.stable;
      const say = {
        disabled: 'Update checks are off (GSKILLS_UPDATE_CHECK=off). Nothing was fetched.',
        up_to_date: 'gskills is up to date: you have ' + targetLabel + ', ' + at(shown) + '.',
        newer: (cliChannel === 'main' ? 'The main branch is ' : 'The stable release is ') + at(shown) + ', and you have ' + at(u.installed) + '.',
        stale: 'gskills cannot tell whether you are up to date (' + u.reason + ').',
      }[u.status];
      if (u.target_withdrawn) log(at(shown) + ', the version on ' + channelLabel + ', was called back, and there is no other one yet.');
      else log(say);
      if (u.installed_withdrawn) log('  ' + at(u.installed) + ', which you have, was called back.');
      if (u.status === 'stale') {
        const staleLine = {
          'stale-local-origin': '  Origin ' + u.origin + ' (from ' + u.origin_source + ') no longer exists. Fix: ' + (u.fix ?? homeCommand(paths, env, 'origin reset')),
          'no-stable-release': '  ' + u.origin + ' has no release tagged stable yet.',
          'no-main-branch': '  ' + u.origin + ' has no refs/heads/main branch.',
          'no-receipt': '  This install has no receipt. Run install.mjs again to write one.',
          'unknown-commit': '  The install does not record which commit it came from.',
          'uncommitted-changes': '  You installed from a checkout with uncommitted changes.',
          'not-a-release': '  You installed from a checkout at ' + u.installed?.commit + ', not from a release. The stable release is ' + at(u.stable) + '.',
        }[u.reason];
        if (staleLine) log(staleLine);
      }
      if (u.upgrade) log('  Upgrade: ' + u.upgrade);
      else if (u.sync_command) log('  Sync: ' + u.sync_command);
      log(updateChoices(paths, env, updateMode(paths, env)));
      for (const line of keptLines(u.kept_after_move, null)) log(line);
      return 0;
    }
    if (cmd === 'doctor') {
      const unknown = args.slice(1);
      if (unknown.length) throw new GskillsError('GSKILLS_USAGE', 'gskills doctor does not take ' + unknown.join(' ') + '.', { fix: 'gskills doctor [--json]' });
      const d = doctor(paths, env);
      const followed = followHealth(env);
      let creds = null;
      let stForDoctor = null;
      try {
        stForDoctor = readJson(paths.state, null);
      } catch {
        stForDoctor = null;
      }
      if (d.status !== 'error') {
        try {
          claude.applyClaudePluginDoctor(d, paths, stForDoctor && typeof stForDoctor === 'object' ? stForDoctor : null, env);
        } catch (err) {
          const msg = 'Could not inspect Claude Code plugin health: ' + (err?.message ?? String(err));
          const fix = 'Check permissions and paths under ' + paths.marketplace + ' and run "gskills mine refresh".';
          d.claude_plugin = { plugin_id: claude.PLUGIN_ID, status: 'mismatch', code: 'GSKILLS_DOCTOR_CLAUDE_PLUGIN', cli_checked: false, cli_reason: 'inspect-error', partly_loaded: false, path_escapes: false, escaping_symlinks: [], cache_escaping_symlinks: [], cli_issues: [], problems: [{ code: 'GSKILLS_DOCTOR_CLAUDE_PLUGIN', kind: 'inspect_error', message: msg, fix }], message: msg, fix, linked_skills: [] };
          if (d.status === 'ok') {
            d.status = 'mismatch';
            d.code = 'GSKILLS_DOCTOR_CLAUDE_PLUGIN';
            d.message = msg;
            d.fix = 'Nothing was changed. ' + fix;
          } else {
            d.message = (d.message ? d.message + ' ' : '') + msg;
            d.fix = (d.fix ? d.fix + ' ' : '') + fix;
          }
        }
      }
      if (stForDoctor && typeof stForDoctor === 'object') {
        try {
          creds = credentialDoctorSummary(await credentialStatus(paths, stForDoctor, env));
        } catch {
          creds = null;
        }
        if (d.codex && stForDoctor.harnesses?.codex && usesLocalResolver(stForDoctor)) {
          try {
            const cxCatStatus = await catalogStatus(codex.CATALOG, { runtime: resolverRuntime(paths, stForDoctor, env, 'codex'), env });
            d.codex = codex.inspectCodexStatus(paths, stForDoctor, env, { guard: d.guard?.harnesses?.codex ?? null, catalogStatusResult: cxCatStatus });
          } catch {}
        }
        if (d.status !== 'error' && d.resolver_health && typeof d.resolver_health === 'object') {
          const probeEnv = { ...env, GSKILLS_SKILLS_NO_AUTOREBUILD: '1', GBRAIN_SKILLS_NO_AUTOREBUILD: '1' };
          for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'VOYAGE_API_KEY']) delete probeEnv[k];
          for (const [h, rh] of Object.entries(d.resolver_health)) {
            if (!rh?.catalog) continue;
            const rt = resolverRuntime(paths, stForDoctor, env, h);
            const srcCatDir = path.join(rt.paths.stateRoot, 'skill-index', rh.catalog);
            const idxFile = path.join(srcCatDir, 'index.bin');
            if (!fs.existsSync(idxFile)) continue;
            let mirrorRoot = null;
            try {
              mirrorRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-doctor-probe-'));
              const mirrorConfig = path.join(mirrorRoot, 'config.json');
              const safeCfg = { embedding_disabled: true };
              if (rt.paths.configFile && fs.existsSync(rt.paths.configFile)) {
                try {
                  const rawCfg = readJson(rt.paths.configFile, null);
                  if (rawCfg?.skills?.resolver && typeof rawCfg.skills.resolver === 'object' && !Array.isArray(rawCfg.skills.resolver)) {
                    safeCfg.skills = { resolver: { ...rawCfg.skills.resolver, router: false } };
                  }
                } catch {}
              }
              fs.writeFileSync(mirrorConfig, JSON.stringify(safeCfg, null, 2) + '\n', { mode: 0o600 });
              mirrorCatalogDirForReadOnly(rt.paths.stateRoot, mirrorRoot, rh.catalog, {
                linkedGbrain: rt?.rebuildCommandPrefix?.[0] === 'gbrain',
              });
              const mirrorRt = { ...rt, paths: { ...rt.paths, stateRoot: mirrorRoot, configFile: mirrorConfig } };
              const probeRes = await resolveSkills(
                { message: 'make a QR code', harness: h, shadow: true },
                { runtime: mirrorRt, catalogs: [rh.catalog], offline: true, router: false, pathRouted: true, verifyDigest: true, env: probeEnv },
              );
              const out = probeRes?.shadowOutput ?? probeRes?.output;
              const outErr = out?.error ?? null;
              if (outErr) {
                const msg = h + ' shadow resolve probe failed (' + outErr.code + '): ' + outErr.message;
                const fix = 'Rebuild the catalog with: gskills skills index build --catalog ' + rh.catalog;
                rh.shadow_probe = { ok: false, code: outErr.code, error: outErr.message };
                rh.problems.push({ code: 'GSKILLS_DOCTOR_RESOLVER_HEALTH', harness: h, kind: 'shadow_probe_failed', message: msg, fix });
                rh.status = 'mismatch';
                if (d.status === 'ok') {
                  d.status = 'mismatch';
                  d.code = 'GSKILLS_DOCTOR_RESOLVER_HEALTH';
                  d.message = msg;
                  d.fix = 'Nothing was changed. ' + fix;
                }
              } else {
                const suggested = Array.isArray(out?.suggestions) ? out.suggestions.map((s) => s.id) : [];
                rh.shadow_probe = { ok: true, suggested_count: suggested.length, timing_ms: out?.timing_ms ?? null };
              }
            } catch (probeErr) {
              const msg = h + ' shadow resolve probe failed: ' + (probeErr?.message ?? String(probeErr));
              const fix = 'Rebuild the catalog with: gskills skills index build --catalog ' + rh.catalog;
              rh.shadow_probe = { ok: false, error: probeErr?.message ?? String(probeErr) };
              rh.problems.push({ code: 'GSKILLS_DOCTOR_RESOLVER_HEALTH', harness: h, kind: 'shadow_probe_failed', message: msg, fix });
              rh.status = 'mismatch';
              if (d.status === 'ok') {
                d.status = 'mismatch';
                d.code = 'GSKILLS_DOCTOR_RESOLVER_HEALTH';
                d.message = msg;
                d.fix = 'Nothing was changed. ' + fix;
              }
            } finally {
              if (mirrorRoot) { try { fs.rmSync(mirrorRoot, { recursive: true, force: true }); } catch {} }
            }
          }
        }
      }
      let unkept = [];
      if (stForDoctor?.skills) { try { unkept = gitWarnings(paths, env, stForDoctor); } catch {} }
      const halfway = Object.entries(d.status === 'error' ? {} : stForDoctor?.toggling ?? {}).map(([skill, to]) => ({ skill, message: 'gskills skills ' + to + ' ' + skill + ' stopped before it finished.', fix: homeCommand(paths, env, 'skills ' + to + ' ' + skill) }));
      if (halfway.length) {
        d.stopped_toggles = halfway;
        if (d.status === 'ok') Object.assign(d, { status: 'mismatch', code: 'GSKILLS_PARTIAL_INSTALL', message: halfway[0].message, fix: halfway[0].fix });
      }
      const exit = typeof d.exit === 'number' ? d.exit : (d.status === 'ok' ? 0 : d.status === 'mismatch' ? 1 : 3);
      count(paths, env, { event: 'doctor', result: d.status === 'ok' ? 'pass' : d.status === 'mismatch' ? 'warn' : 'fail' });
      const paused = pausedUpdates(paths, env);
      if (json) { log(JSON.stringify({ doctor: d, followed, git_warnings: unkept, updates_paused: paused, ...(creds ? { credentials: creds } : {}) })); return exit; }
      for (const line of followedLines(followed)) log(line);
      if (d.status === 'error') {
        log('gskills doctor: ' + d.code);
        log('  What it found: ' + d.message);
        if (d.fix) log('  Fix:           ' + d.fix);
        log('  Changes made:  none. gskills doctor only reads.');
        log('  Docs:          ' + d.docs);
        return exit;
      }
      const c = d.counts;
      log('gskills doctor: ' + (d.status === 'ok' ? 'ok' : d.code) + '. Install ' + d.receipt.id + ' from ' + (d.receipt.source.tag ?? d.receipt.source.commit ?? d.receipt.source.path ?? 'an unknown source') + '.');
      log('  ' + c.ok + ' match, ' + (c.mine ? c.mine + ' are your saved versions, ' : '') + (c.removed ? c.removed + ' of your own you removed, ' : '') + c.edit_retained + ' kept with your edits, ' + c.expected_skip + ' skipped as duplicates, ' + (c.changed + c.unsaved + c.missing + c.mismatch) + ' do not match' + (c.unsaved ? ' (' + c.unsaved + ' of them edits not in your history yet)' : '') + (c.unknown ? ', ' + c.unknown + ' folders gskills did not install' : '') + '.');
      if (d.ingestion_tools) {
        const it = d.ingestion_tools;
        const ocrLabel = it.policy_disabled ? 'policy-disabled' : (it.ocr_ready ? 'ready' : 'unavailable');
        log('  Ingestion tools (advisory): PDF text ' + (it.text_ready ? 'ready' : 'unavailable') + ', OCR ' + ocrLabel + (it.runnable_backends.length ? ' [' + it.runnable_backends.join(', ') + ']' : '') + '.');
        if (!it.policy_disabled && it.missing_prerequisites.length) {
          const hint = process.platform === 'darwin' ? it.install_hints.darwin : it.install_hints.linux;
          log('    Missing optional binaries (' + it.missing_prerequisites.join(', ') + '); install: ' + hint);
        }
      }
      if (d.mine?.problem) log('  Your skills\' history (' + d.mine.repository + '): ' + d.mine.problem + (d.mine.message ? ', ' + d.mine.message : '') + '. gskills mine status says more.');
      for (const w of unkept) { log('  Warning: ' + w.message); log('    Fix: ' + w.fix); }
      for (const w of halfway) { log('  Warning: ' + w.message); log('    Fix: ' + w.fix); }
      if (paused) log('  Warning: ' + paused.message);
      if (d.mine?.host) {
        const mh = d.mine.host;
        const hParts = [
          mh.initialized ? mh.captured_count + ' host skill' + (mh.captured_count === 1 ? '' : 's') + ' across ' + mh.roots_count + ' root' + (mh.roots_count === 1 ? '' : 's') : (mh.code ?? 'not initialized'),
          d.mine.autosave === 'off' ? 'automatic saves off' : null,
          mh.host_off ? 'host capture off' : null,
          mh.env_off ? 'GSKILLS_MINE_HOST=off' : null,
          mh.launcher_kind === 'rollback-stub' ? 'launcher rolled back' : null,
          mh.keep_local_count ? mh.keep_local_count + ' kept local' : null,
          mh.pending_restores_count ? mh.pending_restores_count + ' interrupted put-back' : null,
          mh.last_scheduled_success_at ? 'last scheduled save ' + mh.last_scheduled_success_at : null,
        ].filter(Boolean);
        log('  OpenClaw host history: ' + hParts.join(', ') + '.');
        for (const l of formatPendingRestoreLines(mh.pending_restores, { indent: '    ' })) log(l);
      }
      for (const s of d.skills.filter((x) => x.outcome !== 'ok' && x.outcome !== 'mine')) log('  ' + s.name + ': ' + s.outcome.replace('_', ' ') + ' (' + s.code + ')' + (s.where ? ' in ' + s.where : '') + (s.expected || s.actual ? ', expected ' + (s.expected ?? 'none') + ', found ' + (s.actual ?? 'nothing') : '') + (s.kept_after_move ? '; kept after it moved to the "' + s.kept_after_move.to + '" set' : ''));
      for (const s of d.skills.filter((x) => x.not_loaded_yet)) log('  ' + s.name + ': your own skill, saved in your history. Claude Code loads it after the next update; to load it now, run ' + checkoutInstallCommand(paths, env) + ' again from your gskills checkout.');
      for (const s of d.skills.filter((x) => x.loaded_as)) log('  ' + calledLine(s.name, s.loaded_as));
      for (const s of d.skills.filter((x) => x.kept_after_move && x.outcome === 'ok')) log('  ' + s.name + ': ok, kept after it moved to the "' + s.kept_after_move.to + '" set.');
      if (d.claude_plugin && d.claude_plugin.status !== 'ok') {
        const cp = d.claude_plugin;
        log('  claude-code plugin (' + cp.plugin_id + '): ' + cp.status + ' — ' + cp.message);
        for (const p of cp.problems ?? []) log('    problem (' + p.code + '): ' + p.message);
        if (cp.fix) log('    fix: ' + cp.fix);
      }
      for (const [h, ph] of Object.entries(d.plugin_hosts ?? {})) {
        log('  ' + h + ': ' + ph.status + (ph.cli_version ? ' (' + h + ' ' + ph.cli_version + ')' : '') + ' — ' + ph.message);
        if (ph.claude_hooks_inherited) log('    note: Grok Build inherits Claude Code hooks from ' + paths.claudeSettings + ' (unverified).');
        for (const w of ph.warnings ?? []) log('    warning (' + w.code + '): ' + w.message);
        if (ph.fix) log('    fix: ' + ph.fix);
      }
      if (creds && creds.missing_skills.length > 0) {
        log('  Credentials (backend: ' + creds.backend + '): ' + creds.missing_skills.length + ' installed skill' + (creds.missing_skills.length === 1 ? '' : 's') + ' missing required environment variables (run gskills status --json for details).');
      }
      for (const w of d.compose?.warnings ?? []) {
        log('  compose warning (' + w.code + '): ' + w.message + (w.fix ? ' Fix: ' + w.fix : ''));
      }
      if (d.applicability && !d.applicability.invalid) {
        const app = d.applicability;
        const detail = app.reason === 'delegated_to_gbrain'
          ? 'applicability_layer=' + app.applicability_layer + ', active=false (delegated_to_gbrain; managed by linked GBrain — see ' + app.docs + ')'
          : 'applicability_layer=' + app.applicability_layer + ', active=' + String(app.active);
        log('  Applicability layer: ' + detail + '.');
      }
      for (const ix of d.resolver_indexes ?? []) {
        log('  resolver index (' + ix.catalog + ', ' + ix.status + '): ' + ix.message + (ix.fix ? ' Fix: ' + ix.fix : ''));
      }
      for (const [h, rh] of Object.entries(d.resolver_health ?? {})) {
        const extra = [
          h === 'gemini' && rh.hooks_disabled ? 'hooks disabled' : 'hooks ' + (rh.hooks_wired ? 'wired' : 'missing'),
          h === 'pi' && rh.gbrain_coexistence === 'gbrain-pi-present' ? 'gbrain_coexistence: gbrain-pi-present (yielding to GBrain)' : null,
          rh.shadow_probe ? 'shadow probe ' + (rh.shadow_probe.ok ? 'ok' : 'failed') : null,
          '24h turns=' + (rh.log_stats_24h?.turns ?? 0) + ' errors=' + (rh.log_stats_24h?.errors ?? 0),
        ].filter(Boolean);
        log('  ' + h + ' (resolver-only, catalog ' + (rh.catalog ?? 'none') + '): ' + rh.status + ' (' + extra.join(', ') + ')');
        for (const p of rh.problems ?? []) log('    problem (' + p.code + '): ' + p.message + (p.fix ? ' Fix: ' + p.fix : ''));
      }
      for (const mo of d.migration_offers ?? []) {
        log('  ' + mo.message);
      }
      if (d.runtime) {
        const bSel = d.runtime.bun?.selected;
        const bParts = [
          'profile ' + d.runtime.install_profile + (d.runtime.standalone_explicit ? ' (explicit)' : ''),
          bSel ? 'bun ' + bSel.version + ' (' + bSel.path + ')' : 'bun not found',
        ];
        if (d.runtime.bun?.shadowed_by_older_path) {
          bParts.push('candidates: ' + d.runtime.bun.candidates.map((c) => c.source + '=' + c.version + ' (' + c.path + ')').join(', '));
        }
        log('  Runtime: ' + bParts.join('; '));
        if (d.runtime.bun?.notice) log('  Warning: ' + d.runtime.bun.notice);
      }
      if (d.codex) {
        for (const line of codex.formatCodexStatusLines(d.codex, { indent: '  ' })) log(line);
      }
      if (d.hermes) {
        const hh = d.hermes;
        log('  hermes (' + (hh.profile ?? 'default') + ', ' + hh.home + '): ' + hh.status + ' (mode ' + hh.mode + ', external_dirs ' + (hh.external_dirs_present ? 'ok' : 'missing') + ', hooks ' + (hh.mode === 'gbrain-split' ? 'gbrain-managed' : hh.discovery_only ? 'disabled' : hh.hooks_wired ? 'wired' : 'missing') + ')');
        for (const w of hh.warnings ?? []) log('    warning (' + w.code + '): ' + w.message);
        for (const p of hh.problems ?? []) log('    problem (' + p.code + '): ' + p.message + (p.fix ? ' Fix: ' + p.fix : ''));
      }
      if (d.remote) {
        log('  remote GBrain (' + (d.remote.transport ?? 'unknown') + ', ' + (d.remote.gbrain_bin ?? '(unset)') + '): ' + d.remote.status + ' (probe ' + d.remote.probe + (d.remote.capabilities_status ? ', capabilities ' + d.remote.capabilities_status : '') + ')' + (d.remote.message ? ' — ' + d.remote.message : ''));
        if (d.remote.fix) log('    fix: ' + d.remote.fix);
      }
      if (d.grok_bot) {
        const gb = d.grok_bot;
        log('  grok-bot (' + gb.workflows_dir + '): ' + gb.status + ' (' + gb.installed_count + ' workflows, with_brain ' + (gb.with_brain ? gb.brain_adapter : 'off') + ')');
        for (const w of gb.warnings ?? []) log('    warning (' + w.code + '): ' + w.message);
        for (const p of gb.problems ?? []) log('    problem (' + p.code + '): ' + p.message + (p.fix ? ' Fix: ' + p.fix : ''));
      }
      log('  ' + d.message);
      if (d.fix) log('  Fix: ' + d.fix);
      if (d.docs) log('  Docs: ' + d.docs);
      return exit;
    }
    if (cmd === 'more') return moreCommand(args.slice(1), { paths, srcDir: APP, env, json, log });
    if (cmd === 'sets') {
      const rest = args.slice(1);
      if (rest.includes('--help') || rest.includes('-h')) {
        log('Usage: gskills sets [--skills] [--json]\nLists every skill set, counts, installation status, and (with --skills) the skill names in each set.');
        return 0;
      }
      const includeSkills = rest.includes('--skills');
      const unknown = rest.filter((a) => a !== '--skills');
      if (unknown.length) {
        throw new GskillsError('GSKILLS_USAGE', 'gskills sets does not take ' + unknown.join(' ') + '.', {
          side: 'none',
          recovery: 'Nothing was changed; this command only reads.',
          fix: homeCommand(paths, env, 'sets [--skills] [--json]'),
        });
      }
      const { state: st, sets, brainModes: modes } = loadInstallMetadata(paths, APP, { requireState: true, env });
      const catalog = sourceSkills(APP);
      const profile = normalizeInstallProfile(st);
      const standalone = isStandaloneProfile(profile);
      const remote = isRemoteProfile(profile);
      const grokBotOnly = isGrokBotOnlyState(st);
      const gbRec = st.harnesses?.['grok-bot'] ?? null;
      const selected = grokBotOnly && gbRec
        ? (Array.isArray(gbRec.selected_sets) ? new Set(gbRec.selected_sets) : new Set(Object.keys(sets)))
        : selectedSets(sets, st);
      const installedOnDisk = (name) =>
        (Boolean(st.skills?.[name]) && fs.existsSync(path.join(paths.skills, name)))
        || (Boolean(gbRec?.installed?.[name]) && Boolean(gbRec?.workflows_dir) && fs.existsSync(path.join(gbRec.workflows_dir, name)));
      const standaloneCounts = new Map();
      const out = Object.entries(sets).map(([name, s]) => {
        const members = catalog.filter((k) => setOf(sets, k.name) === name);
        if (standalone && !json) standaloneCounts.set(name, members.filter((k) => modes?.[k.name]?.brain_mode !== 'required').length);
        const memberNames = members.map((k) => k.name).sort();
        const installedCount = members.filter((k) => installedOnDisk(k.name)).length;
        const afterLinkCount = standalone && modes
          ? members.filter((k) => {
              if (modes[k.name]?.brain_mode !== 'required') return false;
              if (grokBotOnly) {
                if (gbRec?.with_brain) return false;
                return modes[k.name]?.remote_mcp?.supported === true;
              }
              return true;
            }).length
          : 0;
        return {
          name,
          description: s.description,
          skills: members.length,
          ...(includeSkills ? { skill_names: memberNames } : {}),
          selected: selected.has(name),
          installed_skills: installedCount,
          available_after_link: afterLinkCount,
          installed: installedCount > 0,
        };
      });
      const totalCatalog = catalog.length;
      const totalInstalled = out.reduce((n, s) => n + s.installed_skills, 0);
      const totalAfterLink = out.reduce((n, s) => n + s.available_after_link, 0);
      if (json) {
        log(JSON.stringify({ profile, catalog_skills: totalCatalog, installed_skills: totalInstalled, available_after_link: totalAfterLink, sets: out }));
        return 0;
      }
      if (standalone && grokBotOnly) {
        log(gbRec?.with_brain
          ? 'Profile: standalone (grok-bot with --with-brain; ' + totalInstalled + ' installed of ' + totalCatalog + ' in catalog).'
          : 'Profile: standalone (grok-bot; ' + totalInstalled + ' installed of ' + totalCatalog + ' in catalog; ' + totalAfterLink + ' remote-compatible brain skills available with --with-brain).');
      } else if (standalone) {
        log('Profile: standalone (' + totalInstalled + ' installed of ' + totalCatalog + ' in catalog; ' + totalAfterLink + ' available after ' + homeCommand(paths, env, 'link-brain') + ').');
      } else if (remote) {
        const hostSkipped = (st.remote_skipped ?? []).filter((s) => s?.reason === 'host_only').length;
        log('Profile: remote (' + (st.remote_transport ?? 'unknown') + ', ' + (st.gbrain_bin ?? '(unset)') + '; ' + totalInstalled + ' installed, ' + hostSkipped + ' host-only skipped; probe ' + (st.remote_probe ?? 'unverified') + ').');
      }
      for (const s of out) {
        const mark = s.installed_skills > 0 ? '* ' : '  ';
        const parts = [s.installed_skills + ' installed / ' + s.skills + ' in set'];
        if (standalone && s.available_after_link > 0) parts.push(s.available_after_link + (grokBotOnly ? ' with --with-brain' : ' after link-brain'));
        if (s.selected && s.installed_skills === 0) parts.push('selected');
        else if (!s.selected && standaloneCounts.get(s.name) > 0) parts.push(standaloneCounts.get(s.name) + ' standalone available');
        log(mark + s.name + ' (' + parts.join(', ') + '): ' + s.description);
        if (includeSkills && s.skill_names?.length) log('    skills: ' + s.skill_names.join(', '));
      }
      if (out.some((s) => !s.selected)) log('Add a set with: ' + homeCommand(paths, env, 'add <set>'));
      if (standalone && totalAfterLink > 0) {
        log(grokBotOnly
          ? 'Enable remote-compatible brain skills on Grok Bot with: ' + grokBotWithBrainFix(null, { paths, env })
          : 'Link a configured GBrain to install brain-backed skills: ' + homeCommand(paths, env, 'link-brain'));
      }
      return 0;
    }
    if (cmd === 'migrate') {
      const target = args[1];
      if (!target || target === '--help' || target === '-h') {
        log('Usage: gskills migrate codex [--preview|--dry-run | --apply --confirm <token>] [--select safe|identical|<skills>] [--baseline <file>] [--standalone] [--yes] [--json]');
        return 0;
      }
      if (target !== 'codex') {
        throw new GskillsError('GSKILLS_USAGE', 'Unknown migration target "' + target + '".', { fix: 'gskills migrate codex --preview' });
      }
      const rest = args.slice(2);
      const existingSt = readJson(paths.state, null);
      const activeHarnesses = Object.keys(existingSt?.harnesses ?? {}).filter((h) => existingSt.harnesses[h]?.status !== 'failed');
      const hermesPin = existingSt?.harnesses?.hermes?.home ? ['--hermes-home', existingSt.harnesses.hermes.home] : [];
      const installArgv = activeHarnesses.includes('codex')
        ? [...hermesPin]
        : ['--harness', (activeHarnesses.length ? [...new Set([...activeHarnesses, 'codex'])] : ['codex']).join(','), ...hermesPin];
      let sawPreview = false;
      let sawApply = false;
      let sawConfirm = false;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        const nextVal = () => {
          if (i + 1 >= rest.length) throw new GskillsError('GSKILLS_USAGE', a + ' needs a value.', { fix: 'gskills migrate codex --help' });
          return rest[++i];
        };
        if (a === '--preview' || a === '--dry-run') sawPreview = true;
        else if (a === '--apply') sawApply = true;
        else if (a === '--confirm' || a === '--migrate-confirm') { installArgv.push('--migrate-confirm', nextVal()); sawConfirm = true; }
        else if (a === '--select' || a === '--migrate-select') installArgv.push('--migrate-select', nextVal());
        else if (a === '--baseline' || a === '--migrate-baseline') installArgv.push('--migrate-baseline', nextVal());
        else if (a === '--standalone' || a === '--no-brain') installArgv.push('--standalone');
        else if (a === '--yes' || a === '-y') installArgv.push('--yes');
        else if (a === '--help' || a === '-h') { log('Usage: gskills migrate codex [--preview|--dry-run | --apply --confirm <token>] [--select safe|identical|<skills>] [--baseline <file>] [--standalone] [--yes] [--json]'); return 0; }
        else throw new GskillsError('GSKILLS_USAGE', 'Unknown gskills migrate codex option: ' + a + '.', { fix: 'gskills migrate codex --help' });
      }
      if (sawPreview && (sawApply || sawConfirm)) {
        throw new GskillsError('GSKILLS_USAGE', 'Cannot combine --preview/--dry-run with --apply or --confirm.', {
          fix: 'Run gskills migrate codex --preview first, then gskills migrate codex --apply --confirm <token>.',
        });
      }
      const mode = (sawApply || sawConfirm) ? 'apply' : 'preview';
      installArgv.push('--migrate-codex', mode);
      if (json) installArgv.push('--json');
      const migrateSrc = fs.existsSync(path.join(paths.app, 'gskills.json')) ? paths.app : APP;
      return await install(installArgv, { srcDir: migrateSrc, env, log, fromInstalled: migrateSrc === paths.app });
    }
    if (cmd === 'link-brain') {
      if (arg === '--help' || arg === '-h') { log('Usage: gskills link-brain [--gbrain-bin <path>] [--gbrain-root <dir>] [--install-profile <gbrain|remote>] [--include-host-only] [--expected-url <url>] [--expected-principal <id>] [--dry-run] [--yes]\nLinks this install to a local or remote GBrain.'); return 0; }
      const linkRest = args.slice(1);
      const valueFlags = new Set(['--gbrain-bin', '--gbrain-root', '--install-profile', '--expected-url', '--expected-principal']);
      const boolFlags = new Set(['--dry-run', '--yes', '-y', '--include-host-only']);
      for (let i = 0; i < linkRest.length; i++) {
        const a = linkRest[i];
        if (boolFlags.has(a)) continue;
        if (valueFlags.has(a)) {
          if (i + 1 >= linkRest.length) throw new GskillsError('GSKILLS_USAGE', a + ' needs a value.', { fix: 'gskills link-brain --help' });
          i++;
          continue;
        }
        throw new GskillsError('GSKILLS_USAGE', 'Unknown link-brain option: ' + a + '.', { fix: 'gskills link-brain --help' });
      }
      const st = loadState(paths);
      const activeHarnesses = Object.keys(st.harnesses ?? {}).filter((h) => st.harnesses[h]?.status !== 'failed');
      const hermesPin = st.harnesses?.hermes?.home ? ['--hermes-home', st.harnesses.hermes.home] : [];
      return await install(['--link-brain', ...(activeHarnesses.length ? ['--harness', activeHarnesses.join(',')] : []), ...hermesPin, ...linkRest, ...(json ? ['--json'] : [])], { srcDir: paths.app, env, log, fromInstalled: true });
    }
    if (cmd === 'add' || cmd === 'remove') {
      const names = [...new Set(args.slice(1).filter((a) => !a.startsWith('-')).flatMap((a) => a.split(',')).map((a) => a.trim()).filter(Boolean))];
      if (!names.length) throw new GskillsError('GSKILLS_USAGE', 'gskills ' + cmd + ' needs the name of a set' + (cmd === 'add' ? ' or skill.' : '.'), { fix: 'gskills sets   (lists them)' });
      if (realPath(paths.app) !== realPath(APP)) {
        loadState(paths);
        throw new GskillsError('GSKILLS_NOT_INSTALLED', 'The gskills home ' + paths.gskills + ' has no copy of gskills in ' + paths.app + ', and this command belongs to another home, so it cannot change that home\'s sets with its own copy. Nothing was changed.', { fix: 'GSKILLS_HOME=' + paths.gskills + ' install.mjs   (from a gskills checkout, to repair that home), then gskills ' + cmd + ' ' + names.join(' ') });
      }
      const st = loadState(paths);
      const setsMap = loadSets(APP, st);
      const appSkillExists = (slug) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && fs.existsSync(path.join(APP, 'skills', slug, 'SKILL.md'));
      const targets = names.flatMap((name) => {
        if (cmd === 'remove') return ['--remove-set', name];
        const lowerName = name.toLowerCase();
        const isKnownSet = Object.hasOwn(setsMap, name);
        const isKnownSetAnyCase = isKnownSet || Object.keys(setsMap).some((k) => k.toLowerCase() === lowerName);
        let skill = name;
        if (!isKnownSetAnyCase && !appSkillExists(name) && !appSkillExists(lowerName)) {
          const skillsRoot = path.join(APP, 'skills');
          const appSkillNames = new Set();
          try {
            for (const ent of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
              if (ent.isDirectory() && fs.existsSync(path.join(skillsRoot, ent.name, 'SKILL.md'))) {
                appSkillNames.add(ent.name);
              }
            }
          } catch (err) {
            if (err?.code !== 'ENOENT') throw err;
          }
          skill = resolveSkillAlias(name, appSkillNames);
        }
        return !isKnownSet && appSkillExists(skill) ? ['--skill', skill] : ['--set', name];
      });
      const passthrough = argv.filter((a) => ['--keep-mine', '--take-upstream', '--yes', '-y', '--dry-run', '--json', '--include-host-only'].includes(a));
      const harnesses = Object.keys(st.harnesses ?? {}).filter((h) => st.harnesses[h]?.status !== 'failed');
      return await install([...targets, ...(harnesses.length ? ['--harness', harnesses.join(',')] : []), ...passthrough], { srcDir: APP, env, log, fromInstalled: true });
    }
    if (cmd === 'uninstall') return await uninstall(args.slice(1), { env, json, log });
    if (cmd === 'guard') return guardCommand(args.slice(1), { paths, env, json, log, state: loadState(paths) });
    if (cmd === 'mine') {
      let state;
      let stateError = null;
      if (args[1] === 'lint') {
        const sym = findSymlinkUnderRoot(paths.state, [paths.home, paths.gskills]);
        if (sym) {
          state = null;
          stateError = { rule: 'symlink-refused', message: 'Refused symbolic link while reading state.json.' };
        } else {
          const read = safeReadRegularFile(paths.state, { maxBytes: 2 << 20 });
          if (!read.ok) {
            state = null;
            if (read.reason !== 'missing') {
              stateError = {
                rule: read.reason === 'symlink' ? 'symlink-refused' : 'unsafe-file-type',
                message: 'Refused unsafe or unreadable state.json (' + read.reason + ').',
              };
            }
          } else {
            try {
              state = JSON.parse(read.buffer.toString('utf8'));
              if (!state || typeof state !== 'object') throw new Error('not an object');
            } catch {
              state = null;
              stateError = { rule: 'unreadable-metadata', message: 'Malformed JSON in state.json.' };
            }
          }
        }
      } else {
        state = loadState(paths);
      }
      const positionalMineArgs = args.slice(2).filter((a) => !a.startsWith('-'));
      const isReadOnlyLinkList = args[1] === 'link' && positionalMineArgs.length === 0 && !args.includes('--load');
      const isMutatingMine = !args.includes('--dry-run') && !args.includes('--check') && !isReadOnlyLinkList &&
        ![undefined, 'help', '--help', 'lint', 'status', 'log', 'diff', 'autosave'].includes(args[1]);
      const hasPluginHosts = PLUGIN_HOST_IDS.some((h) => state?.harnesses?.[h] && state.harnesses[h].status !== 'failed' && !state.harnesses[h].resolver_only);
      const trackPluginChanges = isMutatingMine && hasPluginHosts;
      const before = trackPluginChanges ? minePluginStamp(paths, state, env) : null;
      const claudePluginStamp = () => {
        if (!state?.harnesses?.['claude-code'] || state.harnesses['claude-code'].resolver_only) return null;
        return nonFollowingTreeStamp(claude.pluginSkills(paths));
      };
      const trackClaudeLinked = isMutatingMine && Boolean(state?.harnesses?.['claude-code']) && !state.harnesses['claude-code'].resolver_only && ['link', 'unlink', 'untrack', 'refresh'].includes(args[1]);
      const beforeClaudeLinked = trackClaudeLinked ? claudePluginStamp() : null;
      const capturedJsonLines = [];
      const mineLog = json && isMutatingMine ? (line) => capturedJsonLines.push(line) : log;
      let code;
      try {
        code = await mineCommand(args.slice(1), { paths, env, state, stateError, json, log: mineLog, levels, terminal: { isTTY: isTTY(), ask } });
      } catch (e) {
        for (const l of capturedJsonLines) log(l);
        throw e;
      }
      let reindex = [];
      if (code === 0 && isMutatingMine) {
        const liveState = loadState(paths);
        const claudeRefreshResults = [];
        const claudeLinkedChanged = trackClaudeLinked && (
          args[1] === 'refresh' ||
          beforeClaudeLinked !== claudePluginStamp() ||
          claude.pluginNeedsRefresh(paths, { state: liveState })
        );
        if (liveState?.harnesses?.['claude-code'] && !liveState.harnesses['claude-code'].resolver_only && claudeLinkedChanged) {
          let unlockClaude = null;
          try {
            unlockClaude = takeLock(paths);
            const cr = claude.refreshInstalledPlugin(paths, liveState, env, { force: true });
            if (cr.refreshed) {
              claudeRefreshResults.push({ harness: 'claude-code', ok: true, version: cr.version });
              try { updateSyncState(paths, env, (s) => { s.claude_plugin_refresh_pending = false; return s; }); } catch {}
            } else if (cr.skipped) {
              try { updateSyncState(paths, env, (s) => { s.claude_plugin_refresh_pending = true; return s; }); } catch {}
              claudeRefreshResults.push({
                harness: 'claude-code',
                ok: true,
                skipped: true,
                reason: cr.reason,
                version: cr.version ?? null,
              });
            }
          } catch (e) {
            try { updateSyncState(paths, env, (s) => { s.claude_plugin_refresh_pending = true; return s; }); } catch {}
            claudeRefreshResults.push({
              harness: 'claude-code',
              ok: false,
              code: e?.code ?? 'GSKILLS_PLUGIN_INSTALL_FAILED',
              error: e?.message ?? String(e),
              fix: e?.fix ?? null,
            });
          } finally {
            unlockClaude?.();
          }
        }
        const catalogResults = await reindexStandaloneCatalogs(paths, env, { whenUnfinished: true });
        let pluginResults = {};
        if (trackPluginChanges && before !== minePluginStamp(paths, liveState, env)) {
          pluginResults = refreshPluginHosts(paths, liveState, env, json ? () => {} : log, { whenUnfinished: true });
        }
        reindex = [...catalogResults, ...claudeRefreshResults, ...normalizePluginRefresh(pluginResults)];
      }
      const degraded = reindex.some((r) => !r.ok && r.code !== 'GSKILLS_PLUGIN_EDIT_CONFLICT');
      if (json && isMutatingMine) {
        if (capturedJsonLines.length === 1) {
          try {
            const parsed = JSON.parse(capturedJsonLines[0]);
            log(JSON.stringify({ ...parsed, reindex }));
          } catch {
            for (const l of capturedJsonLines) log(l);
          }
        } else {
          for (const l of capturedJsonLines) log(l);
        }
      } else if (!json && degraded) {
        for (const r of reindex.filter((x) => !x.ok)) {
          log('Warning: saved locally, but failed to refresh ' + r.harness + (r.catalog ? ' (' + r.catalog + ')' : '') + ': ' + (r.error || r.status) + (r.fix ? ' Fix: ' + r.fix : ''));
        }
      }
      if (code === 0 && degraded) return EXIT_WARNINGS;
      return code;
    }
    if (cmd === 'rollback') throw new GskillsError('GSKILLS_USAGE', 'gskills no longer undoes an install. To go back, install the release you had.', { fix: GO_BACK });
    throw new GskillsError('GSKILLS_USAGE', 'Unknown command "' + cmd + '".', { fix: 'gskills help' });
  } catch (e) {
    const readOnlyCmd = isReadOnlyCliCommand(args);
    return reportError(e, { json, traceDir: readOnlyCmd ? null : paths.traces, readOnly: readOnlyCmd });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ignoreClosedPipe();
  process.exitCode = await cli(process.argv.slice(2));
  sayUpdateNotice(process.argv.slice(2));
  if (!['telemetry', 'uninstall'].includes(process.argv[2])) startSend(gskillsPaths(process.env), process.env);
}
