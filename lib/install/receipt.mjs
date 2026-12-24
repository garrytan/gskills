import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DOCS } from './errors.mjs';
import { probeIngestionTools } from '../core/converters.js';
import { APPLICABILITY_SIDECAR_FILE, gskillsStateRoot, IndexReader, inspectLessonHealth, listCatalogs, openAndVerifyApplicabilitySidecar, RANKER_ID, RANKER_VERSION, SUPPORTED_READ_RANKER_VERSIONS } from '../core/resolver.js';
import { catalogFor, hooksWiredFor } from './harnesses.mjs';
import { resolverRuntime } from './resolver.mjs';
import { detectGbrainClaudeHooks, pluginRegistered, pluginSkills } from './claude.mjs';
import { inspectMuseSettings } from './muse.mjs';
import { inspectCodexStatus } from './codex.mjs';
import { bunNotice, findGbrain, probeGbrain, resolveBunRuntime } from './gbrain.mjs';
import { geminiHooksDisabledFix, inspectGeminiHealth } from './gemini.mjs';
import { inspectGrokBotHealth } from './grok-bot.mjs';
import { inspectHermesHealth } from './hermes.mjs';
import { inspectPiHealth } from './pi.mjs';
import { resolveGbrainBin } from '../gbrain-bin.mjs';
import { doctorPluginHost, PLUGIN_HOST_IDS } from './plugin-host.mjs';
import { hasLocalGbrain, isRemoteProfile, normalizeInstallProfile, usesLocalResolver } from './profile.mjs';
import { status as mineStatus } from './mine.mjs';
import { manifestText, MANIFEST_SCHEMA, PAYLOAD, RUNTIME } from './manifest.mjs';
import { FINISH_INSTALL, unfinishedInstall, unfinishedMessage } from './install-run.mjs';
import { otherName, renamedDigest, shippedCopy } from './loaded-name.mjs';
import { readSyncState, syncPaths } from './sync-state.mjs';
import { hashTree, homeCommand, isNonDistributedSkillPath, JUNK, readJson, sha256, shellQuote, treeDigest, which, writeFileAtomic } from './util.mjs';
import { coverage, guardOf, guardStatus, loadTable, managedOnly, TABLE_FILE } from './guard.mjs';
import { codexLoads, orphans, present, readModel, where } from './guard-codex.mjs';
import { checkInstalledComposeClosure } from './sets.mjs';

export const RECEIPT_SCHEMA = 1;

// The commit a checkout is at, and whether what an install copies from it
// differs from that commit: a changed tracked file, or a new file git does not
// ignore. Nulls when it is not a git checkout.
export function checkoutIdentity(dir) {
  if (!fs.existsSync(path.join(dir, '.git'))) return { commit: null, dirty: null };
  const head = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 30_000 });
  if (head.status !== 0) return { commit: null, dirty: null };
  const st = spawnSync('git', ['-C', dir, 'status', '--porcelain', '-z', '--untracked-files=all', '--', ...PAYLOAD, ...RUNTIME], { encoding: 'utf8', timeout: 30_000 });
  if (st.status !== 0) return { commit: head.stdout.trim(), dirty: null };
  const tokens = st.stdout.split('\0');
  const paths = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    paths.push(entry.slice(3));
    if (xy.includes('R') || xy.includes('C')) {
      if (i + 1 < tokens.length && tokens[i + 1]) paths.push(tokens[++i]);
    }
  }
  const changes = paths.filter((p) => !JUNK.has(path.basename(p)) && !isNonDistributedSkillPath(p));
  return { commit: head.stdout.trim(), dirty: changes.length > 0 };
}

// The digest of what is installed at a path: null when nothing is there, and a
// digest no folder can have when a file sits where a folder should be.
export function installedDigest(dir) {
  const st = fs.statSync(dir, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isDirectory()) return 'not-a-folder:' + sha256(st.isFile() ? fs.readFileSync(dir) : '');
  return treeDigest(hashTree(dir, { markLinks: true }));
}

const seal = (r) => ({ ...r, receipt_sha256: sha256(JSON.stringify(r)) });

// Classifies whether an install receipt was pinned to an explicit commit/manifest
// (separate from state.openclaw_pins). Legacy release receipts predating the
// commit_pinned field are classified as 'legacy_ambiguous' so scheduled sync
// defaults conservatively to check-only until a channel is explicitly configured.
export function isCommitPinnedReceipt(receipt) {
  const src = receipt?.source;
  if (!src || typeof src !== 'object') return 'unpinned';
  if (src.commit_pinned === true || src.pinned === true || Boolean(src.expect_commit || src.expect_manifest)) return 'pinned';
  if (src.commit_pinned === false) return 'unpinned';
  if (src.kind === 'release') return 'legacy_ambiguous';
  return 'unpinned';
}

// Why automatic updates leave this install as it is, with the command that ends
// it, or null when nothing holds them back.
export function pausedUpdates(paths, env = process.env) {
  const receipt = readJson(paths.receipt, null);
  const { config } = readSyncState(paths, env);
  const reasons = [];
  const settings = [];
  const steps = [];
  const pin = config.track_channel_explicit ? 'unpinned' : isCommitPinnedReceipt(receipt);
  if (pin !== 'unpinned') {
    const src = receipt.source;
    const at = src.tag ?? src.commit?.slice(0, 12) ?? 'its release';
    reasons.push(pin === 'pinned' ? 'this install is pinned to ' + at + (src.expect_commit || src.expect_manifest ? ' (--expect-commit)' : '') : 'the record of ' + at + ' does not say whether it may update by itself');
    settings.push('--channel ' + (config.channel ?? 'stable'));
  }
  if (config.mode === 'check-only') {
    reasons.push('the sync mode is check-only');
    settings.push('--mode deterministic');
  }
  if (settings.length) steps.push(homeCommand(paths, env, 'sync config ' + settings.join(' ')));
  const { disabledFile } = syncPaths(paths, env);
  if (fs.existsSync(disabledFile)) {
    reasons.push(disabledFile + ' exists');
    steps.push('rm ' + shellQuote(disabledFile));
  }
  for (const name of ['GSKILLS_UPDATE_CHECK', 'GSKILLS_AUTO_UPDATE']) {
    if (String(env[name] ?? '').toLowerCase() !== 'off') continue;
    reasons.push(name + '=off is set');
    steps.push('unset ' + name);
  }
  if (!reasons.length) return null;
  const resume = steps.join(' && ');
  return { reasons, resume, message: 'Automatic updates are paused: ' + reasons.join(', and ') + '. To end this: ' + resume };
}

// Writes the manifest of what was installed and the receipt that records what
// this install put in place, and returns the receipt.
export function writeReceipt(paths, { id, manifest, manifestRaw, runtimeDigest, source, gbrain, harnesses, level, sets, allSets, skills, guardTable = null, grokBot = null }) {
  const text = manifestRaw ?? manifestText(manifest);
  writeFileAtomic(paths.manifest, text);
  const receipt = seal({
    schema_version: RECEIPT_SCHEMA,
    id,
    written_at: new Date().toISOString(),
    installer: { manifest_schema: MANIFEST_SCHEMA, runtime_digest: runtimeDigest },
    source: { ...source, manifest_sha256: sha256(text) },
    gbrain,
    harnesses,
    level,
    sets,
    all_sets: allSets,
    skills,
    guard_table: guardTable,
    ...(grokBot ? { grok_bot: grokBot } : {}),
  });
  writeFileAtomic(paths.receipt, JSON.stringify(receipt, null, 2) + '\n');
  return receipt;
}

const DOCS_OF = (code) => DOCS + '#' + code.toLowerCase();
const SKILL_CODES = {
  expected_skip: 'GSKILLS_DOCTOR_SKIP_EXPECTED',
  edit_retained: 'GSKILLS_DOCTOR_EDIT_RETAINED',
  mine: 'GSKILLS_DOCTOR_MINE',
  unsaved: 'GSKILLS_DOCTOR_UNSAVED',
  changed: 'GSKILLS_DOCTOR_CHANGED',
  missing: 'GSKILLS_DOCTOR_MISSING',
  mismatch: 'GSKILLS_DOCTOR_MISMATCH',
  unknown: 'GSKILLS_DOCTOR_UNKNOWN_FOLDER',
  removed: 'GSKILLS_DOCTOR_REMOVED',
};
export const FAILING = ['changed', 'unsaved', 'missing', 'mismatch'];

function stop(code, message, fix, extra = {}) {
  return { schema_version: 1, status: 'error', code, message, fix, docs: DOCS_OF(code), ...extra, counts: null, skills: [] };
}

// The user's own skills by name, and the health of their repository, as
// gskills mine status reads them. Reads only: it never makes or saves anything.
function mineView(paths, env, state) {
  try {
    const m = mineStatus(paths, env, state);
    if (state.harnesses?.openclaw) {
      const h = m.host ?? null;
      const problem = m.head?.state === 'detached'
        ? 'GSKILLS_MINE_DETACHED'
        : m.head?.state === 'merge'
          ? 'GSKILLS_MINE_MERGE_IN_PROGRESS'
          : !m.git
            ? 'GSKILLS_MINE_NO_GIT'
            : h?.code === 'GSKILLS_MINE_HOST_ROOTS_UNREADABLE'
              ? 'GSKILLS_MINE_HOST_ROOTS_UNREADABLE'
              : (m.exists && h?.stale)
                ? 'GSKILLS_MINE_HOST_ROOTS_STALE'
                : h?.launcher?.kind === 'rollback-stub'
                  ? 'GSKILLS_MINE_HOST_ROLLED_BACK'
                  : h?.pending_restores?.length
                    ? 'GSKILLS_MINE_HOST_PUTBACK_FAILED'
                    : null;
      return {
        skills: m.git ? new Map(m.skills.map((s) => [s.name, s])) : new Map(),
        health: {
          repository: m.repository,
          exists: m.exists,
          autosave: m.autosave,
          head: m.head?.state ?? null,
          problem,
          openclaw: true,
          host: h && {
            enabled: h.enabled,
            host_off: h.host_off,
            env_off: h.env_off,
            initialized: h.initialized,
            code: h.code ?? null,
            captured_count: h.captured_count,
            roots_count: h.roots?.length ?? 0,
            stale: Boolean(m.exists && h.stale),
            launcher_kind: h.launcher?.kind ?? 'missing',
            last_scheduled_success_at: h.last_scheduled_success_at ?? null,
            held_privacy_count: Object.keys(h.held_privacy ?? {}).length,
            keep_local_count: h.keep_local?.length ?? 0,
            pending_restores_count: h.pending_restores?.length ?? 0,
            pending_restores: h.pending_restores ?? [],
            changing_escalated_count: h.changing_escalated?.length ?? 0,
            unresolved_extra_dirs_count: h.unresolved_extra_dirs?.length ?? 0,
          },
        },
      };
    }
    const problem = m.head?.state === 'detached' ? 'GSKILLS_MINE_DETACHED' : m.head?.state === 'merge' ? 'GSKILLS_MINE_MERGE_IN_PROGRESS' : !m.git && m.skills.length ? 'GSKILLS_MINE_NO_GIT' : null;
    return { skills: m.git ? new Map(m.skills.map((s) => [s.name, s])) : new Map(), health: { repository: m.repository, exists: m.exists, autosave: m.autosave, head: m.head?.state ?? null, problem } };
  } catch (e) {
    return { skills: new Map(), health: { repository: paths.mine, problem: e.code ?? 'GSKILLS_MINE_COMMIT_FAILED', message: e.message } };
  }
}

// Compares what is installed with the receipt the install wrote and the
// manifest it installed from, and an edit with the user's history. Reads only;
// it never changes a file.
export function doctor(paths, env = process.env, { checkCompose = checkInstalledComposeClosure } = {}) {
  const unfinished = unfinishedInstall(paths);
  if (unfinished) return stop('GSKILLS_PARTIAL_INSTALL', unfinishedMessage(unfinished) + ' So the receipt does not describe what is on disk.', FINISH_INSTALL);
  let state;
  try { state = readJson(paths.state); } catch (e) {
    if (e.code === 'ENOENT') return stop('GSKILLS_NOT_INSTALLED', 'gskills is not installed for this user (' + paths.state + ' is missing).', 'Run install.mjs from a gskills checkout.');
    return stop('GSKILLS_DOCTOR_RECEIPT_UNREADABLE', paths.state + ' is not valid JSON, so nothing can be checked.', 'Run install.mjs again from your checkout.');
  }
  let receipt;
  try { receipt = readJson(paths.receipt); } catch (e) {
    if (e.code === 'ENOENT') return stop('GSKILLS_DOCTOR_NO_RECEIPT', 'This install has no receipt: it was made by a gskills installer that did not write one.', 'Run install.mjs again from your gskills checkout; it keeps your edited skills and writes a receipt.');
    return stop('GSKILLS_DOCTOR_RECEIPT_UNREADABLE', paths.receipt + ' is not valid JSON.', 'Run install.mjs again from your gskills checkout to write a new receipt.');
  }
  const { receipt_sha256: sealed, ...body } = receipt ?? {};
  if (receipt?.schema_version !== RECEIPT_SCHEMA || sealed !== sha256(JSON.stringify(body))) {
    return stop('GSKILLS_DOCTOR_RECEIPT_UNREADABLE', 'The receipt at ' + paths.receipt + ' does not match its own digest or has an unknown schema, so it was changed after the installer wrote it.', 'Run install.mjs again from your gskills checkout to write a new receipt.', { expected: sealed ?? null, actual: sha256(JSON.stringify(body)) });
  }
  const info = { receipt: { id: receipt.id, written_at: receipt.written_at, source: receipt.source } };
  if (state.receipt_id !== receipt.id) {
    return stop('GSKILLS_DOCTOR_WRONG_RELEASE', 'The receipt (' + receipt.id + ') is not the one the current install wrote (' + (state.receipt_id ?? 'none recorded') + ').', 'Run install.mjs again from your gskills checkout to write a receipt for what is installed.', { ...info, expected: state.receipt_id ?? null, actual: receipt.id });
  }
  let manifest; let manifestSha;
  try {
    const text = fs.readFileSync(paths.manifest, 'utf8');
    manifest = JSON.parse(text);
    manifestSha = sha256(text);
  } catch {
    return stop('GSKILLS_DOCTOR_MANIFEST_UNREADABLE', 'The manifest of the installed release (' + paths.manifest + ') is missing or not valid JSON.', 'Run install.mjs again from your gskills checkout.', info);
  }
  const recordedCommit = receipt.source.manifest_origin === 'release' ? receipt.source.release_commit : receipt.source.commit;
  if (manifestSha !== receipt.source.manifest_sha256 || (recordedCommit && manifest.commit && manifest.commit !== recordedCommit)) {
    return stop('GSKILLS_DOCTOR_WRONG_RELEASE', 'The manifest on disk is not the one this install recorded.', 'Run install.mjs again from your gskills checkout.', { ...info, expected: receipt.source.manifest_sha256, actual: manifestSha });
  }

  const release = new Map((manifest.skills ?? []).map((k) => [k.name, k]));
  const own = mineView(paths, env, state);
  const claudeResolverOnly = Boolean(state.harnesses?.['claude-code']?.resolver_only);
  const plugin = ('claude-code' in (receipt.harnesses ?? {}) && !claudeResolverOnly) ? (pluginRegistered(paths) ? pluginSkills(paths) : path.join(paths.claudePlugins, '(gskills plugin not installed)')) : null;
  const rows = [];
  for (const [name, r] of Object.entries(receipt.skills ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const dir = path.join(paths.skills, name);
    const actual = installedDigest(dir);
    const loaded_as = otherName(dir, name);
    const row = (outcome, expected, extra = {}) => rows.push({ name, outcome, code: SKILL_CODES[outcome] ?? null, expected: expected ?? null, actual, ...extra, ...(loaded_as ? { loaded_as } : {}), ...(r.kept_after_move ? { kept_after_move: r.kept_after_move } : {}) });
    const m = own.skills.get(name);
    const keptLocal = m?.state === 'local';
    const saved = m?.state === 'saved' || keptLocal;
    const savedMeta = keptLocal ? { commit: m.local?.commit ?? null, local: true } : { commit: m?.commit ?? null };
    const yours = (fallback, expected, extra = {}) => (saved ? row('mine', expected, { ...savedMeta, ...extra }) : m ? row('unsaved', expected, { state: m.state, ...extra }) : row(fallback, expected, extra));
    if (r.status === 'skipped') { row('expected_skip', null, { reason: r.reason }); continue; }
    if (actual === null && Array.isArray(state.disabled_skills) && state.disabled_skills.includes(name)) { row('expected_skip', null, { reason: 'disabled via gskills skills off' }); continue; }
    if (actual === null && state.follow_overrides?.[name]) { row('expected_skip', null, { reason: 'set aside for Codex, where the followed source ' + state.follow_overrides[name].source + ' replaces it' }); continue; }
    const copy = plugin && !r.left_out?.includes('claude-code') ? path.join(plugin, name) : null;
    if (actual === null) {
      const loadedThere = copy !== null && installedDigest(copy) !== null;
      row(r.status === 'own' && !loadedThere ? 'removed' : 'missing', r.installed_digest, loadedThere ? { where: dir } : {});
      continue;
    }
    if (r.status === 'kept' && !fs.existsSync(path.join(dir, 'SKILL.md'))) { row('missing', r.installed_digest, { where: path.join(dir, 'SKILL.md') }); continue; }
    const loaded = copy ? installedDigest(copy) : actual;
    const shipped = release.get(name)?.distribution_digest;
    if (actual !== r.installed_digest && !m && shipped && actual === shipped && loaded === actual) { row('ok', shipped, { back_to_release: true }); continue; }
    if (actual !== r.installed_digest && !(saved && loaded !== actual)) { yours('changed', r.installed_digest); continue; }
    if (copy) {
      if (loaded !== actual) {
        if (loaded !== null && m && !saved) { rows.push({ name, outcome: 'unsaved', code: SKILL_CODES.unsaved, expected: actual, actual: loaded, where: copy, state: m.state }); continue; }
        rows.push({ name, outcome: loaded === null ? 'missing' : 'changed', code: SKILL_CODES[loaded === null ? 'missing' : 'changed'], expected: actual, actual: loaded, where: copy });
        continue;
      }
    }
    if (r.status === 'kept' || r.status === 'own') {
      const want = release.get(name)?.distribution_digest ?? null;
      if (saved) row('mine', want, savedMeta);
      else row(r.status === 'own' ? 'unsaved' : 'edit_retained', want);
      continue;
    }
    let want = release.get(name)?.distribution_digest;
    if (want && loaded_as) {
      const app = path.join(paths.app, 'skills', name);
      try { if (shippedCopy(app, name, want) === app) want = renamedDigest(app, loaded_as); } catch {}
    }
    if (!want || r.installed_digest !== want) { row('mismatch', want ?? null); continue; }
    row('ok', want, r.left_out ? { left_out: r.left_out } : {});
  }
  let folders = [];
  try { folders = fs.readdirSync(paths.skills, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'conventions').map((e) => e.name); } catch {}
  let pluginFolders = [];
  if (plugin) {
    try { pluginFolders = fs.readdirSync(plugin, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'conventions').map((e) => e.name); } catch {}
  }
  for (const name of [...new Set([...folders, ...pluginFolders])].sort()) {
    if (name in (receipt.skills ?? {})) continue;
    const dir = path.join(paths.skills, name);
    const actual = installedDigest(dir);
    const copy = plugin ? path.join(plugin, name) : null;
    const loaded = copy ? installedDigest(copy) : actual;
    const m = own.skills.get(name);
    const localCommit = m?.['local']?.commit ?? m?.local_commit ?? null;
    const keptLocal = m?.state === 'local';
    if (actual === null) {
      if (m) rows.push({ name, outcome: 'missing', code: SKILL_CODES.missing, expected: loaded, actual: null, where: dir, own: true });
      else rows.push({ name, outcome: 'unknown', code: SKILL_CODES.unknown, expected: null, actual: loaded, where: copy });
      continue;
    }
    if (m?.state === 'saved' || keptLocal) {
      if (copy && loaded !== actual) {
        rows.push({ name, outcome: loaded === null ? 'missing' : 'changed', code: SKILL_CODES[loaded === null ? 'missing' : 'changed'], expected: actual, actual: loaded, where: copy, own: true });
        continue;
      }
      rows.push({
        name,
        outcome: 'mine',
        code: SKILL_CODES.mine,
        expected: null,
        actual,
        own: true,
        ...(keptLocal ? { commit: localCommit, local: true } : { commit: m.commit ?? null }),
      });
    } else if (m && (m.commit || localCommit)) {
      rows.push({ name, outcome: 'unsaved', code: SKILL_CODES.unsaved, expected: null, actual, own: true, state: m.state });
    } else {
      rows.push({ name, outcome: 'unknown', code: SKILL_CODES.unknown, expected: null, actual });
    }
  }
  const counts = Object.fromEntries(['ok', 'expected_skip', 'edit_retained', 'mine', 'removed', 'unsaved', 'changed', 'missing', 'mismatch', 'unknown'].map((k) => [k, rows.filter((x) => x.outcome === k).length]));
  const bad = rows.filter((x) => FAILING.includes(x.outcome));
  const unsaved = bad.filter((x) => x.outcome === 'unsaved').map((x) => x.name);
  const guard = guardDoctor(paths, state, receipt, manifest, env);
  const pluginHosts = {};
  for (const h of PLUGIN_HOST_IDS) {
    if (h in (state.harnesses ?? {}) || h in (receipt.harnesses ?? {})) {
      pluginHosts[h] = doctorPluginHost(h, paths, state, env);
    }
  }
  const hermesHealth = state.harnesses?.hermes ? inspectHermesHealth(paths, state, env) : null;
  const grokBotHealth = state.harnesses?.['grok-bot'] ? inspectGrokBotHealth(paths, state, env) : null;
  const codexGuardLive = state.harnesses?.codex ? guardStatus(paths, state, { tableDir: paths.app }).harnesses.codex : null;
  const codexHealth = state.harnesses?.codex ? inspectCodexStatus(paths, state, env, { guard: codexGuardLive }) : null;
  const bunRuntime = resolveBunRuntime(paths, env);
  const gbrainBin = hasLocalGbrain(state) ? findGbrain(paths, env) : null;
  const gbrainProbe = gbrainBin ? probeGbrain(gbrainBin, paths, env) : null;
  const runtimeHealth = {
    install_profile: normalizeInstallProfile(state),
    standalone_explicit: Boolean(state.standalone_explicit),
    bun: {
      selected: bunRuntime.selected ? { path: bunRuntime.selected.path, version: bunRuntime.selected.version, source: bunRuntime.selected.source } : null,
      candidates: bunRuntime.candidates.map((c) => ({ source: c.source, path: c.path, version: c.version, ok: c.ok, exit_code: c.exit_code })),
      shadowed_by_older_path: bunRuntime.shadowed_by_older_path,
      ...(bunNotice(bunRuntime) ? { notice: bunNotice(bunRuntime) } : {}),
    },
    ...(gbrainProbe ? {
      gbrain: {
        bin: gbrainProbe.bin,
        ok: gbrainProbe.ok,
        version: gbrainProbe.version,
        runtime_error: gbrainProbe.runtime_error,
        fallback_used: gbrainProbe.fallback_used,
        selected_bun: gbrainProbe.selected_bun ? { path: gbrainProbe.selected_bun.path, version: gbrainProbe.selected_bun.version, source: gbrainProbe.selected_bun.source } : null,
        initial_failure: gbrainProbe.initial_failure ? { exit_code: gbrainProbe.initial_failure.exit_code, stderr: gbrainProbe.initial_failure.stderr, reason: gbrainProbe.initial_failure.reason, bun: gbrainProbe.initial_failure.bun } : null,
        final_failure: gbrainProbe.final_failure ? { exit_code: gbrainProbe.final_failure.exit_code, stderr: gbrainProbe.final_failure.stderr, reason: gbrainProbe.final_failure.reason, bun: gbrainProbe.final_failure.bun } : null,
      },
    } : {}),
  };
  let composeHealth = { warnings: [], composable_skills: 0 };
  try {
    composeHealth = checkCompose(paths, state, { appDir: paths.app, env });
  } catch (err) {
    composeHealth = {
      warnings: [{ code: 'GSKILLS_COMPOSE_CHECK_FAILED', message: 'Composition check could not run: ' + (err?.message ?? String(err)), fix: 'Check permissions on installed SKILL.md files and config.json.' }],
      composable_skills: 0,
    };
  }
  const composeExtra = composeHealth.warnings.length || composeHealth.composable_skills ? { compose: composeHealth } : {};
  const resolverIndexes = inspectResolverIndexes(paths, state, env);
  const resolverHealth = inspectResolverOnlyHealth(paths, state, env, resolverIndexes);
  const migrationOffers = legacyMigrationOffers(state, paths);
  const applicabilityStatus = inspectApplicabilityLayerHealth(paths, state, env);
  const resolverExtra = {
    ...(resolverIndexes.length ? { resolver_indexes: resolverIndexes } : {}),
    ...(Object.keys(resolverHealth).length ? { resolver_health: resolverHealth } : {}),
    ...(migrationOffers.length ? { migration_offers: migrationOffers } : {}),
    ...(applicabilityStatus ? { applicability: applicabilityStatus } : {}),
  };
  if (applicabilityStatus?.invalid) {
    return {
      schema_version: 1,
      status: 'error',
      exit: 2,
      code: 'GSKILLS_RESOLVER_CONFIG_INVALID',
      side_effects: 'none',
      retries_safe: 0,
      message: applicabilityStatus.message,
      fix: applicabilityStatus.fix,
      docs: DOCS_OF('GSKILLS_RESOLVER_CONFIG_INVALID'),
      ...info,
      counts,
      skills: rows,
      mine: own.health,
      guard,
      runtime: runtimeHealth,
      ...composeExtra,
      ...resolverExtra,
    };
  }
  const remoteHealth = isRemoteProfile(state) ? (() => {
    const res = resolveGbrainBin({ state, env, bunBin: paths.bunBin });
    return {
      status: res.ok ? (state.remote_probe === 'verified' ? 'ok' : 'unverified') : 'broken',
      transport: state.remote_transport ?? null,
      gbrain_bin: state.gbrain_bin ?? null,
      gbrain_root: state.gbrain_root ?? null,
      probe: state.remote_probe ?? 'unverified',
      capabilities_status: state.remote_capabilities?.capabilities_status ?? null,
      ...(res.ok ? {} : { code: res.code, message: res.reason, fix: res.fix }),
    };
  })() : null;
  const remoteExtra = remoteHealth ? { remote: remoteHealth } : {};
  const ingestionTools = probeIngestionTools({ env, cache: false });
  const hostProblems = Object.values(pluginHosts).filter((p) => p && (p.status === 'mismatch' || p.status === 'failed'));
  const unverifiedHosts = Object.values(pluginHosts).filter((p) => p && p.status === 'unverified');
  const resolverHealthProblems = Object.values(resolverHealth).flatMap((rh) => rh?.problems ?? []);
  const resolverProblems = [
    ...resolverIndexes.filter((x) => x.owner === 'gskills' && x.active !== false && (x.status === 'incompatible_ranker' || x.status === 'corrupt')),
    ...resolverHealthProblems,
  ];
  if (!bad.length && guard.problems.length) {
    return { schema_version: 1, status: 'mismatch', code: 'GSKILLS_DOCTOR_GUARD', message: 'Every installed skill matches, but the guard does not: ' + guard.problems.map((p) => p.message).join(' '), fix: 'Nothing was changed. ' + [...new Set(guard.problems.map((p) => p.fix))].join(' '), docs: DOCS_OF('GSKILLS_DOCTOR_GUARD'), ...info, counts, skills: rows, mine: own.health, guard, runtime: runtimeHealth, ingestion_tools: ingestionTools, ...(Object.keys(pluginHosts).length ? { plugin_hosts: pluginHosts } : {}), ...(codexHealth ? { codex: codexHealth } : {}), ...(hermesHealth ? { hermes: hermesHealth } : {}), ...(grokBotHealth ? { grok_bot: grokBotHealth } : {}), ...composeExtra, ...resolverExtra, ...remoteExtra };
  }
  if (!bad.length && hostProblems.length) {
    return {
      schema_version: 1,
      status: 'mismatch',
      code: 'GSKILLS_DOCTOR_MISMATCH',
      message: 'Every skill in ' + paths.skills + ' matches, but plugin host verification failed: ' + hostProblems.map((p) => p.harness + ': ' + p.message).join(' '),
      fix: 'Nothing was changed. ' + [...new Set(hostProblems.map((p) => p.fix).filter(Boolean))].join(' '),
      docs: DOCS_OF('GSKILLS_DOCTOR_MISMATCH'),
      ...info,
      counts,
      skills: rows,
      mine: own.health,
      guard,
      ingestion_tools: ingestionTools,
      plugin_hosts: pluginHosts,
      ...(hermesHealth ? { hermes: hermesHealth } : {}),
      ...(grokBotHealth ? { grok_bot: grokBotHealth } : {}),
      ...composeExtra,
      ...resolverExtra,
      ...remoteExtra,
    };
  }
  if (!bad.length && unverifiedHosts.length) {
    const primaryCode = unverifiedHosts[0].code ?? 'GSKILLS_PLUGIN_INSTALL_FAILED';
    return {
      schema_version: 1,
      status: 'error',
      code: primaryCode,
      message: 'Every skill in ' + paths.skills + ' matches, but plugin host verification could not finish: ' + unverifiedHosts.map((p) => p.harness + ': ' + p.message).join(' '),
      fix: 'Nothing was changed. ' + [...new Set(unverifiedHosts.map((p) => p.fix).filter(Boolean))].join(' '),
      docs: DOCS_OF(primaryCode),
      ...info,
      counts,
      skills: rows,
      mine: own.health,
      guard,
      ingestion_tools: ingestionTools,
      plugin_hosts: pluginHosts,
      ...(hermesHealth ? { hermes: hermesHealth } : {}),
      ...(grokBotHealth ? { grok_bot: grokBotHealth } : {}),
      ...composeExtra,
      ...resolverExtra,
      ...remoteExtra,
    };
  }
  if (!bad.length && hermesHealth && hermesHealth.status === 'mismatch') {
    const primaryCode = hermesHealth.problems[0]?.code ?? 'GSKILLS_DOCTOR_MISMATCH';
    return {
      schema_version: 1,
      status: 'mismatch',
      code: primaryCode,
      message: 'Every installed skill matches, but Hermes Agent configuration has issues: ' + hermesHealth.problems.map((p) => p.message).join(' '),
      fix: 'Nothing was changed. ' + [...new Set(hermesHealth.problems.map((p) => p.fix).filter(Boolean))].join(' '),
      docs: DOCS_OF(primaryCode),
      ...info,
      counts,
      skills: rows,
      mine: own.health,
      guard,
      ingestion_tools: ingestionTools,
      ...(Object.keys(pluginHosts).length ? { plugin_hosts: pluginHosts } : {}),
      hermes: hermesHealth,
      ...(grokBotHealth ? { grok_bot: grokBotHealth } : {}),
      ...composeExtra,
      ...resolverExtra,
      ...remoteExtra,
    };
  }
  if (!bad.length && grokBotHealth && grokBotHealth.status === 'mismatch') {
    const primaryCode = grokBotHealth.problems[0]?.code ?? 'GSKILLS_DOCTOR_GROK_BOT';
    return {
      schema_version: 1,
      status: 'mismatch',
      code: primaryCode,
      message: 'Every installed skill matches, but Grok Bot workflows have issues: ' + grokBotHealth.problems.map((p) => p.message).join(' '),
      fix: 'Nothing was changed. ' + [...new Set(grokBotHealth.problems.map((p) => p.fix).filter(Boolean))].join(' '),
      docs: DOCS_OF(primaryCode),
      ...info,
      counts,
      skills: rows,
      mine: own.health,
      guard,
      runtime: runtimeHealth,
      ingestion_tools: ingestionTools,
      ...(Object.keys(pluginHosts).length ? { plugin_hosts: pluginHosts } : {}),
      ...(codexHealth ? { codex: codexHealth } : {}),
      ...(hermesHealth ? { hermes: hermesHealth } : {}),
      grok_bot: grokBotHealth,
      ...composeExtra,
      ...resolverExtra,
      ...remoteExtra,
    };
  }
  if (!bad.length && resolverProblems.length) {
    const primaryCode = resolverProblems[0].code ?? 'GSKILLS_INDEX_INCOMPATIBLE';
    return {
      schema_version: 1,
      status: 'mismatch',
      code: primaryCode,
      message: 'Every installed skill matches, but resolver index verification failed: ' + resolverProblems.map((p) => p.message).join(' '),
      fix: 'Nothing was changed. ' + [...new Set(resolverProblems.map((p) => p.fix).filter(Boolean))].join(' '),
      docs: DOCS_OF(primaryCode),
      ...info,
      counts,
      skills: rows,
      mine: own.health,
      guard,
      ingestion_tools: ingestionTools,
      ...(Object.keys(pluginHosts).length ? { plugin_hosts: pluginHosts } : {}),
      ...(hermesHealth ? { hermes: hermesHealth } : {}),
      ...(grokBotHealth ? { grok_bot: grokBotHealth } : {}),
      ...composeExtra,
      ...resolverExtra,
      ...remoteExtra,
    };
  }
  if (!bad.length && remoteHealth?.status === 'broken') {
    const primaryCode = remoteHealth.code ?? 'GSKILLS_REMOTE_LAUNCHER_BROKEN';
    return {
      schema_version: 1,
      status: 'mismatch',
      code: primaryCode,
      message: 'Every installed skill matches, but the remote GBrain launcher binding is broken: ' + (remoteHealth.message ?? 'launcher unavailable.'),
      fix: 'Nothing was changed. ' + (remoteHealth.fix ?? 'Re-link with gskills link-brain --gbrain-bin <launcher>.'),
      docs: DOCS_OF(primaryCode),
      ...info,
      counts,
      skills: rows,
      mine: own.health,
      guard,
      runtime: runtimeHealth,
      ingestion_tools: ingestionTools,
      ...(Object.keys(pluginHosts).length ? { plugin_hosts: pluginHosts } : {}),
      ...(codexHealth ? { codex: codexHealth } : {}),
      ...(hermesHealth ? { hermes: hermesHealth } : {}),
      ...(grokBotHealth ? { grok_bot: grokBotHealth } : {}),
      ...composeExtra,
      ...resolverExtra,
      ...remoteExtra,
    };
  }
  const lessonsHealth = inspectLessonHealth(paths.gskills, { env });
  const lessonsExtra = lessonsHealth.configured ? { lessons: lessonsHealth } : {};
  const lessonErrors = lessonsHealth.configured
    ? (lessonsHealth.problems ?? []).filter((p) => p.severity === 'error')
    : [];
  if (!bad.length && lessonErrors.length) {
    const primary = lessonErrors[0];
    const primaryCode = primary.code ?? 'GSKILLS_REVOCATION_STORE_INVALID';
    return {
      schema_version: 1,
      status: 'mismatch',
      code: primaryCode,
      message: 'Every installed skill matches, but the scoped lessons trust state failed verification: ' + primary.message,
      fix: 'Nothing was changed. ' + (primary.fix ?? 'Run "gskills lesson status" to inspect scoped lessons health.'),
      docs: DOCS_OF(primaryCode),
      ...info,
      counts,
      skills: rows,
      mine: own.health,
      guard,
      runtime: runtimeHealth,
      ingestion_tools: ingestionTools,
      ...(Object.keys(pluginHosts).length ? { plugin_hosts: pluginHosts } : {}),
      ...(codexHealth ? { codex: codexHealth } : {}),
      ...(hermesHealth ? { hermes: hermesHealth } : {}),
      ...(grokBotHealth ? { grok_bot: grokBotHealth } : {}),
      ...composeExtra,
      ...resolverExtra,
      ...remoteExtra,
      ...lessonsExtra,
    };
  }
  return {
    schema_version: 1,
    status: bad.length ? 'mismatch' : 'ok',
    code: bad.length ? 'GSKILLS_DOCTOR_MISMATCH' : null,
    message: bad.length ? bad.length + ' installed skill' + (bad.length > 1 ? 's do' : ' does') + ' not match the receipt or the release: ' + bad.map((x) => x.name).join(', ') + '.' + (guard.problems.length ? ' The guard does not match either: ' + guard.problems.map((p) => p.message).join(' ') : '') : 'Every installed skill matches the receipt and the release it came from.',
    fix: bad.length ? 'Nothing was changed. ' + (unsaved.length ? 'Keep your edits in your history with: gskills mine save ' + unsaved.join(' ') + '   (gskills mine status says why one cannot be saved). ' : 'A skill you edited on purpose is fine: upgrades keep it. ') + 'To put back the release copy of one skill, move its folder out of ' + paths.skills + ' and run install.mjs again from the same checkout.' : null,
    docs: bad.length ? DOCS_OF('GSKILLS_DOCTOR_MISMATCH') : null,
    ...info,
    counts,
    skills: rows,
    mine: own.health,
    guard,
    runtime: runtimeHealth,
    ingestion_tools: ingestionTools,
    ...(Object.keys(pluginHosts).length ? { plugin_hosts: pluginHosts } : {}),
    ...(codexHealth ? { codex: codexHealth } : {}),
    ...(hermesHealth ? { hermes: hermesHealth } : {}),
    ...(grokBotHealth ? { grok_bot: grokBotHealth } : {}),
    ...composeExtra,
    ...resolverExtra,
    ...remoteExtra,
    ...lessonsExtra,
  };
}

const APPLICABILITY_DOCS_ANCHOR = 'docs/skill-resolver.md#applicability-layer';

function inspectApplicabilityLayerHealth(paths, state, env = process.env) {
  if (!state || typeof state !== 'object') return null;
  const rt = resolverRuntime(paths, state, env);
  const cfgPath = rt.paths.configFile;
  const cfgDoc = fs.existsSync(cfgPath) ? readJson(cfgPath, null) : null;
  const resolverSection = cfgDoc && typeof cfgDoc === 'object' && !Array.isArray(cfgDoc)
    ? cfgDoc?.skills?.resolver
    : null;
  const checkVal = (raw, source) => {
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'string') {
      const norm = raw.trim().toLowerCase();
      if (norm === 'on' || norm === 'off') return { mode: norm };
    }
    return {
      invalid: true,
      message: 'Invalid applicability_layer value from ' + source + ' (expected "on" or "off", got ' + JSON.stringify(raw) + ').',
      fix: source.startsWith('env:')
        ? 'Unset ' + source.slice(4) + ' or set it to "on" or "off".'
        : 'Set skills.resolver.applicability_layer to "on" or "off" in ' + cfgPath + '.',
      docs: APPLICABILITY_DOCS_ANCHOR,
    };
  };
  let mode = 'on';
  if (resolverSection && typeof resolverSection === 'object' && !Array.isArray(resolverSection)) {
    const top = checkVal(resolverSection.applicability_layer, cfgPath + ':skills.resolver.applicability_layer');
    if (top?.invalid) return top;
    if (top?.mode) mode = top.mode;
    if (resolverSection.per_harness && typeof resolverSection.per_harness === 'object' && !Array.isArray(resolverSection.per_harness)) {
      for (const [h, hCfg] of Object.entries(resolverSection.per_harness)) {
        if (!hCfg || typeof hCfg !== 'object' || Array.isArray(hCfg)) continue;
        const per = checkVal(hCfg.applicability_layer, cfgPath + ':skills.resolver.per_harness.' + h + '.applicability_layer');
        if (per?.invalid) return per;
      }
    }
  }
  const envRaw = env?.GSKILLS_APPLICABILITY_LAYER?.trim()
    ? { val: env.GSKILLS_APPLICABILITY_LAYER, name: 'GSKILLS_APPLICABILITY_LAYER' }
    : env?.GBRAIN_APPLICABILITY_LAYER?.trim()
      ? { val: env.GBRAIN_APPLICABILITY_LAYER, name: 'GBRAIN_APPLICABILITY_LAYER' }
      : null;
  if (envRaw) {
    const ev = checkVal(envRaw.val, 'env:' + envRaw.name);
    if (ev?.invalid) return ev;
    if (ev?.mode) mode = ev.mode;
  }
  const hasStandaloneOrResolverOnly = usesLocalResolver(state)
    || Object.values(state.harnesses ?? {}).some((h) => Boolean(h?.resolver_only));
  const delegatedToGbrain = hasLocalGbrain(state) && !hasStandaloneOrResolverOnly;
  return {
    applicability_layer: mode,
    active: delegatedToGbrain ? false : mode === 'on',
    reason: delegatedToGbrain ? 'delegated_to_gbrain' : (mode === 'on' ? 'active' : 'disabled'),
    docs: APPLICABILITY_DOCS_ANCHOR,
  };
}

export function inspectResolverIndexes(paths, state, env) {
  const out = [];
  if (!state || typeof state !== 'object') return out;
  const localRoot = path.resolve(gskillsStateRoot(env, paths.home));
  const rootEntries = new Map();
  const ensureRoot = (harness) => {
    try {
      const rt = resolverRuntime(paths, state, env, harness);
      const sr = rt?.paths?.stateRoot;
      if (!sr) return null;
      const key = path.resolve(sr);
      if (!rootEntries.has(key)) {
        rootEntries.set(key, { stateRoot: sr, isLocalGskills: key === localRoot, activeNames: new Set(), expectedStandalone: new Set(), projectPrefixes: [] });
      }
      return rootEntries.get(key);
    } catch { return null; }
  };
  ensureRoot(null);
  const localProfile = usesLocalResolver(state);
  for (const [h, rec] of Object.entries(state.harnesses ?? {})) {
    if (!rec) continue;
    const entry = ensureRoot(h);
    if (!entry) continue;
    const primaryCatalog = (typeof rec.catalog === 'string' && rec.catalog) ? rec.catalog : catalogFor(h, state);
    if (primaryCatalog) entry.activeNames.add(primaryCatalog);
    if (h === 'claude-code') {
      entry.activeNames.add('claude-code-user');
      if (!rec.resolver_only) entry.activeNames.add('claude-code-plugins');
      if (!entry.projectPrefixes.includes('claude-code-project-')) entry.projectPrefixes.push('claude-code-project-');
    } else if (h === 'codex') {
      entry.activeNames.add('codex-user');
      if (!entry.projectPrefixes.includes('codex-project-')) entry.projectPrefixes.push('codex-project-');
    } else if (h === 'hermes') {
      entry.activeNames.add('hermes-user');
    } else if (h === 'gemini') {
      entry.activeNames.add('gemini-user');
    } else if (h === 'muse' && rec.resolver_only) {
      entry.activeNames.add('muse-user');
    } else if (h === 'openclaw' && rec.resolver_only) {
      entry.activeNames.add('openclaw-user');
    } else if (h === 'pi') {
      entry.activeNames.add('gskills-pi-user');
    }
    const expectsLocalCatalog = primaryCatalog && rec.status !== 'failed' && (
      (localProfile && entry.isLocalGskills)
      || (Boolean(rec.resolver_only) && entry.isLocalGskills)
      || ((h === 'gemini' || h === 'pi') && entry.isLocalGskills)
      || (!localProfile && h === 'hermes' && rec.gbrain_coexistence === 'gbrain-fallback' && entry.isLocalGskills)
    );
    if (expectsLocalCatalog) entry.expectedStandalone.add(primaryCatalog);
  }
  const supported = [...SUPPORTED_READ_RANKER_VERSIONS];
  const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

  for (const { stateRoot, isLocalGskills, activeNames, expectedStandalone, projectPrefixes } of rootEntries.values()) {
    const idxRoot = path.join(stateRoot, 'skill-index');
    const nameSet = new Set(expectedStandalone);
    try { for (const n of listCatalogs(stateRoot)) nameSet.add(n); } catch {}
    try {
      for (const ent of fs.readdirSync(idxRoot, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name === 'logs' || ent.name === 'sessions') continue;
        const dir = path.join(idxRoot, ent.name);
        if (fs.existsSync(path.join(dir, 'receipt.json')) || fs.existsSync(path.join(dir, 'index.bin'))) {
          nameSet.add(ent.name);
        }
      }
    } catch {}
    const names = [...nameSet].sort();
    const isCatalogActive = (name, rec) => {
      if (activeNames.has(name) || expectedStandalone.has(name)) return true;
      if (projectPrefixes.some((p) => name.startsWith(p))) {
        const dirs = Array.isArray(rec?.catalog?.source?.dirs) ? rec.catalog.source.dirs : [];
        return dirs.length > 0 && dirs.some((d) => typeof d === 'string' && fs.existsSync(d));
      }
      return false;
    };

    for (const name of names) {
      const catDir = path.join(idxRoot, name);
      const receiptPath = path.join(catDir, 'receipt.json');
      const indexPath = path.join(catDir, 'index.bin');
      const hasIndex = fs.existsSync(indexPath);
      const defaultOwned = localProfile || isLocalGskills;
      const defaultCmd = (owned) => (owned ? 'gskills' : 'gbrain') + ' skills index build --catalog ' + shellQuote(name);
      const isHermesDefault = defaultOwned && name === 'hermes-user' && state.harnesses?.hermes;
      const defaultFixNote = isHermesDefault ? ' (or gskills install --resolver-only for standalone Hermes)' : '';

      let rec = null;
      let receiptCorrupt = false;
      try {
        rec = readJson(receiptPath, null);
      } catch {
        receiptCorrupt = true;
      }
      if (receiptCorrupt || (rec === null && hasIndex)) {
        const active = isCatalogActive(name, null);
        out.push({
          catalog: name,
          active,
          owner: defaultOwned ? 'gskills' : 'gbrain',
          status: 'corrupt',
          code: 'GSKILLS_INDEX_CORRUPT',
          message: 'Catalog "' + name + '" has a missing or damaged receipt.json.',
          fix: defaultCmd(defaultOwned) + defaultFixNote,
        });
        continue;
      }
      if (rec === null && !hasIndex) {
        if (expectedStandalone.has(name)) {
          out.push({
            catalog: name,
            active: true,
            owner: 'gskills',
            status: 'corrupt',
            code: 'GSKILLS_INDEX_CORRUPT',
            message: 'Configured standalone catalog "' + name + '" is missing its index and receipt.',
            fix: defaultCmd(true) + defaultFixNote,
          });
        }
        continue;
      }
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
        const active = isCatalogActive(name, null);
        out.push({
          catalog: name,
          active,
          owner: defaultOwned ? 'gskills' : 'gbrain',
          status: 'corrupt',
          code: 'GSKILLS_INDEX_CORRUPT',
          message: 'Catalog "' + name + '" has a damaged receipt.json.',
          fix: defaultCmd(defaultOwned) + defaultFixNote,
        });
        continue;
      }
      const active = isCatalogActive(name, rec);

      const argv = Array.isArray(rec.build?.rebuild_argv) && rec.build.rebuild_argv.length
        ? rec.build.rebuild_argv.map(String)
        : null;
      const prefix = argv?.[0] ?? null;
      const ownedByGskills = prefix === 'gskills' || (defaultOwned && prefix !== 'gbrain');
      const rebuildCmd = argv ? argv.map(shellQuote).join(' ') : defaultCmd(ownedByGskills);
      const isHermesStandalone = ownedByGskills && name === 'hermes-user' && state.harnesses?.hermes;
      const fixNote = isHermesStandalone ? ' (or gskills install --resolver-only for standalone Hermes)' : '';

      if (!hasIndex) {
        out.push({
          catalog: name,
          active,
          owner: ownedByGskills ? 'gskills' : 'gbrain',
          status: 'corrupt',
          code: 'GSKILLS_INDEX_CORRUPT',
          message: 'Catalog "' + name + '" has receipt.json without index.bin.',
          fix: ownedByGskills ? rebuildCmd + fixNote : rebuildCmd,
        });
        continue;
      }

      if (rec.schema_version !== 1 || rec.ranker?.id !== RANKER_ID) {
        const why = rec.schema_version !== 1
          ? 'unsupported receipt schema_version=' + String(rec.schema_version) + ' (expected 1)'
          : 'unsupported ranker.id="' + String(rec.ranker?.id) + '" (expected "' + RANKER_ID + '")';
        out.push({
          catalog: name,
          active,
          owner: ownedByGskills ? 'gskills' : 'gbrain',
          status: ownedByGskills ? 'incompatible_ranker' : 'linked_incompatible',
          code: 'GSKILLS_INDEX_INCOMPATIBLE',
          ...(typeof rec.ranker?.version === 'number' ? { found_version: rec.ranker.version } : {}),
          supported_versions: supported,
          message: 'Catalog "' + name + '" receipt has ' + why + '.',
          fix: ownedByGskills ? rebuildCmd + fixNote : rebuildCmd,
        });
        continue;
      }

      const foundVersion = typeof rec.ranker?.version === 'number' ? rec.ranker.version : null;
      if (foundVersion === null) {
        out.push({
          catalog: name,
          active,
          owner: ownedByGskills ? 'gskills' : 'gbrain',
          status: 'corrupt',
          code: 'GSKILLS_INDEX_CORRUPT',
          message: 'Catalog "' + name + '" receipt is missing a valid ranker version.',
          fix: ownedByGskills ? rebuildCmd + fixNote : rebuildCmd,
        });
        continue;
      }
      if (!supported.includes(foundVersion)) {
        out.push({
          catalog: name,
          active,
          owner: ownedByGskills ? 'gskills' : 'gbrain',
          status: ownedByGskills ? 'incompatible_ranker' : 'linked_incompatible',
          code: 'GSKILLS_INDEX_INCOMPATIBLE',
          found_version: foundVersion,
          supported_versions: supported,
          message: ownedByGskills
            ? 'Catalog "' + name + '" uses unsupported ranker v' + foundVersion + ' (supported: ' + supported.join(', ') + ').'
            : 'Linked GBrain catalog "' + name + '" uses ranker v' + foundVersion + ' (managed by GBrain; upgrade GBrain to v3/v4 to inspect directly with gskills).',
          fix: ownedByGskills ? rebuildCmd + fixNote : rebuildCmd,
        });
        continue;
      }

      const expectedHash = typeof rec.index?.index_hash === 'string' && SHA256_HEX_RE.test(rec.index.index_hash)
        ? rec.index.index_hash.toLowerCase()
        : null;
      if (!expectedHash) {
        out.push({
          catalog: name,
          active,
          owner: ownedByGskills ? 'gskills' : 'gbrain',
          status: 'corrupt',
          code: 'GSKILLS_INDEX_CORRUPT',
          message: 'Catalog "' + name + '" receipt.json is missing a valid index.index_hash checksum.',
          fix: ownedByGskills ? rebuildCmd + fixNote : rebuildCmd,
        });
        continue;
      }

      let reader = null;
      try {
        reader = IndexReader.open(indexPath, argv ?? undefined, ownedByGskills ? ['gskills'] : ['gbrain'], undefined, name);
        if (reader.header.ranker.version !== foundVersion) {
          out.push({
            catalog: name,
            active,
            owner: ownedByGskills ? 'gskills' : 'gbrain',
            status: 'corrupt',
            code: 'GSKILLS_INDEX_CORRUPT',
            message: 'Catalog "' + name + '" index.bin ranker v' + reader.header.ranker.version + ' does not match receipt.json ranker v' + foundVersion + '.',
            fix: ownedByGskills ? rebuildCmd + fixNote : rebuildCmd,
          });
          continue;
        }
        const digest = reader.fileDigest();
        if (typeof rec.index?.size !== 'number' || !Number.isInteger(rec.index.size) || rec.index.size !== digest.size) {
          out.push({
            catalog: name,
            active,
            owner: ownedByGskills ? 'gskills' : 'gbrain',
            status: 'corrupt',
            code: 'GSKILLS_INDEX_CORRUPT',
            message: 'Catalog "' + name + '" index.bin size (' + digest.size + ') does not match receipt.json index.size (' + String(rec.index?.size) + ').',
            fix: ownedByGskills ? rebuildCmd + fixNote : rebuildCmd,
          });
          continue;
        }
        if (digest.sha256 !== expectedHash) {
          out.push({
            catalog: name,
            active,
            owner: ownedByGskills ? 'gskills' : 'gbrain',
            status: 'corrupt',
            code: 'GSKILLS_INDEX_CORRUPT',
            message: 'Catalog "' + name + '" index.bin checksum does not match receipt.json.',
            fix: ownedByGskills ? rebuildCmd + fixNote : rebuildCmd,
          });
          continue;
        }
      } catch (err) {
        const isCorrupt = err?.context?.reason !== 'unsupported_version';
        out.push({
          catalog: name,
          active,
          owner: ownedByGskills ? 'gskills' : 'gbrain',
          status: isCorrupt ? 'corrupt' : (ownedByGskills ? 'incompatible_ranker' : 'linked_incompatible'),
          code: isCorrupt ? 'GSKILLS_INDEX_CORRUPT' : 'GSKILLS_INDEX_INCOMPATIBLE',
          ...(err?.context?.found_version !== undefined ? { found_version: err.context.found_version } : {}),
          supported_versions: supported,
          message: err?.message || ('Catalog "' + name + '" index.bin failed verification.'),
          fix: ownedByGskills ? rebuildCmd + fixNote : rebuildCmd,
        });
        continue;
      } finally {
        try { reader?.close(); } catch {}
      }

      if (rec.catalog?.applicability !== undefined) {
        try {
          openAndVerifyApplicabilitySidecar(
            path.join(catDir, APPLICABILITY_SIDECAR_FILE),
            rec.catalog.applicability,
            String(rec.catalog?.catalog_hash ?? ''),
            { catalog: name },
          );
        } catch (err) {
          out.push({
            catalog: name,
            active,
            owner: ownedByGskills ? 'gskills' : 'gbrain',
            status: 'corrupt',
            code: 'GSKILLS_INDEX_CORRUPT',
            message: err?.message || ('Catalog "' + name + '" skills-applicability.json failed digest verification.'),
            fix: ownedByGskills ? rebuildCmd + fixNote : rebuildCmd,
          });
          continue;
        }
      } else if (ownedByGskills && foundVersion === RANKER_VERSION) {
        out.push({
          catalog: name,
          active,
          owner: 'gskills',
          status: 'applicability_missing',
          found_version: foundVersion,
          current_version: RANKER_VERSION,
          message: 'Standalone catalog "' + name + '" predates skills-applicability.json (sidecar will build on next rebuild).',
          fix: rebuildCmd + fixNote,
        });
        continue;
      }

      if (foundVersion === RANKER_VERSION) continue;
      out.push({
        catalog: name,
        active,
        owner: ownedByGskills ? 'gskills' : 'gbrain',
        status: ownedByGskills ? 'stale_ranker' : 'linked_compatible',
        found_version: foundVersion,
        current_version: RANKER_VERSION,
        message: ownedByGskills
          ? 'Standalone catalog "' + name + '" is built for ranker v' + foundVersion + ' (v' + RANKER_VERSION + ' available; dual-read active).'
          : 'Linked GBrain catalog "' + name + '" is built for ranker v' + foundVersion + ' (compatible via v3|v4 dual-read; managed by GBrain).',
        fix: ownedByGskills ? rebuildCmd + fixNote : rebuildCmd,
      });
    }
  }
  return out;
}

// The Codex part of the guard's doctor: no table gskills wrote, or any other,
// left under a server config.toml no longer defines (Codex would not start;
// the exact lines are named), every recorded entry still there as written,
// every tool the lock should ask for written, and Codex itself loading the
// file with gskills' lines in it.
function codexDoctor(paths, state, keys, env) {
  const problems = [];
  const file = state.guard?.entries?.codex?.file ?? paths.codexConfig;
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  const model = readModel(text);
  if (model.error) return [{ code: 'GSKILLS_GUARD_CONFIG_UNREADABLE', message: 'gskills cannot read ' + where(file, model.error) + ' as TOML, so it cannot check its Codex entries.', fix: 'Fix that line, then run gskills guard sync.' }];
  const lbl = (e) => e.server + '/' + e.tool;
  const orphan = orphans(model, keys);
  const named = [...orphan.clean.map((c) => ({ ...c.entry, lines: c.lines.map((l) => l + 1), ours: true })), ...orphan.left];
  if (named.length) problems.push({ code: 'GSKILLS_GUARD_ORPHAN', message: 'Codex will not start with ' + file + ': ' + named.map((o) => (o.ours ? 'gskills\' table for ' : 'the table for ') + lbl(o) + ' at line' + (o.lines.length > 1 ? 's ' : ' ') + o.lines.join(', ')).join('; ') + ' ' + (named.length > 1 ? 'are' : 'is') + ' under a server the file no longer defines.', fix: named.every((o) => o.ours) ? 'gskills guard sync takes out gskills\' own lines; or delete the lines named.' : 'Delete the lines named, or put back the server they belong to, then run gskills guard sync.' });
  const g = guardOf(state);
  const lockOn = coverage({ harness: 'codex', level: state.level ?? 0, mode: g.mode, table: loadTable(paths.app), version: g.harness_versions.codex ?? state.harnesses?.codex?.version }).active;
  const lost = keys.filter((e) => model.defined(e.server) && !present(model, e)).map(lbl);
  const unconfirmed = lockOn ? g.removed_unconfirmed.filter((r) => r.harness === 'codex').map(lbl) : [];
  if (lost.length || unconfirmed.length) problems.push({ code: 'GSKILLS_DOCTOR_GUARD', message: 'These approval_mode entries are gone from ' + file + ' without gskills removing them (removed, not confirmed): ' + [...new Set([...lost, ...unconfirmed])].join(', ') + '.', fix: 'gskills guard allow codex:<server>/<tool> confirms one; gskills guard reset codex:<server>/<tool> guards it again.' });
  const live = lockOn && state.harnesses?.codex ? guardStatus(paths, state, { tableDir: paths.app }).harnesses.codex : null;
  const unwritten = (live?.gaps ?? []).filter((x) => x.reason.startsWith('not written')).map((x) => x.tool);
  if (live?.state === 'reminder_only') problems.push({ code: 'GSKILLS_DOCTOR_GUARD', message: 'The guard should ask first in Codex, but gskills cannot write its entries: ' + live.reason + '.', fix: 'Fix that file, then run gskills guard sync.' });
  else if (unwritten.length) problems.push({ code: 'GSKILLS_DOCTOR_GUARD', message: 'These tools should ask first in Codex but have no approval_mode entry in ' + file + ': ' + unwritten.join(', ') + '.', fix: 'gskills guard sync writes them.' });
  if (keys.length && !named.length) {
    const v = codexLoads(text, { env, bin: which('codex', env) });
    if (v.unavailable) problems.push({ code: 'GSKILLS_GUARD_CODEX_UNAVAILABLE', message: 'gskills could not check that Codex still loads ' + file + ' with its entries: ' + v.unavailable.kind + '.', fix: 'Check that codex features list runs, then run gskills doctor again.' });
    if (v.config) {
      const ours = keys.filter((e) => present(model, e)).flatMap((e) => { const t = model.servers.get(e.server).tools.get(e.tool); return [t.approval.start + 1, ...(e.shape === 'table' ? [t.header.start + 1] : [])]; });
      const hit = v.config.line && ours.includes(v.config.line);
      problems.push({ code: 'GSKILLS_DOCTOR_GUARD', message: 'Codex does not load ' + where(file, v.config) + (hit ? '; line ' + v.config.line + ' is one gskills wrote' : '') + '.', fix: hit ? 'gskills guard off takes out gskills\' lines, or delete line ' + v.config.line + '.' : 'Fix that line; gskills doctor then checks gskills\' entries again.' });
    }
  }
  return problems;
}

// The guard's part of doctor: every ask rule gskills recorded is still in the
// settings file and well formed, every tool the lock should ask for has its
// rule there (an install whose write was refused recorded none), and the
// installed action table is the one the install recorded (the release
// manifest's file digest, else the receipt's).
function guardDoctor(paths, state, receipt, manifest, env) {
  const problems = [];
  const expected = (manifest.files ?? []).find((f) => f.path === TABLE_FILE)?.sha256 ?? receipt.guard_table ?? null;
  const file = path.join(paths.app, TABLE_FILE);
  const actual = fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null;
  if (expected && actual !== expected) problems.push({ code: 'GSKILLS_DOCTOR_GUARD', message: 'The installed action table ' + file + (actual ? ' is not the one this install recorded (expected sha256 ' + expected + ', found ' + actual + ').' : ' is missing.'), fix: 'Run install.mjs again from your gskills checkout to put it back.' });
  const rules = state.guard?.entries?.['claude-code']?.rules ?? [];
  let ask = null;
  if (rules.length) {
    try { const doc = readJson(state.guard.entries['claude-code'].file ?? paths.claudeSettings); ask = Array.isArray(doc?.permissions?.ask) ? doc.permissions.ask : []; } catch { ask = []; }
  }
  const lost = rules.filter((r) => !ask.includes(r.rule)).map((r) => r.tool);
  const malformed = rules.filter((r) => !/^mcp__\*__[A-Za-z0-9_-]+$/.test(String(r.rule))).map((r) => String(r.rule));
  const lockOn = coverage({ harness: 'claude-code', level: state.level ?? 0, mode: guardOf(state).mode, table: loadTable(paths.app), version: guardOf(state).harness_versions['claude-code'] ?? state.harnesses?.['claude-code']?.version, managedOnly: managedOnly(paths) }).active;
  const unconfirmed = lockOn ? (state.guard?.removed_unconfirmed ?? []).filter((r) => (r.harness ?? 'claude-code') === 'claude-code').map((r) => r.tool) : [];
  if (lost.length || unconfirmed.length) problems.push({ code: 'GSKILLS_DOCTOR_GUARD', message: 'These ask rules are gone from Claude Code\'s settings without gskills removing them (removed, not confirmed): ' + [...new Set([...lost, ...unconfirmed])].join(', ') + '.', fix: 'gskills guard allow <tool> confirms one; gskills guard reset <tool> guards it again, or gskills guard lock <tool> for a tool you added with lock.' });
  if (malformed.length) problems.push({ code: 'GSKILLS_DOCTOR_GUARD', message: 'These recorded ask rules are not rules gskills writes: ' + malformed.join(', ') + '.', fix: 'gskills guard sync rewrites them.' });
  const live = lockOn && state.harnesses?.['claude-code'] ? guardStatus(paths, state, { tableDir: paths.app }).harnesses['claude-code'] : null;
  const unwritten = (live?.gaps ?? []).filter((x) => x.reason.startsWith('not written')).map((x) => x.tool);
  if (live?.state === 'reminder_only') problems.push({ code: 'GSKILLS_DOCTOR_GUARD', message: 'The guard should ask first in Claude Code, but gskills cannot write its ask rules: ' + live.reason + '.', fix: 'Fix that file, then run gskills guard sync.' });
  else if (unwritten.length) problems.push({ code: 'GSKILLS_DOCTOR_GUARD', message: 'These tools should ask first in Claude Code but have no ask rule in ' + paths.claudeSettings + ': ' + unwritten.join(', ') + '.', fix: 'gskills guard sync writes them.' });
  const keys = state.guard?.entries?.codex?.keys ?? [];
  if (state.harnesses?.codex || keys.length) problems.push(...codexDoctor(paths, state, keys, env));
  return { status: problems.length ? 'mismatch' : 'ok', table: { expected, actual }, problems };
}

const DAY_MS = 86_400_000;
const LOG_READ_CAP_BYTES = 2 * 1024 * 1024;

export function legacyMigrationOffer(harness, rec, { state = null, paths = null } = {}) {
  if (!rec || rec.status === 'failed' || Boolean(rec.resolver_only)) return null;
  if (harness === 'claude-code') {
    if (state && !usesLocalResolver(state)) return null;
    if (paths && detectGbrainClaudeHooks(paths).present) return null;
    return 'Optional: switch Claude Code to 0-startup-token hooks with: install.mjs --harness claude-code --resolver-only';
  }
  if (harness === 'muse') {
    return 'Optional: switch Muse Code to 0-startup-token hooks (frees ~44.8 KB plugin catalog) with: install.mjs --harness muse --resolver-only';
  }
  return null;
}

export function legacyMigrationOffers(state, paths = null) {
  const out = [];
  for (const [h, rec] of Object.entries(state?.harnesses ?? {})) {
    const offer = legacyMigrationOffer(h, rec, { state, paths });
    if (offer) out.push({ harness: h, message: offer });
  }
  return out;
}

export function readResolverLogStats24h(stateRoot, harness, nowMs = Date.now(), { sinceMs = null } = {}) {
  const stats = {
    turns: 0,
    errors: 0,
    timeouts: 0,
    worker_recycles: 0,
    skipped_gbrain_active: 0,
    yielded_no_plugin: 0,
  };
  if (!stateRoot || !harness) return stats;
  const logsDir = path.join(stateRoot, 'skill-index', 'logs');
  const cutoff = Number.isFinite(sinceMs) ? Math.max(nowMs - DAY_MS, sinceMs) : (nowMs - DAY_MS);
  const days = [...new Set([new Date(nowMs).toISOString().slice(0, 10), new Date(cutoff).toISOString().slice(0, 10)])];
  const files = [];
  for (const d of days) {
    files.push({ file: path.join(logsDir, harness + '-' + d + '.jsonl'), filterHarness: false });
    files.push({ file: path.join(logsDir, 'lane-' + d + '.jsonl'), filterHarness: true });
  }
  for (const { file, filterHarness } of files) {
    let st;
    try { st = fs.lstatSync(file); } catch { continue; }
    if (!st.isFile() || st.isSymbolicLink() || st.size > LOG_READ_CAP_BYTES) continue;
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object') continue;
      if (filterHarness && row.harness !== harness) continue;
      const tsStr = row.ts ?? row.at ?? row.time;
      if (typeof tsStr === 'string') {
        const parsedTs = Date.parse(tsStr);
        if (Number.isFinite(parsedTs) && parsedTs < cutoff) continue;
      }
      const outcome = String(row.outcome ?? '');
      if (row.event === 'worker_recycle' || outcome === 'worker_recycle') {
        stats.worker_recycles += 1;
        continue;
      }
      if (outcome === 'skipped_gbrain_active') {
        stats.skipped_gbrain_active += 1;
        continue;
      }
      if (outcome === 'yielded_no_plugin') {
        stats.yielded_no_plugin += 1;
        continue;
      }
      stats.turns += 1;
      if (outcome === 'timeout' || outcome === 'timed_out' || row.error_code === 'skill_resolve_timeout') {
        stats.timeouts += 1;
        stats.errors += 1;
      } else if (outcome === 'error' || outcome === 'worker_error' || outcome === 'internal_error' || Boolean(row.error) || Boolean(row.error_code)) {
        stats.errors += 1;
      }
    }
  }
  return stats;
}

const HOOK_CARRIER_HARNESSES = new Set(['claude-code', 'gemini', 'muse']);

export function inspectResolverOnlyHealth(paths, state, env = process.env, resolverIndexes = null) {
  const out = {};
  if (!state?.harnesses || typeof state.harnesses !== 'object') return out;
  const idxMap = new Map((resolverIndexes ?? []).map((x) => [x.catalog, x]));
  for (const [h, rec] of Object.entries(state.harnesses)) {
    if (!rec || rec.status === 'failed') continue;
    const isResolverOnly = Boolean(rec.resolver_only) || h === 'gemini' || h === 'pi';
    if (!isResolverOnly) continue;
    const rt = resolverRuntime(paths, state, env, h);
    const stateRoot = rt.paths.stateRoot;
    const catalog = rec.catalog ?? catalogFor(h, state);
    const sinceMs = typeof rec.resolver_only_since === 'string' && Number.isFinite(Date.parse(rec.resolver_only_since))
      ? Date.parse(rec.resolver_only_since)
      : null;
    const logStats = readResolverLogStats24h(stateRoot, h, Date.now(), { sinceMs });
    const idxEntry = catalog ? idxMap.get(catalog) ?? null : null;
    const gemHealth = h === 'gemini' ? inspectGeminiHealth(paths, rec) : null;
    const piHealth = h === 'pi' ? inspectPiHealth(paths, rec) : null;
    const museInsp = h === 'muse' ? inspectMuseSettings(paths) : null;
    const hooksOk = h === 'gemini'
      ? Boolean(gemHealth?.wired)
      : (HOOK_CARRIER_HARNESSES.has(h) ? hooksWiredFor(h, paths, state, env) : true);
    const liveClaudeGbrain = h === 'claude-code' ? detectGbrainClaudeHooks(paths) : null;
    const problems = [];

    if (rec.pending_restart) {
      problems.push({
        code: 'GSKILLS_DOCTOR_RESOLVER_HEALTH',
        harness: h,
        kind: 'pending_restart',
        message: h + ' resolver plugin was staged but the running gateway has not restarted yet (pending_restart: true).',
        fix: 'Restart the ' + h + ' gateway so the staged plugin loads, then re-run gskills doctor.',
      });
    }
    if (h === 'claude-code' && (rec.yielded_no_plugin || logStats.yielded_no_plugin > 0 || liveClaudeGbrain?.present)) {
      problems.push({
        code: 'GSKILLS_DOCTOR_CLAUDE_GBRAIN_CONFLICT',
        harness: h,
        kind: 'yielded_no_plugin',
        message: liveClaudeGbrain?.present && logStats.yielded_no_plugin === 0 && !rec.yielded_no_plugin
          ? 'Claude Code is in --resolver-only mode (plugin removed), and a GBrain hook is present in ' + liveClaudeGbrain.settingsFile + ', so gskills yields with no plugin fallback.'
          : 'Claude Code is in --resolver-only mode (plugin removed), but a GBrain hook took over and gskills yielded with no plugin fallback.',
        fix: 'Restore the Claude Code plugin carrier with: install.mjs --harness claude-code --no-resolver-only',
      });
    }
    if (gemHealth?.hooks_disabled) {
      problems.push({
        code: 'GSKILLS_GEMINI_HOOKS_DISABLED',
        harness: 'gemini',
        kind: 'hooks_disabled',
        settings_file: gemHealth.settings_file,
        message: 'Gemini CLI hooks are disabled in ' + gemHealth.settings_file + ' (hooksConfig.enabled is false), so gskills hooks will not execute.',
        fix: geminiHooksDisabledFix(gemHealth.settings_file),
      });
    }
    if (h === 'muse' && museInsp?.unsupportedSchema) {
      problems.push({
        code: 'GSKILLS_MUSE_SETTINGS_UNSUPPORTED',
        harness: h,
        kind: 'unsupported_schema_version',
        message: 'Muse Code settings at ' + paths.museSettings + ' declare unsupported schema_version ' + String(museInsp.schemaVersion) + ' (expected 1).',
        fix: 'Upgrade gskills, or pass --harness muse --no-resolver-only to keep the gsk plugin',
      });
    } else if (HOOK_CARRIER_HARNESSES.has(h) && !hooksOk) {
      problems.push({
        code: 'GSKILLS_DOCTOR_RESOLVER_HEALTH',
        harness: h,
        kind: 'hooks_missing',
        message: h + ' is in resolver-only mode but its hooks are missing or invalid.',
        fix: 'Re-run install.mjs --harness ' + h + ' --resolver-only to restore hooks.',
      });
    }
    if (gemHealth && gemHealth.exists && gemHealth.valid && !gemHealth.include_dir_present) {
      problems.push({
        code: 'GSKILLS_DOCTOR_RESOLVER_HEALTH',
        harness: 'gemini',
        kind: 'include_dir_missing',
        settings_file: gemHealth.settings_file,
        message: 'Gemini CLI settings at ' + gemHealth.settings_file + ' does not include ' + paths.skills + ' in context.includeDirectories, so read_file cannot load gskills outside the workspace.',
        fix: 'Re-run install.mjs --harness gemini to add ' + paths.skills + ' to context.includeDirectories.',
      });
    }
    if (piHealth && !piHealth.extension_present) {
      problems.push({
        code: 'GSKILLS_DOCTOR_RESOLVER_HEALTH',
        harness: 'pi',
        kind: 'extension_missing',
        extension_dir: piHealth.extension_dir,
        message: 'Pi resolver extension is missing at ' + path.join(piHealth.extension_dir, 'index.js') + '.',
        fix: 'Re-run install.mjs --harness pi to restore the Pi resolver extension.',
      });
    }
    if (piHealth && !piHealth.bundle_present) {
      problems.push({
        code: 'GSKILLS_DOCTOR_RESOLVER_HEALTH',
        harness: 'pi',
        kind: 'bundle_missing',
        bundle_sha256: piHealth.bundle_sha256,
        message: 'Pi resolver bundle ' + piHealth.bundle_sha256 + ' is missing under ' + paths.libBundles + '.',
        fix: 'Re-run install.mjs --harness pi to re-stage the resolver bundle.',
      });
    }
    if (logStats.turns >= 3 && logStats.errors >= 3 && (logStats.errors / logStats.turns) > 0.1) {
      problems.push({
        code: 'GSKILLS_DOCTOR_RESOLVER_HEALTH',
        harness: h,
        kind: 'persistent_runtime_errors',
        message: h + ' recorded ' + logStats.errors + ' error(s) out of ' + logStats.turns + ' turn(s) in the last 24h.',
        fix: 'Inspect ' + path.join(stateRoot, 'skill-index', 'logs') + ' and run gskills skills resolve --text "test" --harness ' + h + (catalog ? ' --catalog ' + catalog : ''),
      });
    }
    const ADVISORY_INDEX_STATUSES = new Set(['ok', 'stale_ranker', 'linked_compatible', 'applicability_missing']);
    if (idxEntry && !ADVISORY_INDEX_STATUSES.has(idxEntry.status)) {
      problems.push({
        code: idxEntry.code ?? 'GSKILLS_INDEX_CORRUPT',
        harness: h,
        kind: 'index_' + idxEntry.status,
        message: idxEntry.message,
        fix: idxEntry.fix,
      });
    }

    out[h] = {
      harness: h,
      catalog,
      status: problems.length ? 'mismatch' : 'ok',
      hooks_wired: hooksOk,
      ...(gemHealth ? {
        settings_file: gemHealth.settings_file,
        hooks_disabled: gemHealth.hooks_disabled,
        include_dir_present: gemHealth.include_dir_present,
      } : {}),
      ...(piHealth ? {
        extension_dir: piHealth.extension_dir,
        extension_present: piHealth.extension_present,
        bundle_present: piHealth.bundle_present,
        gbrain_coexistence: piHealth.gbrain_coexistence,
        ...(piHealth.gbrain_state_path ? { gbrain_state_path: piHealth.gbrain_state_path } : {}),
      } : {}),
      pending_restart: Boolean(rec.pending_restart),
      log_stats_24h: logStats,
      index_status: idxEntry?.status ?? null,
      problems,
    };
  }
  return out;
}
