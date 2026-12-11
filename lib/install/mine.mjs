// The repository of the user's own skills, $GSKILLS_HOME/mine: a local git
// repository made the first time a skill of the user's own exists (an edited
// copy of one of gskills' skills, or a skill gskills doesn't ship). It holds
// only those skills, under skills/<name>/ on the branch main, one commit per
// skill per save. gskills writes to it with git plumbing alone, under a lock of
// its own, and keeps its records under refs/gskills/records. A skill with text
// that looks private never enters it: its files are copied to
// $GSKILLS_HOME/held/<skill>/<time>/ instead. A save moves the branch and the
// records in one ref transaction, and a command that takes both locks takes the
// install lock before the mine lock.
import cp from 'node:child_process';
import crypto, { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkFiles, scanLine } from '../privacy-check.mjs';
import { GateError } from '../gate/cases.mjs';
import { appendRecord, buildEventRecord, optMemoryPath } from '../gate/opt-memory.mjs';
import { auditAndRecordSkillDiff, auditAndRecordSkillDiffSync, auditLayer1, formatFindingSummary, normalizeSkillInput, recordSkillDiffOutcome, resolveSafetyAuditConfig } from '../gate/safety-diff.mjs';
import { pluginSkills } from './claude.mjs';
import { EXCLUDED_MATERIALIZE_TOP_ENTRIES, findSymlinksInTree, materializeSkillDir, realPathOrResolve, skillFolderDigest, validateSkillSymlinks } from './plugin-bundle.mjs';
import { CODES, GskillsError } from './errors.mjs';
import { findGbrain, SHARED } from './gbrain.mjs';
import { hasLocalGbrain, usesLocalResolver } from './profile.mjs';
import * as openclaw from './openclaw.mjs';
import { takeLock as takeInstallLock } from './main.mjs';
import { inspectSkillDescriptionState, normalizeSkillMarkdown, slugifySkillName } from './sync-discovery.mjs';
import { readSyncState, updateSyncState } from './sync-state.mjs';
import { installedDigest } from './receipt.mjs';
import { BUSY, Journal } from './journal.mjs';
import { recordFor } from './levels.mjs';
import { destination } from '../follow/follows.mjs';
import { detectHarness } from '../follow/harness.mjs';
import { ask, EXCLUDED_REPO_SKILL_DIRS, hashTree, isTTY, JUNK, parseFrontmatter, pathDigest, readJson, shellQuote, treeDigest, which, writeJson } from './util.mjs';
import { restamp } from './guard.mjs';
import { readFrontmatter } from '../load-check.mjs';
import {
  computeClosureDigest,
  computeSkillContentDigest,
  computeSuiteDigest,
  DEFAULT_PASS_THRESHOLD,
  detectLockedUpstreamSkill,
  formatUtcDate,
  hasUnsafeBoundaryChars,
  normalizeAuthorModel,
  normalizeUseWhenShorthand,
  ProvenanceError,
  RUN_ID_RE,
  stampSkillFrontmatter,
} from '../skill-provenance.mjs';
import { findSymlinkUnderRoot, lintCommand, lintSkillFolder, safeReadRegularFile } from './mine-lint.mjs';
import {
  autoHealHostRoots,
  captureHost,
  checkHostOwnership,
  checkHostRootsStale,
  checkSetupMismatch,
  formatHostCaptureSummary,
  formatHostScheduleLines,
  HOST_DOCS_LINK,
  HOST_RECORDS,
  HOST_REF,
  HOST_SCHEMA,
  hostCaptureEnvOff,
  hostCaptureOn,
  hostDiff,
  hostLauncherKind,
  hostLauncherPath,
  hostResultToMineSave,
  hostRootsView,
  hostSchedule,
  hostStatus,
  hostVersions,
  resolveHostRefStrict,
  isBusyQuietSilent,
  isValidHostKey,
  previewHost,
  readGitRefDirect,
  readHostRecords,
  readHostRoots,
  readHostSaveState,
  sameRealOpenclawSetup,
  recordHostSaveSuccess,
  refreshHostRoots,
  refuseHostOverlap,
  resolveHostTarget,
  safeDetail,
  safeHostKey,
  setHostCapture,
  shellSafeHostKeyArg,
  skipHostTarget,
  unskipHostTarget,
  writeHostLauncher,
} from './mine-host.mjs';
import {
  inspectPendingHostRestoreOps,
  keepLocalHostSkill,
  restoreHostSkill,
  resolveHostWriteTarget,
  unkeepHostSkill,
} from './mine-host-restore.mjs';
import {
  cancelSourceReviews,
  classifyHarnessEntry,
  deleteIncludeReview,
  discoverLinkedSkills,
  discoverProjectSkillFolders,
  ensureSourceSalt,
  enumerateHarnessEntries,
  expandHome,
  inspectExternalRoot,
  inspectPathAncestors,
  harnessRoots,
  INCLUDE_REVIEW_RE,
  INSTALLER_MARKERS,
  legacyTrackedSourceId,
  linkedEntriesOf,
  privateSourcesFile,
  probeGbrainSaveLog,
  readIncludeReview,
  readPrivateSources,
  readSyncBinding,
  readTrackState,
  realPathSafe,
  resolveLinkedSourceId,
  resolveSourcePath,
  resolveTrackedAlias,
  resolveTrackedSourceId,
  SOURCE_ID_RE,
  verifyWriteBackTarget,
  writeIncludeReview,
  writePrivateSources,
  writeRestoredArchive,
  writeTrackState,
} from './mine-track.mjs';

export const SCHEMA = 1;
const BRANCH = 'refs/heads/main';
const RECORDS = 'refs/gskills/records';
// Per skill: the copy of gskills' skill an edit started from, and a new
// release's copy waiting to be merged into it (theirs/, and merged/ when the
// merge is clean).
const BASE = (name) => 'refs/gskills/base/' + name;
const PENDING = (name) => 'refs/gskills/pending/' + name;
const LOCAL = (name) => 'refs/gskills/local/skills/' + name;
const LEGACY_LOCAL = (name) => 'refs/gskills/local/' + name;
const MIGRATING_LOCAL_SKILLS = 'refs/gskills/migrating/local-skills';
const localRefOf = (g, name) => {
  if (!g) return { ref: LOCAL(name), commit: null };
  const cur = g.rev(LOCAL(name));
  if (cur) return { ref: LOCAL(name), commit: cur };
  if (name === 'skills') {
    const mig = g.rev(MIGRATING_LOCAL_SKILLS);
    if (mig) return { ref: MIGRATING_LOCAL_SKILLS, commit: mig };
  }
  const old = g.rev(LEGACY_LOCAL(name));
  if (old) return { ref: LEGACY_LOCAL(name), commit: old };
  return { ref: LOCAL(name), commit: null };
};
function migrateLocalNamespace(g, { followed = false } = {}) {
  const clash = g.rev('refs/gskills/local/skills');
  if (clash) {
    updateRefs(g, [[MIGRATING_LOCAL_SKILLS, clash, g.rev(MIGRATING_LOCAL_SKILLS)]]);
    updateRefs(g, [['refs/gskills/local/skills', ZERO, clash]]);
    const cur = g.rev(LOCAL('skills'));
    updateRefs(g, [...(cur ? [] : [[LOCAL('skills'), clash, null]]), [MIGRATING_LOCAL_SKILLS, ZERO, clash]]);
  } else {
    const pendingMig = g.rev(MIGRATING_LOCAL_SKILLS);
    if (pendingMig) {
      const cur = g.rev(LOCAL('skills'));
      updateRefs(g, [...(cur ? [] : [[LOCAL('skills'), pendingMig, null]]), [MIGRATING_LOCAL_SKILLS, ZERO, pendingMig]]);
    }
  }
  if (followed) {
    const clashFollowed = g.rev(LEGACY_LOCAL('followed'));
    if (clashFollowed) {
      const cur = g.rev(LOCAL('followed'));
      updateRefs(g, [...(cur ? [] : [[LOCAL('followed'), clashFollowed, null]]), [LEGACY_LOCAL('followed'), ZERO, clashFollowed]]);
    }
  }
}
const keptLocalMatch = (g, name, rec, fp) => Boolean(rec?.local?.commit && rec.local.fingerprint === fp && localRefOf(g, name).commit === rec.local.commit);
const ZERO = '0'.repeat(40);
const IDENTITY = ['-c', 'author.name=gskills', '-c', 'author.email=gskills@localhost.invalid', '-c', 'committer.name=gskills', '-c', 'committer.email=gskills@localhost.invalid'];
const GIT_FLAGS = ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null', '-c', 'core.quotePath=false', ...IDENTITY];
const BUDGET_MS = 15_000;
export const SESSION_BUDGET_MS = 1000;
// The most a session-start save may take before its first skill is saved, well
// under Claude Code's 5-second hook timeout, so the brief still prints.
export const SESSION_CEILING_MS = 2500;
const STALE_LOCK_MS = 10_000;
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED = new Set(['.git', '.gitmodules', '.gitattributes']);
// The largest skill gskills ships, page-layout, is 4.9 MB in 35 files. The
// SKILL.md limit is what gskills keeps, taken from GBrain's MAX_SKILL_MD_BYTES
// (256 KB, src/core/skill-catalog.ts). It is a storage limit only: what GBrain's
// get_skill returns or its resolver indexes is GBrain's to limit, separately.
// A folder past ten times the file limit is not walked further, so a huge one
// costs a bounded walk.
const LIMITS = { files: 200, walk: 2000, bytes: 16 * 1024 * 1024, skillMd: 256 * 1024 };
// Where each skill comes from. Only these are installed for a harness to load;
// a tracked or host skill is kept in the history and never installed.
export const SOURCES = { release: 'installed', edited: 'installed', own: 'installed', tracked: 'history only', host: 'history only' };
const historyOnly = (kind) => SOURCES[kind] === 'history only';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
// The fingerprint inventory gives a folder, from files in any order: they are
// sorted the way its walk reads them, name by name at each level.
const walkOrder = (a, b) => { const [x, y] = [a.path.split('/'), b.path.split('/')]; for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return x.length - y.length; };
const fingerprintOf = (files) => sha256(JSON.stringify([...files].sort(walkOrder).map((f) => ['file', f.mode, f.path, sha256(f.data)])));
const blobId = (data) => createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
const offFile = (paths) => paths.mine + '.off';
const lockFile = (paths) => paths.mine + '.lock';
const shown = (r) => (scanLine(r).length ? 'a file whose name looks private' : r);
const nameFindings = (name) => [...new Set(scanLine(name).map((r) => r.kind))].map((kind) => ({ file: null, line: 0, kind }));

// Every file of one skill folder with its bytes, what keeps it out of the
// repository (links, odd names, size), and a fingerprint of path, type, mode
// and bytes. The mode is git's: 100755 when the owner may run the file, else 100644.
export function inventory(dir, name, { ignoreRootGit = false, excludeTopDirs = null } = {}) {
  const files = [];
  const dirs = [];
  const problems = [];
  if (!NAME.test(name) || name.length > 64) problems.push('the folder name ' + JSON.stringify(name) + ' is not a skill name gskills keeps (lowercase letters, digits and single hyphens, at most 64 characters)');
  if (fs.lstatSync(dir).isSymbolicLink()) return { files, problems: [...problems, 'the skill folder is a link' + (scanLine(fs.readlinkSync(dir)).length ? '' : ' to ' + fs.readlinkSync(dir)) + '; only plain folders are kept'], fingerprint: null };
  let bytes = 0;
  let count = 0;
  let mdSize = null;
  const seen = new Set();
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d).sort()) {
      if (count > LIMITS.walk) return;
      const r = rel ? rel + '/' + e : e;
      const full = path.join(d, e);
      const st = fs.lstatSync(full);
      if (/[\x00-\x1f\x7f]/.test(e)) { problems.push((scanLine(r).length ? shown(r) : JSON.stringify(r)) + ' has a control character in its name'); continue; }
      if (ignoreRootGit && !rel && e === '.git') continue;
      if (RESERVED.has(e)) { problems.push(shown(r) + ' is a name git keeps for itself'); continue; }
      if (seen.has(r.toLowerCase())) problems.push(shown(r) + ' differs from another name only in case');
      seen.add(r.toLowerCase());
      if (st.isSymbolicLink()) { problems.push(shown(r) + ' is a link; only plain files are kept'); continue; }
      if (st.isDirectory()) { if (!rel && excludeTopDirs?.has(e)) continue; dirs.push({ path: r, perm: st.mode & 0o777 }); walk(full, r); continue; }
      if (!st.isFile()) { problems.push(shown(r) + ' is not a plain file'); continue; }
      if (JUNK.has(e)) continue;
      count++;
      bytes += st.size;
      if (r === 'SKILL.md') mdSize = st.size;
      if (count > LIMITS.files || bytes > LIMITS.bytes || st.size > LIMITS.skillMd && r === 'SKILL.md') continue;
      const data = fs.readFileSync(full);
      files.push({ path: r, mode: st.mode & 0o100 ? '100755' : '100644', perm: st.mode & 0o777, data });
    }
  };
  walk(dir, '');
  if (mdSize === null) problems.push('it has no SKILL.md');
  else if (mdSize > LIMITS.skillMd) problems.push('SKILL.md is ' + mdSize + ' bytes, more than the 256 KB gskills keeps');
  if (count > LIMITS.files) problems.push('it has ' + (count > LIMITS.walk ? 'more than ' + LIMITS.walk : count) + ' files, more than ' + LIMITS.files);
  if (bytes > LIMITS.bytes) problems.push('it holds ' + bytes + ' bytes, more than 16 MB');
  return { files, dirs, problems, fingerprint: sha256(JSON.stringify(files.map((f) => ['file', f.mode, f.path, sha256(f.data)]))) };
}

// The copies of a skill the user may edit: the one in ~/.gskills/skills, which
// Codex loads and every install builds from, and on a Claude Code install the
// one Claude Code loads, in the marketplace folder this home builds.
const copiesOf = (paths, state, name) => {
  const ocWs = usesLocalResolver(state) && !state.harnesses?.openclaw?.resolver_only ? state.harnesses?.openclaw?.standalone_workspace ?? null : null;
  const ocWsOwnedList = Array.isArray(state.harnesses?.openclaw?.workspace_skills) ? state.harnesses.openclaw.workspace_skills : null;
  const ocLeftOut = state.skills?.[name]?.left_out?.includes('openclaw');
  const ocPath = ocWs ? path.join(ocWs, 'skills', name) : null;
  const includeOpenclaw = Boolean(ocWs) && !ocLeftOut && (!ocWsOwnedList || ocWsOwnedList.includes(name) || (!state.skills?.[name] && !fs.existsSync(ocPath)));
  return {
    codex: path.join(paths.skills, name),
    ...(state.harnesses?.['claude-code'] && !state.harnesses['claude-code'].resolver_only ? { 'claude-code': path.join(pluginSkills(paths), name) } : {}),
    ...(includeOpenclaw ? { openclaw: ocPath } : {}),
  };
};
const copyLabel = (state, k) => (k === 'codex' && state?.harnesses?.openclaw ? 'openclaw' : k);
const isLinked = (d) => fs.lstatSync(d).isSymbolicLink() || (fs.lstatSync(d).isDirectory() && fs.readdirSync(d).some((e) => isLinked(path.join(d, e))));
const readDir = (d) => { try { return fs.readdirSync(d); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return []; throw e; } };

// Whether a copy holds something gskills did not write there last: the version
// last saved from it or copied into it, else what the install put there. A copy
// in the Claude Code folder counts only once the install records what it built
// (plugin_digests); before that record, nothing there reads as an edit.
function changedCopy(state, rec, name, copy, dir) {
  if (rec?.copies?.[copy]) { try { return inventory(dir, name).fingerprint !== rec.copies[copy]; } catch { return true; } }
  if (copy === 'claude-code') {
    if (!state.plugin_digests) return false;
    return !(name in state.plugin_digests) || installedDigest(dir) !== state.plugin_digests[name];
  }
  const installed = state.skills?.[name];
  if (!installed) return true;
  let digest = null;
  try { if (!isLinked(dir)) digest = treeDigest(hashTree(dir, { markLinks: true })); } catch {}
  return digest !== installed.digest;
}

// The copy of gskills' skill an edit started from (its digest). An install that
// keeps an edit records it as base; the record of an install that added or
// updated the skill is that copy. When the last install kept the skill and
// recorded no base (an older gskills), it is the record in the state that
// install saved before it ran. Otherwise it is unknown.
export function baseOf(paths, state, name) {
  const rec = state?.skills?.[name];
  if (!rec) return {};
  if ('base' in rec) return rec.base ? { base_digest: rec.base, base_from: 'install' } : { base_unknown: true };
  let status;
  try { status = readJson(paths.receipt, null)?.skills?.[name]?.status; } catch { return { base_unknown: true }; }
  if (status !== 'kept') return { base_digest: rec.digest, base_from: 'install' };
  let before = null;
  try {
    const backup = readJson(paths.journal).touched?.find((t) => t.path === paths.state)?.backup;
    before = backup && readJson(backup).skills?.[name];
  } catch {}
  const digest = before && ('base' in before ? before.base : before.digest);
  return digest ? { base_digest: digest, base_from: 'journal' } : { base_unknown: true };
}

// The user's own skills: saved before, edited in either copy since gskills
// installed them, or not shipped by gskills at all. A record an uninstall left
// counts only once the skill differs from what the install wrote again. With
// a deadline, the names it had no time to read go to unchecked.
function candidates(paths, state, records, { deadline = null, unchecked = [], now = () => Date.now() } = {}) {
  const names = new Set(readDir(paths.skills));
  if (state.harnesses?.['claude-code'] && !state.harnesses['claude-code'].resolver_only) for (const n of readDir(pluginSkills(paths))) if (!SHARED.includes(n)) names.add(n);
  const privSources = readPrivateSources(paths);
  const loadedLinked = new Set(
    Object.entries(records.sources ?? {})
      .filter(([, s]) => s.kind === 'linked' && s.load && !s.untracked)
      .flatMap(([id, s]) => privSources.sources?.[id]?.skills ?? s.skills ?? []),
  );
  const materializedPluginPaths = activeMaterializedClaudeCopyPaths(paths, privSources, records);
  const out = [];
  for (const name of [...names].sort()) {
    if (deadline && now() >= deadline) { unchecked.push(name); continue; }
    const rec = records.skills[name]?.uninstalled || records.skills[name]?.dropped ? undefined : records.skills[name];
    if (name.startsWith('.') || historyOnly(rec?.kind)) continue;
    const copies = Object.fromEntries(Object.entries(copiesOf(paths, state, name)).filter(([, d]) => fs.existsSync(path.join(d, 'SKILL.md'))));
    if (loadedLinked.has(name) && Object.keys(copies).length && Object.entries(copies).every(([k, d]) => {
      const st = fs.lstatSync(d, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) return true;
      return k === 'claude-code' && Boolean(st?.isDirectory()) && materializedPluginPaths.has(path.resolve(d));
    })) continue;
    if (!Object.keys(copies).length) continue;
    const fresh = Object.fromEntries(Object.keys(copies).map((k) => [k, changedCopy(state, rec, name, k, copies[k])]));
    if ((!rec || rec.forgotten || rec.export_only) && !Object.values(fresh).some(Boolean)) continue;
    const kind = rec?.kind ?? (state.skills?.[name] ? 'edited' : 'own');
    const base = kind !== 'edited' ? {} : rec ? Object.fromEntries(['base_digest', 'base_from', 'base_unknown'].filter((k) => k in rec).map((k) => [k, rec[k]])) : baseOf(paths, state, name);
    out.push({ name, dir: copies.codex ?? copies['claude-code'], kind, rec, copies, fresh, base });
  }
  return out;
}

// With a deadline (the session-start save), a function that returns the time
// limit or null, every git call is killed when the limit passes, and the save
// stops with GSKILLS_MINE_SLOW.
function gitFor(bin, paths, env, deadline = null, now = () => Date.now()) {
  const base = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('GIT_')));
  base.GIT_TERMINAL_PROMPT = '0';
  const gitDir = path.join(paths.mine, '.git');
  const git = (args, { input, extraEnv, cwd, repo = true, raw = false, timeout: optTimeout = BUDGET_MS } = {}) => {
    const limit = deadline?.();
    if (limit && now() >= limit) throw new GskillsError('GSKILLS_MINE_SLOW', 'The save of your own skills at session start stopped at its budget of ' + SESSION_BUDGET_MS / 1000 + ' second, before git ' + args[0] + '. The skills saved before it stand.', { fix: 'gskills mine save   (saves the rest now; the next session start also carries on)' });
    const budget = Number.isFinite(optTimeout) && optTimeout > 0 ? optTimeout : BUDGET_MS;
    const timeout = limit ? Math.max(1, Math.min(budget, limit - now())) : budget;
    const r = cp.spawnSync(bin, [...GIT_FLAGS, ...(repo ? ['--git-dir=' + gitDir, '--work-tree=' + paths.mine] : []), ...args], { env: { ...base, ...extraEnv }, input, cwd: cwd ?? (repo ? paths.mine : undefined), timeout, maxBuffer: 256 << 20 });
    if (limit && (r.error?.code === 'ETIMEDOUT' || (r.signal && now() >= limit))) throw new GskillsError('GSKILLS_MINE_SLOW', 'The save of your own skills at session start stopped at its budget of ' + SESSION_BUDGET_MS / 1000 + ' second, part way through git ' + args[0] + '. The skills saved before it stand.', { fix: 'gskills mine save   (saves the rest now; the next session start also carries on)' });
    return { status: r.error ? -1 : r.status, stdout: raw ? r.stdout ?? Buffer.alloc(0) : (r.stdout ?? '').toString(), stderr: ((r.stderr ?? '').toString() || r.error?.message || '').trim() };
  };
  const must = (args, opts) => {
    const r = git(args, opts);
    if (r.status !== 0) throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'git ' + args[0] + ' failed in ' + paths.mine + ': ' + r.stderr.slice(0, 300), { fix: 'Run the same command again; if it fails the same way, run gskills mine status and read the cause above', recovery: 'Your skills in ' + paths.skills + ' are unchanged, and nothing half-made was kept in the repository.' });
    return r.stdout;
  };
  const rev = (ref) => { const r = git(['rev-parse', '-q', '--verify', ref + '^{commit}']); return r.status === 0 ? r.stdout.trim() : null; };
  return { git, must, rev, gitDir, repo: paths.mine };
}

function openRepo(paths, env, bin, { save = false, deadline = null, now = () => Date.now() } = {}) {
  if (!fs.existsSync(paths.mine) && !fs.lstatSync(paths.mine, { throwIfNoEntry: false })) return null;
  const gitDir = path.join(paths.mine, '.git');
  const lst = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return undefined; throw e; } };
  if ([paths.mine, gitDir, ...['config', 'HEAD', 'objects', 'refs'].map((n) => path.join(gitDir, n))].some((p) => lst(p)?.isSymbolicLink())) throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', paths.mine + ', its .git folder or something in that folder is a link, so gskills will not write there: a save would go into whatever it points to.', { fix: 'Remove the link (rm ' + shellQuote(paths.mine) + ' if it is the folder that is linked), then run the same command again; gskills makes a new repository of its own', recovery: 'Nothing was changed.' });
  if (!lst(gitDir)?.isDirectory() || !lst(path.join(gitDir, 'HEAD'))?.isFile()) throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', paths.mine + ' exists but is not a git repository, so gskills will not write there.', { fix: 'Move it aside (mv ' + shellQuote(paths.mine) + ' ' + shellQuote(paths.mine + '.moved') + '), then run the same command again', recovery: 'Nothing was changed.' });
  const g = gitFor(bin, paths, env, deadline, now);
  if (save) {
    if (g.git(['symbolic-ref', '-q', 'HEAD']).stdout.trim() === RECORDS) g.must(['symbolic-ref', 'HEAD', BRANCH]);
    for (const key of ['author.name', 'author.email', 'committer.name', 'committer.email']) if (g.git(['config', '--local', '--get', key]).status === 1) g.must(['config', '--local', key, key.endsWith('name') ? 'gskills' : 'gskills@localhost.invalid']);
  }
  return g;
}

function createRepo(paths, env, bin, deadline = null, now = () => Date.now()) {
  for (const e of fs.readdirSync(paths.gskills)) if (/^mine\.new-\d+$/.test(e)) fs.rmSync(path.join(paths.gskills, e), { recursive: true, force: true });
  const tmp = paths.mine + '.new-' + process.pid;
  fs.mkdirSync(tmp, { mode: 0o700 });
  const g = gitFor(bin, { ...paths, mine: tmp }, env, deadline, now);
  g.must(['-c', 'init.defaultObjectFormat=sha1', 'init', '-q', '--template=', tmp], { repo: false });
  g.must(['config', 'user.name', 'gskills']);
  g.must(['config', 'user.email', 'gskills@localhost.invalid']);
  for (const who of ['author', 'committer']) { g.must(['config', who + '.name', 'gskills']); g.must(['config', who + '.email', 'gskills@localhost.invalid']); }
  g.must(['symbolic-ref', 'HEAD', BRANCH]);
  fs.chmodSync(tmp, 0o700);
  fs.renameSync(tmp, paths.mine);
  return gitFor(bin, paths, env, deadline, now);
}

function headState(g) {
  const sym = g.git(['symbolic-ref', '-q', 'HEAD']);
  if (sym.status !== 0 || sym.stdout.trim() !== BRANCH) return { state: 'detached', commit: g.rev('HEAD'), left: g.git(['log', '--format=%h', BRANCH + '..HEAD']).stdout.split('\n').filter(Boolean) };
  for (const f of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) if (fs.existsSync(path.join(g.gitDir, f))) return { state: 'merge', what: f, commit: g.rev(BRANCH) };
  const commit = g.rev(BRANCH);
  return { state: commit ? 'ok' : 'empty', commit };
}

function refuseHead(g, head) {
  if (head.state === 'detached') throw new GskillsError('GSKILLS_MINE_DETACHED', g.repo + ' is not on its branch main' + (head.left.length ? ', and these commits are not on main: ' + head.left.join(' ') : '') + '. gskills saves only to main, so it saved nothing. Your skills still load as they are.', { fix: (head.left.length ? 'Keep those commits if you want them (git -C ' + shellQuote(g.repo) + ' branch kept ' + head.left[0] + '), then ' : '') + 'git -C ' + shellQuote(g.repo) + ' switch main' });
  if (head.state === 'merge') throw new GskillsError('GSKILLS_MINE_MERGE_IN_PROGRESS', 'A git ' + head.what.replace(/_HEAD$|-.*$/, '').toLowerCase().replace('_', '-') + ' started by hand is unfinished in ' + g.repo + ', so gskills saved nothing. Your skills still load as they are.', { fix: 'Finish it in ' + g.repo + ' (git -C ' + shellQuote(g.repo) + ' status says how), then run the same command again' });
}

function records(g) {
  const r = g.git(['cat-file', 'blob', RECORDS + ':records.json']);
  let doc = {};
  if (r.status === 0) try { doc = JSON.parse(r.stdout) ?? {}; } catch {}
  return { schema: SCHEMA, skills: doc.skills ?? {}, sources: doc.sources ?? {} };
}

// The skills changed by hand in the repository's working folder, and the
// commit its index and files were last brought to: the branch head, the commit
// a save wrote in its intent file before it stopped short of refreshing the
// folder, null for an empty folder, or undefined when a change was staged by hand.
const pendingFile = (g) => path.join(g.gitDir, 'gskills-refresh');
function workingState(g, head) {
  const skillOf = (p) => p.match(/^skills\/([^/]+)\//)?.[1] ?? (p.match(/^tracked\/([^/]+)\//) ? 'tracked/' + p.match(/^tracked\/([^/]+)\//)[1] : undefined);
  const hand = new Set();
  const staged = new Set();
  const parts = g.git(['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=all']).stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e || e[0] === '!') continue;
    const fields = e.split(' ');
    const p = e[0] === '?' ? e.slice(2) : e[0] === '1' ? fields.slice(8).join(' ') : e[0] === '2' ? fields.slice(9).join(' ') : fields.slice(10).join(' ');
    if (e[0] === '2') i++;
    const name = skillOf(p) ?? '';
    if (e[0] === '?' || e[0] === 'u' || fields[1][1] !== '.') hand.add(name);
    if (e[0] !== '?' && fields[1][0] !== '.') staged.add(name);
  }
  if (!head || !staged.size) return { hand, base: head ?? null };
  let pending = null;
  try { pending = fs.readFileSync(pendingFile(g), 'utf8').trim(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (pending === 'empty' && !g.git(['ls-files', '-z']).stdout) return { hand, base: null };
  if (pending && pending !== 'empty' && g.git(['diff-index', '--cached', '--quiet', pending]).status === 0) return { hand, base: pending };
  for (const s of staged) hand.add(s);
  return { hand, base: undefined };
}

// Moves every ref in one git transaction: all of them move, or none does. A
// ref lock is never removed here, since a git command run by hand may hold it;
// the error names the lock file to delete.
function updateRefs(g, moves) {
  const zero = (v) => '0'.repeat(v.length);
  const input = moves.map(([ref, value, old]) => 'update ' + ref + ' ' + value + ' ' + (old ?? zero(value)) + '\n').join('');
  const r = g.git(['update-ref', '-m', 'gskills', '--stdin'], { input });
  if (r.status === 0) return;
  const locks = moves.map(([ref]) => path.join(g.gitDir, ref + '.lock')).filter((l) => fs.existsSync(l));
  throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'git could not move ' + moves.map(([ref]) => ref).join(' and ') + ' in ' + g.repo + ': ' + r.stderr.slice(0, 300), { fix: locks.length ? 'If no git command is running in ' + g.repo + ', delete ' + locks.join(' and ') + ', then run the same command again' : 'Run the same command again', recovery: 'The saves made before this one stand; nothing half-made was kept.' });
}

const lsTree = (g, treeish) => new Map(g.must(['ls-tree', '-z', treeish]).split('\0').filter(Boolean).map((l) => { const [meta, name] = [l.slice(0, l.indexOf('\t')), l.slice(l.indexOf('\t') + 1)]; const [mode, type, oid] = meta.split(' '); return [name, { mode, type, oid }]; }));
const mktree = (g, entries) => g.must(['mktree', '-z'], { input: [...entries].map(([name, e]) => e.mode + ' ' + e.type + ' ' + e.oid + '\t' + name + '\0').join('') }).trim();

// Writes the files' bytes as they were read and checked, never re-read from disk.
function writeTree(g, files) {
  const known = new Set(g.git(['cat-file', '--batch-check'], { input: files.map((f) => blobId(f.data)).join('\n') + '\n' }).stdout.split('\n').filter((l) => / blob \d+$/.test(l)).map((l) => l.split(' ')[0]));
  const root = new Map();
  for (const f of files) {
    const parts = f.path.split('/');
    let node = root;
    for (const p of parts.slice(0, -1)) { if (!node.has(p)) node.set(p, new Map()); node = node.get(p); }
    const id = blobId(f.data);
    node.set(parts.at(-1), { mode: f.mode, type: 'blob', oid: known.has(id) ? id : g.must(['hash-object', '-w', '--no-filters', '--stdin'], { input: f.data }).trim() });
  }
  const build = (node) => mktree(g, [...node].map(([name, v]) => [name, v instanceof Map ? { mode: '040000', type: 'tree', oid: build(v) } : v]));
  return build(root);
}

const treeOf = (g, head, name) => (head ? g.git(['rev-parse', '-q', '--verify', head + ':skills/' + name]).stdout.trim() || null : null);
const trackedTreeOf = (g, head, sourceId) => (head ? g.git(['rev-parse', '-q', '--verify', head + ':tracked/' + sourceId]).stdout.trim() || null : null);

// Saved means no copy changed since gskills last wrote it and the branch still
// holds the tree that save wrote, so a reset or revert made by hand is saved again.
const isSaved = (trees, c) => Boolean(c.rec?.tree && !Object.values(c.fresh).some(Boolean) && trees.get(c.name) === c.rec.tree);

// Every saved skill's tree on the branch, read with one git call.
function savedTrees(g, head, root = 'skills') {
  const r = g && head ? g.git(['ls-tree', '-z', head + ':' + root]) : null;
  if (r?.status !== 0) return new Map();
  return new Map(r.stdout.split('\0').filter(Boolean).map((l) => [l.slice(l.indexOf('\t') + 1), l.slice(0, l.indexOf('\t')).split(' ')[2]]));
}

// Every file of a tree with its bytes, read with two git calls.
function readTree(g, treeish) {
  const entries = g.must(['ls-tree', '-r', '-z', treeish]).split('\0').filter(Boolean).map((l) => { const [mode, type, oid] = l.slice(0, l.indexOf('\t')).split(' '); return { path: l.slice(l.indexOf('\t') + 1), mode, type, oid }; }).filter((e) => e.type === 'blob');
  if (!entries.length) return [];
  const r = g.git(['cat-file', '--batch'], { input: entries.map((e) => e.oid).join('\n') + '\n', raw: true });
  if (r.status !== 0) throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'git cat-file failed in ' + g.repo + ': ' + r.stderr.slice(0, 300), { fix: 'Run the same command again', recovery: 'Nothing was changed.' });
  let at = 0;
  return entries.map((e) => {
    const nl = r.stdout.indexOf(10, at);
    const size = Number(r.stdout.subarray(at, nl).toString().split(' ')[2]);
    const data = Buffer.from(r.stdout.subarray(nl + 1, nl + 1 + size));
    at = nl + 2 + size;
    return { path: e.path, mode: e.mode, data };
  });
}

// A copy still holding what gskills last wrote there while the saved version
// is newer: a save that stopped after its commit, before it copied the saved
// version into the other copy. That copy is brought up to the saved version.
function catchUp(g, at, paths, state, c, invs) {
  const rec = c.rec;
  if (!rec?.fingerprint) return [];
  const lagging = Object.entries(c.copies).filter(([k]) => !c.fresh[k] && rec.copies?.[k] !== rec.fingerprint && invs[k]?.fingerprint && invs[k].fingerprint !== rec.fingerprint && !invs[k].problems.length && !(k === 'claude-code' && !state.plugin_digests && !rec.copies?.[k]));
  if (!lagging.length) return [];
  const files = readTree(g, rec.tree);
  if (fingerprintOf(files) !== rec.fingerprint) return [];
  const done = lagging.filter(([k, d]) => refreshCopy(paths.gskills, d, { files }, invs[k].fingerprint) === true).map(([k]) => k);
  if (done.length) writeRecord(g, at, c.name, { ...rec, copies: { ...rec.copies, ...Object.fromEntries(done.map((k) => [k, rec.fingerprint])) } });
  return done;
}

// Reads every copy, and picks the one to save: the copy named with --from, else
// the one changed since gskills last wrote it. Two copies changed differently
// are not picked (copies: the changed ones).
function readCopies(c, from) {
  const invs = {};
  for (const [k, d] of Object.entries(c.copies)) {
    try { invs[k] = inventory(d, c.name); } catch (e) { invs[k] = { files: [], problems: [e.message], fingerprint: null }; }
  }
  const fresh = Object.keys(c.copies).filter((k) => c.fresh[k]);
  if (from && c.copies[from]) return { invs, fresh, pick: from };
  const broken = fresh.find((k) => invs[k].problems.length);
  if (!broken && fresh.length > 1 && new Set(fresh.map((k) => invs[k].fingerprint)).size > 1) return { invs, fresh, pick: null };
  return { invs, fresh, pick: broken ?? fresh[0] ?? Object.keys(c.copies)[0] };
}

function saveOne(g, head, c, inv, subjectLine = null) {
  const top = head ? lsTree(g, head + '^{tree}') : new Map();
  const skills = top.has('skills') ? lsTree(g, top.get('skills').oid) : new Map();
  const tree = writeTree(g, inv.files);
  const prev = skills.get(c.name)?.oid;
  if (prev === tree) return null;
  const before = new Map(prev ? g.must(['ls-tree', '-r', '-z', prev]).split('\0').filter(Boolean).map((l) => [l.slice(l.indexOf('\t') + 1), l.slice(0, l.indexOf('\t')).split(' ')[2]]) : []);
  const now = new Map(lsTreeFiles(g, tree));
  const changed = [...new Set([...before.keys(), ...now.keys()])].filter((p) => before.get(p) !== now.get(p)).sort();
  skills.set(c.name, { mode: '040000', type: 'tree', oid: tree });
  top.set('skills', { mode: '040000', type: 'tree', oid: mktree(g, skills) });
  const subject = subjectLine ?? (prev || c.kind === 'edited' ? 'Save ' : 'Add ') + c.name;
  const body = changed.slice(0, 20).map((p) => (!before.has(p) ? 'added ' : !now.has(p) ? 'removed ' : 'changed ') + p).join('\n') + (changed.length > 20 ? '\nand ' + (changed.length - 20) + ' more' : '');
  const commit = g.must(['commit-tree', mktree(g, top), ...(head ? ['-p', head] : []), '-F', '-'], { input: subject + '\n\n' + body + '\n' }).trim();
  return { commit, subject, changed, tree };
}

// A copy's digest as upstream-skill-sync's merge.mjs writes it beside a folder it
// merged (.gskills-merge.json): each file's path, content hash and " x" when
// executable, sorted, without modes.
const mergeDigest = (files) => sha256(files.map((f) => [f.path, sha256(f.data) + (f.mode === '100755' ? ' x' : '')]).sort().map((e) => e.join(' ')).join('\n'));

const lsTreeFiles = (g, tree) => g.must(['ls-tree', '-r', '-z', tree]).split('\0').filter(Boolean).map((l) => [l.slice(l.indexOf('\t') + 1), l.slice(0, l.indexOf('\t')).split(' ')[2]]);

// Held copies are named <time>[-<n>][-<copy>], and the newest is the one with the
// latest time and then the highest n, so a second copy made in the same second
// sorts after the first.
const heldAge = (d) => { const m = d.match(/^(\d{8}T\d{6}Z)(?:-(\d+))?(?:-(?:codex|claude-code))?$/); return m ? [m[1], Number(m[2] ?? 1)] : [d, 0]; };
const byAge = (a, b) => { const [x, y] = [heldAge(a), heldAge(b)]; return x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] - y[1]; };

// A private copy of a skill outside the repository, checked against the
// fingerprint of what was read: a flagged skill, or one copy of a skill whose
// two copies differ (named by its copy). The newest copy is reused when it matches.
function hold(paths, name, inv, copy = null) {
  const base = path.join(paths.held, name);
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  fs.chmodSync(paths.held, 0o700);
  const ofCopy = (d) => (d.match(/-(codex|claude-code)$/)?.[1] ?? null) === copy;
  const newest = fs.readdirSync(base).filter((d) => !d.startsWith('.') && ofCopy(d)).sort(byAge).pop();
  if (newest && inventory(path.join(base, newest), name).fingerprint === inv.fingerprint) return path.join(base, newest);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const suffix = copy ? '-' + copy : '';
  let dest = path.join(base, stamp + suffix);
  for (let i = 2; fs.existsSync(dest); i++) dest = path.join(base, stamp + '-' + i + suffix);
  for (const d of fs.readdirSync(base)) if (/^\.new-\d+$/.test(d)) fs.rmSync(path.join(base, d), { recursive: true, force: true });
  const tmp = path.join(base, '.new-' + process.pid);
  for (const f of inv.files) {
    fs.mkdirSync(path.dirname(path.join(tmp, f.path)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(tmp, f.path), f.data, { mode: f.mode === '100755' ? 0o700 : 0o600 });
  }
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  if (inventory(tmp, name).fingerprint !== inv.fingerprint) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'The private copy of ' + name + ' in ' + base + ' did not match the skill after writing it, so it was removed.', { fix: 'Check that ' + paths.held + ' has room, then run the same command again', recovery: 'The skill in ' + paths.skills + ' is unchanged.' });
  }
  fs.renameSync(tmp, dest);
  return dest;
}

function takeLock(paths) {
  const file = lockFile(paths);
  for (let tries = 0; ; tries++) {
    try {
      const mine = process.pid + ' ' + crypto.randomUUID() + '\n';
      fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o600 });
      return () => { try { if (fs.readFileSync(file, 'utf8') === mine) fs.rmSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; } };
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const holder = () => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
    const seen = holder();
    if (seen === null) continue;
    const pid = Number(seen.trim().split(' ')[0]);
    let young = false;
    if (!(pid > 0)) try { young = Date.now() - fs.statSync(file).mtimeMs < STALE_LOCK_MS; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (lockAlive(pid) || young || tries > 2) throw new GskillsError('GSKILLS_MINE_BUSY', 'Another gskills command is saving your skills' + (pid > 0 ? ' (process ' + pid + ').' : '.'), { fix: 'Wait for it to finish, then run this command again. If none is running, delete ' + file });
    const aside = file + '.stale-' + process.pid;
    try { fs.renameSync(file, aside); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    if (fs.readFileSync(aside, 'utf8') !== seen) try { fs.linkSync(aside, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    fs.rmSync(aside, { force: true });
  }
}

function lockAlive(pid) {
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function needGit(env) {
  const bin = which('git', env);
  if (!bin) throw new GskillsError('GSKILLS_MINE_NO_GIT', 'git is not installed, so gskills cannot keep a history of your own skills. Nothing was saved; your skills load as they are.', { fix: 'Install git (macOS: xcode-select --install; Debian or Ubuntu: sudo apt install git), then: gskills mine save' });
  return bin;
}

// Copies a saved version into another copy of the skill, so the next edit there
// builds on it. Never through a link, in the folder or in any folder between it
// and root; the folder is swapped in whole and keeps its permissions, so a
// private folder stays private, and a file it doesn't have yet takes the
// permissions of the file it is copied from, so a private file stays private too,
// and a folder it doesn't have yet those of the folder it is copied from. With
// expected, the fingerprint the folder held when it was read, the folder it
// moves aside is checked before anything replaces it: one edited since is put
// back (or, when that fails, kept where it was moved), and { changed: <where
// it is> } returned, so no edit is lost to the swap.
const EXPECT_ABSENT = Symbol('expect-absent');

function refreshCopy(root, dir, inv, expected, { expectedRootReal = null, symlinkStopDir = undefined } = {}) {
  if (symlinkStopDir !== undefined && !inspectPathAncestors(dir, symlinkStopDir).ok) return false;
  for (let p = path.dirname(dir); p !== root && p.startsWith(root + path.sep); p = path.dirname(p)) if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  if (expectedRootReal && realPathSafe(root) !== expectedRootReal) return false;
  const at = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (expected === EXPECT_ABSENT && at) return at.isDirectory() && !isLinked(dir) ? { changed: dir } : false;
  if (at && (!at.isDirectory() || isLinked(dir))) return false;
  const tmp = path.join(path.dirname(dir), '.' + path.basename(dir) + '.new-' + process.pid);
  const old = path.join(path.dirname(dir), '.' + path.basename(dir) + '.old-' + process.pid);
  const keep = at ? (at.mode & 0o777) | 0o700 : 0o755;
  const was = (rel, fallback) => (at ? fs.statSync(path.join(dir, rel), { throwIfNoEntry: false })?.mode ?? fallback : fallback) & 0o777;
  const dirPerm = new Map((inv.dirs ?? []).map((d) => [d.path, d.perm]));
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true, mode: 0o755 });
  if (at) fs.chmodSync(tmp, keep);
  for (const f of inv.files) {
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const sub = parts.slice(0, i).join('/');
      if (fs.existsSync(path.join(tmp, sub))) continue;
      fs.mkdirSync(path.join(tmp, sub));
      const own = dirPerm.get(sub) ?? keep;
      const subMode = at && fs.existsSync(path.join(dir, sub)) ? (was(sub, own) & keep) : (own & keep & 0o755);
      fs.chmodSync(path.join(tmp, sub), subMode | 0o700);
    }
    const exec = f.mode === '100755';
    const own = f.perm ?? (exec ? 0o755 : 0o644);
    fs.writeFileSync(path.join(tmp, f.path), f.data, { mode: own });
    if (at) fs.chmodSync(path.join(tmp, f.path), ((exec ? was(f.path, own) | 0o100 : was(f.path, own) & ~0o111) & keep) | 0o600);
  }
  if (at) {
    fs.renameSync(dir, old);
    let now = null;
    try { now = inventory(old, path.basename(dir)).fingerprint; } catch {}
    if (expected !== undefined && now !== expected) {
      fs.rmSync(tmp, { recursive: true, force: true });
      try { fs.renameSync(old, dir); return { changed: dir }; } catch { return { changed: old }; }
    }
  }
  if (expected === EXPECT_ABSENT) {
    const appeared = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (appeared) {
      fs.rmSync(tmp, { recursive: true, force: true });
      return appeared.isDirectory() && !isLinked(dir) ? { changed: dir } : false;
    }
    try {
      fs.renameSync(tmp, dir);
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      const nowAt = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (nowAt) return nowAt.isDirectory() && !isLinked(dir) ? { changed: dir } : false;
      throw e;
    }
    return true;
  }
  fs.renameSync(tmp, dir);
  fs.rmSync(old, { recursive: true, force: true });
  return true;
}

// Writes one skill's record, with any branch move, in one ref transaction, so
// the saves made before a failure stand.
function writeRecord(g, at, name, record, moves = []) {
  writeRecords(g, at, { [name]: record }, moves);
}

function writeRecords(g, at, updates, moves = [], sourceUpdates = null) {
  const nextSkills = { ...at.recs.skills, ...updates };
  const nextSources = sourceUpdates ? { ...(at.recs.sources ?? {}), ...sourceUpdates } : { ...(at.recs.sources ?? {}) };
  const next = { schema: SCHEMA, skills: nextSkills, ...(Object.keys(nextSources).length ? { sources: nextSources } : {}) };
  const blob = g.must(['hash-object', '-w', '--stdin'], { input: JSON.stringify(next, null, 2) + '\n' }).trim();
  const rec = g.must(['commit-tree', mktree(g, [['records.json', { mode: '100644', type: 'blob', oid: blob }]]), '-m', 'gskills records'], {}).trim();
  updateRefs(g, [...moves, [RECORDS, rec, at.recRef]]);
  at.recs.skills = nextSkills;
  at.recs.sources = nextSources;
  at.recRef = rec;
}

// Writes one save: a commit on main and its record, moved together.
function writeSave(g, at, c, inv, record, { subject = null, moves = [], sourceUpdates = null } = {}) {
  const commit = saveOne(g, at.head, c, inv, subject);
  const saved = { ...record, tree: commit?.tree ?? treeOf(g, at.head, c.name) };
  if (commit && at.base !== undefined && !fs.existsSync(pendingFile(g))) fs.writeFileSync(pendingFile(g), (at.base ?? 'empty') + '\n');
  writeRecords(g, at, { [c.name]: saved }, [...(commit ? [[BRANCH, commit.commit, at.head]] : []), ...moves], sourceUpdates);
  if (commit) at.head = commit.commit;
  return { commit, record: saved };
}

function saveTrackedOne(g, head, sourceId, skillName, inv, subjectLine = null) {
  const top = head ? lsTree(g, head + '^{tree}') : new Map();
  const tracked = top.has('tracked') ? lsTree(g, top.get('tracked').oid) : new Map();
  const tree = writeTree(g, inv.files);
  const prev = tracked.get(sourceId)?.oid;
  if (prev === tree) return null;
  const before = new Map(prev ? g.must(['ls-tree', '-r', '-z', prev]).split('\0').filter(Boolean).map((l) => [l.slice(l.indexOf('\t') + 1), l.slice(0, l.indexOf('\t')).split(' ')[2]]) : []);
  const nowFiles = new Map(lsTreeFiles(g, tree));
  const changed = [...new Set([...before.keys(), ...nowFiles.keys()])].filter((p) => before.get(p) !== nowFiles.get(p)).sort();
  tracked.set(sourceId, { mode: '040000', type: 'tree', oid: tree });
  top.set('tracked', { mode: '040000', type: 'tree', oid: mktree(g, tracked) });
  const subject = subjectLine ?? (prev ? 'Save tracked ' : 'Track ') + skillName + ' (' + sourceId + ')';
  const body = changed.slice(0, 20).map((p) => (!before.has(p) ? 'added ' : !nowFiles.has(p) ? 'removed ' : 'changed ') + p).join('\n') + (changed.length > 20 ? '\nand ' + (changed.length - 20) + ' more' : '');
  const commit = g.must(['commit-tree', mktree(g, top), ...(head ? ['-p', head] : []), '-F', '-'], { input: subject + '\n\n' + body + '\n' }).trim();
  return { commit, subject, changed, tree };
}

function writeTrackedSave(g, at, sourceId, skillName, harness, inv, existingRec, { subject = null, moves = [], now = () => Date.now(), keepFingerprint = null } = {}) {
  const commit = saveTrackedOne(g, at.head, sourceId, skillName, inv, subject);
  const savedTree = commit?.tree ?? trackedTreeOf(g, at.head, sourceId);
  const treeChanged = Boolean(savedTree && existingRec?.tree && savedTree !== existingRec.tree);
  const resetUnsentInclude = Boolean(existingRec?.export === 'included' && !existingRec?.export_first_sent_at && treeChanged);
  const prevRev = Number(existingRec?.export_rev) || 0;
  const nextRec = {
    source_id: sourceId,
    kind: 'tracked',
    harness,
    skill: skillName,
    export: resetUnsentInclude ? 'local-only' : (existingRec?.export ?? 'local-only'),
    ...(!resetUnsentInclude && existingRec?.export_repo_id ? { export_repo_id: existingRec.export_repo_id } : {}),
    ...(!resetUnsentInclude && existingRec?.export_included_at ? { export_included_at: existingRec.export_included_at } : {}),
    ...(existingRec?.export_excluded_at ? { export_excluded_at: existingRec.export_excluded_at } : {}),
    ...(!resetUnsentInclude && existingRec?.export_review_id ? { export_review_id: existingRec.export_review_id } : {}),
    ...(!resetUnsentInclude && existingRec?.export_digest ? { export_digest: existingRec.export_digest } : {}),
    ...(!resetUnsentInclude && existingRec?.export_tree ? { export_tree: existingRec.export_tree } : {}),
    ...(existingRec?.export_first_sent_at ? { export_first_sent_at: existingRec.export_first_sent_at } : {}),
    ...(resetUnsentInclude ? { export_rev: prevRev + 1 } : (prevRev ? { export_rev: prevRev } : {})),
    ...(existingRec?.untracked ? { untracked: existingRec.untracked } : {}),
    ...(existingRec?.promoted_to ? { promoted_to: existingRec.promoted_to } : {}),
    tree: savedTree,
    fingerprint: keepFingerprint ?? inv.fingerprint,
    saved_at: new Date(now()).toISOString(),
  };
  if (commit && at.base !== undefined && !fs.existsSync(pendingFile(g))) fs.writeFileSync(pendingFile(g), (at.base ?? 'empty') + '\n');
  writeRecords(g, at, {}, [...(commit ? [[BRANCH, commit.commit, at.head]] : []), ...moves], { [sourceId]: nextRec });
  if (commit) at.head = commit.commit;
  return { commit, record: nextRec };
}

// Saves every unsaved skill of the user's own (or the ones named), one skill at
// a time, making the repository first when there is something to keep. A skill
// edited in one copy is saved from that copy and then copied into the other,
// which still holds what gskills wrote there; the record names that copy only
// once it holds the save, so a save that stops before the copy never reads the
// old copy as a newer edit. One edited differently in both is held with both
// copies, unless from names the copy to keep, and a copy edited while its save
// ran is held, not replaced. With a deadline it lets the first skill it writes
// run to the ceiling, so a session start makes progress where git is slow,
// gives recording a refreshed copy and refreshing the working folder a second
// more, then starts no skill after the deadline and stops a git call at it. Past
// the deadline it leaves the working folder to the next save rather than stop
// git part way through it; out.left names the skills it didn't reach.
function collisionError(command, target, matches) {
  const list = matches.map((m) => m.source_id + (m.path ? ' (' + m.path + ')' : m.kind === 'installed' ? ' (installed skill)' : '')).join(', ');
  const firstId = matches.find((m) => m.source_id && m.source_id !== 'installed')?.source_id ?? matches[0].source_id;
  return new GskillsError('GSKILLS_MINE_TRACK_COLLISION', JSON.stringify(target) + ' matches more than one source: ' + list + '. Nothing was changed; neither registration was updated.', {
    fix: 'gskills mine ' + command + ' ' + firstId + '   (or name one of the source ids above)',
    recovery: 'Nothing was changed; no source registration was modified. Run the command again with one of the source ids listed above.',
    context: {
      name: target,
      matches: matches.map((m) => ({ source_id: m.source_id, kind: m.kind, skill: m.skill ?? m.name ?? target, harness: m.harness ?? null, path: m.path ?? null })),
      expected: 'one matching source',
      actual: matches.map((m) => m.source_id),
      next_action: ['gskills', 'mine', ...command.split(' '), firstId],
      retry_bound: 0,
    },
  });
}

export function save(paths, env, state, only = [], { from = null, deadline = null, ceiling = deadline, now = () => Date.now(), trackState: optTrackState = null, includeTracked = !state?.harnesses?.openclaw, skipProbe = false } = {}) {
  const bin = needGit(env);
  const unlock = takeLock(paths);
  try {
    let armed = false;
    let limitAt = ceiling;
    const limit = deadline ? () => limitAt : null;
    let g = openRepo(paths, env, bin, { save: true, deadline: limit, now });
    const start = g ? headState(g) : { state: 'none', commit: null };
    if (g) refuseHead(g, start);
    const recs = g ? records(g) : { schema: SCHEMA, skills: {}, sources: {} };
    const work = g ? workingState(g, start.commit) : { hand: new Set(), base: null };
    const unchecked = [];
    let list = candidates(paths, state, recs, { deadline: ceiling, unchecked, now });
    const privSources = readPrivateSources(paths);
    const linkedEntries = linkedEntriesOf(paths, recs.sources, privSources);
    const harnessEntries = includeTracked ? enumerateHarnessEntries(paths) : [];
    const onlyTrackedKeys = [];
    if (only.length) {
      const installedNames = new Set(list.map((c) => c.name));
      const matchedInstalled = [];
      const unknown = [];
      for (const target of only) {
        if (target.startsWith('skills/') && NAME.test(target.slice(7))) {
          const skillName = target.slice(7);
          if (installedNames.has(skillName)) matchedInstalled.push(skillName);
          else unknown.push(target);
          continue;
        }
        const hasInstalled = installedNames.has(target);
        if (from) {
          if (hasInstalled) matchedInstalled.push(target);
          else unknown.push(target);
          continue;
        }
        const matches = includeTracked
          ? harnessEntries.filter((e) => {
              const id = resolveTrackedSourceId(paths, e.harness, e.dir, privSources, recs, { createSalt: false }).id;
              if (recs.sources[id]?.untracked || privSources.sources[id]?.untracked) return false;
              if (target === id || target === legacyTrackedSourceId(e.harness, e.dir)) return true;
              if (target === e.name) return classifyHarnessEntry(e.rootDir, e.name, linkedEntries).kind === 'trackable';
              return false;
            })
          : [];
        if ((hasInstalled ? 1 : 0) + matches.length > 1) {
          throw collisionError('save', target, [
            ...(hasInstalled ? [{ source_id: 'skills/' + target, kind: 'installed', skill: target, path: path.join(paths.skills, target) }] : []),
            ...matches.map((e) => ({ source_id: resolveTrackedSourceId(paths, e.harness, e.dir, privSources, recs, { createSalt: false }).id, kind: 'tracked', skill: e.name, harness: e.harness, path: e.dir })),
          ]);
        }
        if (hasInstalled) matchedInstalled.push(target);
        else if (matches.length === 1) onlyTrackedKeys.push(matches[0].key);
        else unknown.push(target);
      }
      if (unknown.length) throw new GskillsError('GSKILLS_USAGE', unknown.join(', ') + ' ' + (unknown.length > 1 ? 'are' : 'is') + ' not a skill of your own in ' + paths.skills + (state.harnesses?.['claude-code'] && !state.harnesses['claude-code'].resolver_only ? ' or ' + pluginSkills(paths) : '') + ' (an unchanged gskills skill is not kept).', { fix: 'gskills mine status   (lists your own skills)' });
      list = list.filter((c) => matchedInstalled.includes(c.name));
    }
    const missing = from ? list.filter((c) => !c.copies[from]).map((c) => c.name) : [];
    if (missing.length) throw new GskillsError('GSKILLS_USAGE', missing.join(', ') + ' has no copy in ' + (from === 'codex' ? paths.skills : pluginSkills(paths)) + ' to keep. Nothing was saved.', { fix: 'gskills mine status   (names the copies of each skill)' });
    const out = { schema: SCHEMA, repository: paths.mine, created: false, saved: [], tracked_saved: [], skipped_folders: [], mapped_links: [], held: [], refused: [], unchanged: [], caught_up: [], pending: Object.entries(recs.skills).filter(([, r]) => r.pending?.state === 'clean' && !r.uninstalled && !r.dropped).map(([n]) => n).sort() };
    if (unchecked.length) out.unchecked = unchecked.length;
    const at = { head: start.commit, recs, recRef: g?.rev(RECORDS) ?? null, base: work.base };
    const trees = savedTrees(g, start.commit);
    const notDone = (fromIdx) => list.slice(fromIdx).filter((x) => !isSaved(trees, x)).map((x) => x.name);
    for (const [i, c] of list.entries()) {
      if (armed && now() >= deadline) { if (notDone(i).length) out.left = notDone(i); break; }
      let landed = null;
      try {
        const { invs, fresh, pick } = readCopies(c, from);
        if (!pick) { out.held.push({ skill: c.name, code: 'GSKILLS_MINE_COPIES_DIFFER', copies: Object.fromEntries(fresh.map((k) => [k, { folder: c.copies[k], copy: hold(paths, c.name, invs[k], k) }])) }); continue; }
        const inv = invs[pick];
        if (inv.problems.length) { out.refused.push({ skill: c.name, code: 'GSKILLS_MINE_ADMISSION', reasons: inv.problems }); continue; }
        if (!from && isSaved(trees, c)) {
          if (only.includes(c.name) || only.includes('skills/' + c.name)) out.unchanged.push(c.name);
          const caught = catchUp(g, at, paths, state, c, invs);
          if (caught.length) out.caught_up.push({ skill: c.name, copies: caught });
          continue;
        }
        const findings = [...nameFindings(c.name), ...checkFiles(inv.files)];
        if (c.rec?.local_only || (c.rec?.export === 'local-only' && c.rec?.local)) {
          const unknownBuildLocal = (k) => k === 'claude-code' && !state.plugin_digests && !c.rec?.copies?.[k];
          const leftOutLocal = new Set(state.skills?.[c.name]?.left_out ?? []);
          const localTargets = Object.entries(copiesOf(paths, state, c.name)).filter(([k, d]) => k !== pick && !unknownBuildLocal(k) && !leftOutLocal.has(k) && !(k === 'codex' && state.follow_overrides?.[c.name]) && (fs.lstatSync(d, { throwIfNoEntry: false }) ? Boolean(invs[k]?.fingerprint) && !invs[k].problems.length && invs[k].fingerprint !== inv.fingerprint && fs.lstatSync(d).isDirectory() && !isLinked(d) : k === 'codex'));
          const alreadyMatched = keptLocalMatch(g, c.name, c.rec, inv.fingerprint);
          if (alreadyMatched && !localTargets.length) {
            if (only.includes(c.name) || only.includes('skills/' + c.name)) out.unchanged.push(c.name);
            continue;
          }
          if (!g) { g = createRepo(paths, env, bin, limit, now); out.created = true; }
          migrateLocalNamespace(g, { followed: c.name === 'followed' });
          let nextRec = c.rec;
          let savedCommit = c.rec?.local?.commit ?? null;
          if (!alreadyMatched) {
            const prev = localRefOf(g, c.name);
            const before = prev.commit;
            const migrating = prev.commit && prev.ref !== LOCAL(c.name);
            const tree = mktree(g, [['skills', { mode: '040000', type: 'tree', oid: mktree(g, [[c.name, { mode: '040000', type: 'tree', oid: writeTree(g, inv.files) }]]) }]]);
            savedCommit = g.must(['commit-tree', tree, ...(before ? ['-p', before] : []), '-F', '-'], { input: 'Save ' + c.name + ' (local-only)\n' }).trim();
            const moves = migrating ? [[LOCAL(c.name), savedCommit, null], [prev.ref, ZERO, before]] : [[LOCAL(c.name), savedCommit, before]];
            const sameLocal = Object.keys(invs).filter((k) => invs[k].fingerprint === inv.fingerprint);
            nextRec = { ...c.rec, export: 'local-only', local_only: true, local: { commit: savedCommit, fingerprint: inv.fingerprint, at: new Date().toISOString() }, copies: { ...c.rec?.copies, ...Object.fromEntries([pick, ...sameLocal].map((k) => [k, inv.fingerprint])) } };
            writeRecord(g, at, c.name, nextRec, moves);
          }
          const refreshedLocal = [];
          for (const [k, d] of localTargets) {
            if (c.fresh[k] && invs[k]?.files.length) hold(paths, c.name, invs[k], k);
            const r = refreshCopy(paths.gskills, d, inv, invs[k]?.fingerprint ?? undefined);
            if (r === true) { refreshedLocal.push(k); continue; }
            if (!r?.changed) continue;
            out.held.push({ skill: c.name, code: 'GSKILLS_MINE_COPIES_DIFFER', copies: { [k]: { folder: d, copy: hold(paths, c.name, inventory(r.changed, c.name), k) } } });
            if (r.changed !== d) fs.rmSync(r.changed, { recursive: true, force: true });
          }
          if (refreshedLocal.length) {
            nextRec = { ...nextRec, copies: { ...nextRec?.copies, ...Object.fromEntries(refreshedLocal.map((k) => [k, inv.fingerprint])) } };
            writeRecord(g, at, c.name, nextRec);
          }
          if (!alreadyMatched || refreshedLocal.length) {
            out.saved.push({ skill: c.name, kind: c.kind, local_only: true, from: copyLabel(state, pick), commit: savedCommit, subject: 'Save ' + c.name + ' (local-only)', changed: !alreadyMatched, refreshed: refreshedLocal.map((k) => copyLabel(state, k)) });
          } else if (only.includes(c.name) || only.includes('skills/' + c.name)) {
            out.unchanged.push(c.name);
          }
          continue;
        }
        if (findings.length) { if (!keptLocalMatch(g, c.name, c.rec, inv.fingerprint)) out.held.push({ skill: c.name, code: 'GSKILLS_MINE_FLAGGED', findings, copy: hold(paths, c.name, inv) }); continue; }
        if (work.hand.has(c.name)) { out.refused.push({ skill: c.name, code: 'GSKILLS_MINE_DIRTY', reasons: ['skills/' + c.name + ' in ' + paths.mine + ' was changed by hand'] }); continue; }
        const unknownBuild = (k) => k === 'claude-code' && !state.plugin_digests && !c.rec?.copies?.[k];
        const leftOut = new Set(state.skills?.[c.name]?.left_out ?? []);
        const targets = Object.entries(copiesOf(paths, state, c.name)).filter(([k, d]) => k !== pick && !unknownBuild(k) && !leftOut.has(k) && !(k === 'codex' && state.follow_overrides?.[c.name]) && (fs.lstatSync(d, { throwIfNoEntry: false }) ? Boolean(invs[k]?.fingerprint) && !invs[k].problems.length && invs[k].fingerprint !== inv.fingerprint && fs.lstatSync(d).isDirectory() && !isLinked(d) : k === 'codex'));
        for (const [k] of targets) if (c.fresh[k] && invs[k]?.files.length) hold(paths, c.name, invs[k], k);
        const same = Object.keys(invs).filter((k) => invs[k].fingerprint === inv.fingerprint);
        if (!g) { g = createRepo(paths, env, bin, limit, now); out.created = true; }
        const storedSkillRec = at.recs.skills[c.name];
        const storedExport = Object.fromEntries(['export', 'export_excluded_at'].filter((k) => storedSkillRec?.[k]).map((k) => [k, storedSkillRec[k]]));
        const { commit, record } = writeSave(g, at, c, inv, { kind: c.kind, ...c.base, ...Object.fromEntries(['pending', 'base_ref', 'declined'].filter((k) => c.rec?.[k]).map((k) => [k, c.rec[k]])), ...storedExport, fingerprint: inv.fingerprint, copies: { ...c.rec?.copies, ...Object.fromEntries([pick, ...same].map((k) => [k, inv.fingerprint])) } });
        if (commit) landed = { skill: c.name, kind: c.kind, from: copyLabel(state, pick), commit: commit.commit, subject: commit.subject, changed: commit.changed, refreshed: [] };
        limitAt = ceiling && ceiling + 1000;
        fs.mkdirSync(paths.skills, { recursive: true });
        const moved = targets.filter(([k, d]) => fs.lstatSync(d, { throwIfNoEntry: false }) && inventory(d, c.name).fingerprint !== (invs[k]?.fingerprint ?? null));
        if (moved.length) out.held.push({ skill: c.name, code: 'GSKILLS_MINE_COPIES_DIFFER', copies: Object.fromEntries(moved.map(([k, d]) => [k, { folder: d, copy: hold(paths, c.name, inventory(d, c.name), k) }])) });
        const refreshed = [];
        for (const [k, d] of targets) {
          if (moved.some(([m]) => m === k)) continue;
          const r = refreshCopy(paths.gskills, d, inv, invs[k]?.fingerprint ?? undefined);
          if (r === true) { refreshed.push(k); continue; }
          if (!r?.changed) continue;
          out.held.push({ skill: c.name, code: 'GSKILLS_MINE_COPIES_DIFFER', copies: { [k]: { folder: d, copy: hold(paths, c.name, inventory(r.changed, c.name), k) } } });
          if (r.changed !== d) fs.rmSync(r.changed, { recursive: true, force: true });
        }
        if (refreshed.length) writeRecord(g, at, c.name, { ...record, copies: { ...record.copies, ...Object.fromEntries(refreshed.map((k) => [k, inv.fingerprint])) } });
        if (landed) out.saved.push({ ...landed, refreshed: refreshed.map((k) => copyLabel(state, k)) });
        else out.unchanged.push(c.name);
        landed = null;
        armed = Boolean(deadline);
        limitAt = deadline;
      } catch (e) {
        if (e.code !== 'GSKILLS_MINE_SLOW') throw e;
        if (landed) out.saved.push(landed);
        if (notDone(landed ? i + 1 : i).length) out.left = notDone(landed ? i + 1 : i);
        break;
      }
    }

    if (includeTracked && (!only.length || onlyTrackedKeys.length)) {
      const fullWalk = !only.length;
      const trackState = optTrackState ?? readTrackState(paths);
      const byKey = new Map(harnessEntries.map((e) => [e.key, e]));
      const budgetAlreadySpent = Boolean(deadline && ((armed && now() >= deadline) || (!armed && ceiling && now() >= ceiling)));
      const logProbe = fullWalk && !skipProbe && !budgetAlreadySpent
        ? probeGbrainSaveLog(paths, env, trackState, { deadline: limit ? limit() : null, now })
        : { supported: trackState.save_log.supported, probed: false, priorityKeys: [], nextCursor: trackState.save_log.cursor, gap: trackState.save_log.gap, bin_sig: trackState.save_log.bin_sig, probed_at: trackState.save_log.last_probed_at, timeout_until: trackState.save_log.timeout_until ?? null };
      const prevInProg = fullWalk ? trackState.walk.in_progress : null;
      const inProg = fullWalk && deadline ? prevInProg : null;
      const startedAt = inProg?.started_at ?? new Date(now()).toISOString();
      let resumeAfter = inProg?.resume_after ?? null;
      const batchCursor = logProbe.probed && logProbe.supported
        ? (logProbe.nextCursor ?? prevInProg?.save_log_batch_cursor ?? trackState.save_log.cursor ?? null)
        : (prevInProg?.save_log_batch_cursor ?? trackState.save_log.cursor ?? null);
      const freshPriority = fullWalk && logProbe.probed && logProbe.supported && (!inProg || logProbe.gap || logProbe.nextCursor !== inProg.save_log_batch_cursor)
        ? logProbe.priorityKeys
        : [];
      const priorityKeys = fullWalk
        ? [...new Set([...(inProg?.priority_remaining ?? []), ...freshPriority])].filter((k) => byKey.has(k))
        : onlyTrackedKeys.filter((k) => byKey.has(k));
      const remainingPriority = [...priorityKeys];
      const regularItems = fullWalk
        ? harnessEntries.filter((e) => !resumeAfter || e.key > resumeAfter)
        : [];
      const queue = [
        ...priorityKeys.map((k) => ({ item: byKey.get(k), priority: true })),
        ...regularItems.map((item) => ({ item, priority: false })),
      ];
      const visited = new Set();
      let privDirty = false;
      let walkCutOff = false;
      let checkedCount = inProg?.folders_checked ?? 0;
      let trackedTrees = null;
      for (const step of queue) {
        const { item, priority } = step;
        if (visited.has(item.key)) {
          if (priority) {
            const idx = remainingPriority.indexOf(item.key);
            if (idx >= 0) remainingPriority.splice(idx, 1);
          } else {
            resumeAfter = item.key;
          }
          continue;
        }
        if (deadline && ((armed && now() >= deadline) || (!armed && ceiling && now() >= ceiling))) {
          walkCutOff = true;
          break;
        }
        try {
          const cls = classifyHarnessEntry(item.rootDir, item.name, linkedEntries);
          if (cls.kind === 'mapped-link') {
            out.mapped_links.push({ path: cls.dir, source_id: cls.link.source_id, name: cls.name, harness: item.harness });
          } else if (cls.kind === 'skipped') {
            out.skipped_folders.push({ path: cls.dir, name: cls.name, harness: item.harness, reason: cls.reason, detail: cls.detail });
          } else if (cls.kind === 'unreadable') {
            const resolvedId = resolveTrackedSourceId(paths, item.harness, item.dir, privSources, at.recs, { createSalt: true });
            const sourceId = resolvedId.id;
            if (resolvedId.saltCreated) privDirty = true;
            const rec = at.recs.sources?.[sourceId];
            const priv = privSources.sources[sourceId];
            if (!rec?.untracked && !priv?.untracked) {
              out.refused.push({ skill: item.name, source_id: sourceId, harness: item.harness, tracked: true, code: 'GSKILLS_MINE_ADMISSION', reasons: [cls.detail], ...(rec?.tree ? { registered: true } : {}) });
            }
          } else if (cls.kind === 'trackable') {
            const resolvedId = resolveTrackedSourceId(paths, item.harness, item.dir, privSources, at.recs, { createSalt: true });
            const sourceId = resolvedId.id;
            if (resolvedId.saltCreated) privDirty = true;
            const rec = at.recs.sources?.[sourceId];
            const priv = privSources.sources[sourceId];
            const curRootReal = item.rootReal ?? realPathSafe(item.rootDir) ?? path.resolve(item.rootDir);
            if (!rec?.untracked && !priv?.untracked) {
              const extCheck = inspectExternalRoot(paths, item.rootDir);
              if (!extCheck.ok) {
                out.refused.push({ skill: item.name, source_id: sourceId, harness: item.harness, tracked: true, code: 'GSKILLS_MINE_ADMISSION', reasons: [extCheck.reason], ...(rec?.tree ? { registered: true } : {}) });
              } else if (priv?.root_real && curRootReal !== priv.root_real) {
                out.refused.push({ skill: item.name, source_id: sourceId, harness: item.harness, tracked: true, code: 'GSKILLS_MINE_ADMISSION', reasons: ['harness root ' + item.rootDir + ' no longer resolves to its registered location'], ...(rec?.tree ? { registered: true } : {}) });
              } else {
              if (!trackedTrees) trackedTrees = savedTrees(g, at.head, 'tracked');
              let inv;
              try { inv = inventory(item.dir, item.name); }
              catch (ioErr) {
                out.refused.push({ skill: item.name, source_id: sourceId, harness: item.harness, tracked: true, code: 'GSKILLS_MINE_ADMISSION', reasons: ['unreadable (' + (ioErr.code ?? ioErr.message) + ')'], ...(rec?.tree ? { registered: true } : {}) });
                inv = null;
              }
              if (inv) {
              const curTree = trackedTrees.get(sourceId) ?? trackedTreeOf(g, at.head, sourceId);
              const ensurePrivTracked = () => {
                if (priv?.kind === 'tracked' && priv.harness === item.harness && priv.skill === item.name && priv.path === item.dir && priv.root_real === curRootReal && !priv.untracked) return;
                privSources.sources[sourceId] = { kind: 'tracked', harness: item.harness, skill: item.name, path: item.dir, root_real: curRootReal };
                privDirty = true;
              };
              if (rec?.kind === 'tracked' && rec.fingerprint === inv.fingerprint && curTree && curTree === rec.tree && !inv.problems.length) {
                ensurePrivTracked();
                if (only.length) out.unchanged.push(sourceId);
              } else if (inv.problems.length) {
                ensurePrivTracked();
                out.refused.push({ skill: item.name, source_id: sourceId, harness: item.harness, tracked: true, code: 'GSKILLS_MINE_ADMISSION', reasons: inv.problems, ...(rec?.tree ? { registered: true } : {}) });
              } else {
                const findings = [...nameFindings(item.name), ...checkFiles(inv.files)];
                if (findings.length) {
                  const copy = hold(paths, 'tracked-' + sourceId, inv);
                  ensurePrivTracked();
                  out.held.push({ skill: item.name, source_id: sourceId, harness: item.harness, tracked: true, code: 'GSKILLS_MINE_FLAGGED', findings, copy });
                  armed = Boolean(deadline);
                  limitAt = deadline;
                } else if (work.hand.has('tracked/' + sourceId)) {
                  out.refused.push({ skill: item.name, source_id: sourceId, harness: item.harness, tracked: true, code: 'GSKILLS_MINE_DIRTY', reasons: ['tracked/' + sourceId + ' in ' + paths.mine + ' was changed by hand'] });
                } else {
                  if (!g) { g = createRepo(paths, env, bin, limit, now); out.created = true; }
                  const { commit, record } = writeTrackedSave(g, at, sourceId, item.name, item.harness, inv, rec, { now });
                  if (record?.tree) trackedTrees.set(sourceId, record.tree);
                  ensurePrivTracked();
                  if (commit) out.tracked_saved.push({ skill: item.name, source_id: sourceId, harness: item.harness, path: item.dir, kind: 'tracked', commit: commit.commit, subject: commit.subject, changed: commit.changed, is_new: !rec?.tree });
                  else if (only.length) out.unchanged.push(sourceId);
                  armed = Boolean(deadline);
                  limitAt = deadline;
                }
              }
              }
              }
            }
          }
          visited.add(item.key);
          checkedCount++;
          if (priority) {
            const idx = remainingPriority.indexOf(item.key);
            if (idx >= 0) remainingPriority.splice(idx, 1);
          } else {
            resumeAfter = item.key;
          }
          if (deadline && now() >= deadline) {
            armed = true;
            limitAt = deadline;
          }
        } catch (e) {
          if (e.code !== 'GSKILLS_MINE_SLOW') throw e;
          walkCutOff = true;
          break;
        }
      }
      if (privDirty) writePrivateSources(paths, privSources);
      if (fullWalk) {
        trackState.save_log.supported = logProbe.supported;
        trackState.save_log.gap = logProbe.gap;
        trackState.save_log.bin_sig = logProbe.bin_sig;
        trackState.save_log.timeout_until = logProbe.timeout_until ?? null;
        if (logProbe.probed_at) trackState.save_log.last_probed_at = logProbe.probed_at;
        if (walkCutOff) {
          trackState.walk.in_progress = { started_at: startedAt, resume_after: resumeAfter, priority_remaining: remainingPriority, save_log_batch_cursor: batchCursor, folders_checked: checkedCount };
          trackState.walk.last_walk_status = 'partial';
          trackState.walk.folders_checked = checkedCount;
          if (remainingPriority.length === 0 && batchCursor !== null) trackState.save_log.cursor = batchCursor;
          out.walk_partial = true;
          out.walk_resume_after = resumeAfter;
        } else {
          trackState.walk.in_progress = null;
          trackState.walk.last_walk_status = 'completed';
          trackState.walk.last_completed_at = new Date(now()).toISOString();
          trackState.walk.folders_checked = checkedCount;
          if (batchCursor !== null && (logProbe.probed || prevInProg?.save_log_batch_cursor)) trackState.save_log.cursor = batchCursor;
        }
        writeTrackState(paths, trackState);
        out.track_state = trackState;
      }
    }

    const head = at.head;
    const late = armed && now() >= deadline;
    const notYet = 'not refreshed yet: the session-start save ran out of time, and the next save refreshes it';
    limitAt = ceiling && ceiling + 1000;
    try {
      const checkoutPaths = [...out.saved.map((s) => 'skills/' + s.skill), ...out.tracked_saved.map((s) => 'tracked/' + s.source_id)];
      if (g && head && work.base === undefined && checkoutPaths.length) {
        const r = g.git(['checkout', '-q', '--no-overlay', head, '--', ...checkoutPaths]);
        out.working_folder = r.status === 0 ? 'refreshed' : 'not refreshed: ' + r.stderr.slice(0, 200);
      } else if (g && head && work.base !== undefined && work.base !== head) {
        const r = late ? null : g.git(['read-tree', '-m', '-u', ...(work.base ? [work.base] : []), head]);
        out.working_folder = !r ? notYet : r.status === 0 ? 'refreshed' : 'not refreshed: ' + r.stderr.slice(0, 200);
      }
    } catch (e) {
      if (e.code !== 'GSKILLS_MINE_SLOW') throw e;
      out.working_folder = notYet;
    }
    if (g && !out.working_folder?.startsWith('not')) fs.rmSync(pendingFile(g), { force: true });
    return out;
  } finally { unlock(); }
}

// Collects all known tracked and linked sources (from git records, local
// private source map, and live harness folders) without modifying anything.
function collectSources(paths, recs, privSources) {
  const linkedEntries = linkedEntriesOf(paths, recs.sources, privSources);
  const harnessEntries = enumerateHarnessEntries(paths);
  const skipped = [];
  const mappedByLink = new Map();
  const liveById = new Map();
  const unreadableById = new Map();
  for (const e of harnessEntries) {
    const cls = classifyHarnessEntry(e.rootDir, e.name, linkedEntries);
    if (cls.kind === 'mapped-link') {
      const arr = mappedByLink.get(cls.link.source_id) ?? [];
      arr.push(cls.dir);
      mappedByLink.set(cls.link.source_id, arr);
    } else if (cls.kind === 'skipped') {
      skipped.push({ path: cls.dir, name: cls.name, harness: e.harness, reason: cls.reason, detail: cls.detail });
    } else if (cls.kind === 'unreadable') {
      const id = resolveTrackedSourceId(paths, e.harness, e.dir, privSources, recs, { createSalt: false }).id;
      unreadableById.set(id, { source_id: id, harness: e.harness, skill: e.name, path: e.dir, rootReal: e.rootReal, detail: cls.detail });
    } else if (cls.kind === 'trackable') {
      const id = resolveTrackedSourceId(paths, e.harness, e.dir, privSources, recs, { createSalt: false }).id;
      liveById.set(id, { source_id: id, harness: e.harness, skill: e.name, path: e.dir, rootReal: e.rootReal });
    }
  }
  const ids = new Set([...Object.keys(recs.sources ?? {}), ...Object.keys(privSources.sources ?? {}), ...liveById.keys(), ...unreadableById.keys()]);
  const sources = [];
  for (const id of [...ids].sort()) {
    const rec = recs.sources?.[id];
    const priv = privSources.sources?.[id];
    const live = liveById.get(id);
    const unreadable = unreadableById.get(id);
    const kind = rec?.kind ?? priv?.kind ?? (live || unreadable ? 'tracked' : null);
    if (!kind) continue;
    if (kind === 'linked') {
      const linkPath = priv?.path ?? null;
      const exists = Boolean(linkPath && fs.existsSync(linkPath) && fs.statSync(linkPath).isDirectory());
      const untracked = Boolean(rec?.untracked || priv?.untracked);
      const discovered = exists ? discoverLinkedSkills(linkPath).map((s) => s.name) : priv?.skills ?? rec?.skills ?? [];
      sources.push({
        source_id: id,
        kind: 'linked',
        name: priv?.name ?? rec?.name ?? (linkPath ? path.basename(linkPath) : id),
        path: linkPath,
        storage: 'history only',
        load: Boolean(rec?.load ?? priv?.load),
        is_git_repo: Boolean(rec?.is_git_repo ?? (linkPath && fs.existsSync(path.join(linkPath, '.git')))),
        export: rec?.export ?? 'local-only',
        export_repo_id: rec?.export_repo_id ?? null,
        export_included_at: rec?.export_included_at ?? null,
        export_excluded_at: rec?.export_excluded_at ?? null,
        rec,
        state: untracked ? 'untracked' : exists ? 'linked' : 'missing',
        skills: discovered,
        mapped_harness_links: (mappedByLink.get(id) ?? []).sort(),
      });
      continue;
    }
    const harness = rec?.harness ?? priv?.harness ?? live?.harness ?? unreadable?.harness ?? null;
    const skill = rec?.skill ?? priv?.skill ?? live?.skill ?? unreadable?.skill ?? null;
    const livePath = live?.path ?? unreadable?.path ?? resolveSourcePath(paths, { source_id: id, kind: 'tracked', harness, skill }, privSources);
    sources.push({
      source_id: id,
      kind: 'tracked',
      skill,
      harness,
      path: livePath,
      rootReal: live?.rootReal ?? unreadable?.rootReal ?? null,
      storage: 'history only',
      export: rec?.export ?? 'local-only',
      export_repo_id: rec?.export_repo_id ?? null,
      export_included_at: rec?.export_included_at ?? null,
      export_excluded_at: rec?.export_excluded_at ?? null,
      rec,
      priv,
      live: Boolean(live),
      unreadable: unreadable?.detail ?? null,
      untracked: Boolean(rec?.untracked || priv?.untracked),
    });
  }
  return { sources, skipped };
}

// What gskills mine status reports. It only reads: it never makes the
// repository, takes the lock or saves.
export function status(paths, env, state, { includeHost = true } = {}) {
  const bin = which('git', env);
  const g = bin ? openRepo(paths, env, bin) : null;
  const head = g ? headState(g) : null;
  const recs = g ? records(g) : { schema: SCHEMA, skills: {}, sources: {} };
  const edited = g ? workingState(g, head.commit).hand : new Set();
  const trees = savedTrees(g, head?.commit);
  const trackedTrees = savedTrees(g, head?.commit, 'tracked');
  const skills = candidates(paths, state, recs).map((c) => {
    const stored = recs.skills[c.name];
    const savedLocalCommit = c.rec?.['local']?.commit ?? null;
    const s = { name: c.name, kind: c.kind, ...c.base, ...(savedLocalCommit ? { local_commit: savedLocalCommit } : {}), ...(stored?.export ? { export: stored.export } : {}), ...(stored?.export_excluded_at ? { export_excluded_at: stored.export_excluded_at } : {}), ...(c.rec?.pending ? { pending_merge: c.rec.pending } : {}) };
    if (g && head.commit) {
      const [commit, date] = g.git(['log', '-1', '--format=%H%x1f%aI', head.commit, '--', 'skills/' + c.name]).stdout.trim().split('\x1f');
      if (commit) Object.assign(s, { commit, saved_at: date });
    }
    const { invs, fresh, pick } = readCopies(c, null);
    if (!pick) return { ...s, state: 'copies-differ', code: 'GSKILLS_MINE_COPIES_DIFFER', copies: Object.fromEntries(fresh.map((k) => [k, c.copies[k]])) };
    const inv = invs[pick];
    if (inv.problems.length) return { ...s, state: 'refused', code: 'GSKILLS_MINE_ADMISSION', reasons: inv.problems };
    if ((c.rec?.local_only || (c.rec?.export === 'local-only' && c.rec?.local)) && keptLocalMatch(g, c.name, c.rec, inv.fingerprint)) {
      const localFindings = [...nameFindings(c.name), ...checkFiles(inv.files)];
      return { ...s, state: 'local', local_only: true, export: 'local-only', local: { ref: localRefOf(g, c.name).ref, commit: c.rec.local.commit }, findings: localFindings };
    }
    if (isSaved(trees, c)) return { ...s, state: 'saved', fingerprint: inv.fingerprint };
    const findings = [...nameFindings(c.name), ...checkFiles(inv.files)];
    if (findings.length && keptLocalMatch(g, c.name, c.rec, inv.fingerprint)) return { ...s, state: 'local', local: { ref: localRefOf(g, c.name).ref, commit: c.rec.local.commit }, findings };
    if (findings.length) return { ...s, state: 'flagged', code: 'GSKILLS_MINE_FLAGGED', findings };
    if (edited.has(c.name)) return { ...s, state: 'hand-edited', code: 'GSKILLS_MINE_DIRTY' };
    return { ...s, state: 'unsaved', changed_in: fresh.map((k) => copyLabel(state, k)) };
  });
  const onOpenclaw = Boolean(state.harnesses?.openclaw);
  const trackState = readTrackState(paths);
  const privSources = readPrivateSources(paths);
  const { sources: rawSources, skipped: skipped_folders } = onOpenclaw
    ? { sources: [], skipped: [] }
    : collectSources(paths, recs, privSources);
  const applyExportConsent = (out, rec) => {
    if (rec?.export !== 'included' || rec?.export_first_sent_at) return out;
    const check = verifyExportConsent(paths, g, head?.commit ?? null, rec, privSources);
    if (check.ok) return out;
    return { ...out, export: 'local-only', export_repo_id: null, export_included_at: null, export_stale: true, export_stale_reason: check.reason };
  };
  const tracked_sources = rawSources.map((src) => {
    if (src.kind === 'linked') {
      const { rec, ...linkedOut } = src;
      return applyExportConsent(linkedOut, rec);
    }
    const { rec, priv, live, unreadable, untracked, rootReal, ...base } = src;
    const out = applyExportConsent({ ...base, commit: null, saved_at: rec?.saved_at ?? null }, rec);
    if (g && head.commit) {
      const [commit, date] = g.git(['log', '-1', '--format=%H%x1f%aI', head.commit, '--', 'tracked/' + src.source_id]).stdout.trim().split('\x1f');
      if (commit) { out.commit = commit; out.saved_at = date; }
    }
    if (untracked) return { ...out, state: 'untracked', ...(rec?.promoted_to ? { promoted_to: rec.promoted_to } : {}) };
    const extCheck = src.path ? inspectExternalRoot(paths, path.dirname(src.path)) : { ok: true };
    if (!extCheck.ok) {
      return { ...out, state: 'refused', code: 'GSKILLS_MINE_ADMISSION', reasons: [extCheck.reason] };
    }
    if (priv?.root_real && rootReal && rootReal !== priv.root_real) {
      return { ...out, state: 'refused', code: 'GSKILLS_MINE_ADMISSION', reasons: ['harness root ' + path.dirname(src.path) + ' no longer resolves to its registered location'] };
    }
    if (unreadable) return { ...out, state: 'refused', code: 'GSKILLS_MINE_ADMISSION', reasons: [unreadable] };
    if (!live || !src.path || !fs.existsSync(src.path)) return { ...out, state: 'missing' };
    let inv;
    try { inv = inventory(src.path, src.skill); }
    catch (ioErr) { return { ...out, state: 'refused', code: 'GSKILLS_MINE_ADMISSION', reasons: ['unreadable (' + (ioErr.code ?? ioErr.message) + ')'] }; }
    if (inv.problems.length) return { ...out, state: 'refused', code: 'GSKILLS_MINE_ADMISSION', reasons: inv.problems };
    const findings = [...nameFindings(src.skill), ...checkFiles(inv.files)];
    if (findings.length) return { ...out, state: 'flagged', code: 'GSKILLS_MINE_FLAGGED', findings };
    if (edited.has('tracked/' + src.source_id)) return { ...out, state: 'hand-edited', code: 'GSKILLS_MINE_DIRTY' };
    if (rec?.tree && trackedTrees.get(src.source_id) === rec.tree && rec.fingerprint === inv.fingerprint) return { ...out, state: 'saved', fingerprint: inv.fingerprint };
    return { ...out, state: 'unsaved' };
  });
  const tracking = {
    last_completed_walk: trackState.walk.last_completed_at ?? null,
    walk_in_progress: Boolean(trackState.walk.in_progress),
    resume_after: trackState.walk.in_progress?.resume_after ?? null,
    save_log: {
      supported: trackState.save_log.supported ?? null,
      cursor: trackState.save_log.cursor ?? null,
      gap: trackState.save_log.gap ?? null,
      last_probed_at: trackState.save_log.last_probed_at ?? null,
    },
  };
  let held = [];
  try { held = fs.readdirSync(paths.held).sort().map((n) => ({ skill: n, copies: fs.readdirSync(path.join(paths.held, n)).filter((d) => !d.startsWith('.')).sort(byAge).map((d) => path.join(paths.held, n, d)) })); } catch {}
  const home = paths.home;
  const kept = readDir(home).filter((n) => n.startsWith('gskills-kept-')).sort().map((n) => path.join(home, n));
  const host = onOpenclaw && includeHost ? { ...hostStatus(paths, env, { g }), pending_restores: inspectPendingHostRestoreOps(paths, { includePaths: false, env }) } : undefined;
  return { schema: SCHEMA, ...(onOpenclaw ? { openclaw: true, host } : {}), repository: paths.mine, exists: Boolean(g), git: Boolean(bin), autosave: autosaveOn(paths) ? 'on' : 'off', head: head && { state: head.state, commit: head.commit ?? null }, skills, tracking, tracked_sources, skipped_folders, held, kept_by_uninstall: kept };
}

function hasHostSetupMismatch(paths, env, expectedSetup = null) {
  if (expectedSetup && checkSetupMismatch(expectedSetup, env).mismatch) return true;
  const rootsRes = readHostRoots(paths);
  if (rootsRes.status === 'ok' && checkHostRootsStale(rootsRes.doc, env).setupMismatch) return true;
  return false;
}

export function saveHost(paths, env, opts = {}) {
  checkHostOwnership(paths, opts);
  refuseHostOverlap(paths, env, null, opts.expectedSetup ?? null);
  if (hasHostSetupMismatch(paths, env, opts.expectedSetup ?? null)) {
    return captureHost(paths, env, {
      ...opts,
      openRepoFn: openRepo,
      createRepoFn: createRepo,
    });
  }
  fs.mkdirSync(paths.gskills, { recursive: true });
  const unlock = takeLock(paths);
  try {
    const res = captureHost(paths, env, {
      ...opts,
      openRepoFn: openRepo,
      createRepoFn: createRepo,
    });
    if (res.exit_code === 0 && opts.recordSuccess !== false) {
      const changed = res.saved.length > 0 || res.deleted.length > 0 || res.roots_refreshed;
      const shouldRecord = Boolean(opts.scheduled)
        || opts.recordUnchangedState !== false
        || changed
        || !readHostSaveState(paths).last_success_at;
      if (shouldRecord) {
        recordHostSaveSuccess(paths, {
          scheduled: Boolean(opts.scheduled),
          intervalMinutes: opts.intervalMinutes ?? null,
          now: opts.now ?? (() => Date.now()),
        });
      }
    }
    return res;
  } finally {
    unlock();
  }
}

// Capture-only automatic save called before OpenClaw install, upgrade,
// add, remove, level, rollback, and uninstall. Never fetches or places channels
// and never changes the caller's exit status (2B, 2F, 2N).
export function autoCaptureOpenclaw(paths, env, state, { log = () => {}, includeScheduleHint = false, ocSetup = null } = {}) {
  if (!autosaveOn(paths)) return { ran: false, capture_only: true, skipped: 'mine_off' };
  if (!which('git', env)) return { ran: false, capture_only: true, skipped: 'no_git' };
  const expectedSetup = ocSetup ?? state?.harnesses?.openclaw ?? null;
  try {
    checkHostOwnership(paths);
    refuseHostOverlap(paths, env, null, expectedSetup);
  } catch (e) {
    const code = e?.code ?? 'GSKILLS_USAGE';
    log('Host skills: automatic save skipped (' + code + '): ' + (e?.message ?? String(e)));
    return { ran: false, capture_only: true, code, error: e?.message ?? String(e) };
  }
  let stage0Saved = [];
  let setupMismatch = false;
  try {
    setupMismatch = hasHostSetupMismatch(paths, env, expectedSetup);
  } catch (e) {
    log('Host skills: setup check skipped (' + (e?.code ?? 'error') + '): ' + (e?.message ?? String(e)) + '.');
    setupMismatch = true;
  }
  if (state?.skills && !setupMismatch) {
    let journalOk = true;
    try {
      const j = readJson(paths.journal, null);
      if (j?.status === 'running' || j?.status === 'failed') journalOk = false;
    } catch { journalOk = false; }
    if (journalOk) {
      try {
        const emptyRecs = { schema: SCHEMA, skills: {}, sources: {} };
        const hasStage0Branch = readGitRefDirect(paths.mine, BRANCH) !== null;
        if (hasStage0Branch || candidates(paths, state, emptyRecs).length > 0) {
          const r0 = save(paths, env, state, [], { includeTracked: false });
          stage0Saved = r0.saved.map((s) => s.skill);
        }
      } catch (e) {
        log('Installed skills: automatic save skipped (' + (e?.code ?? 'error') + '): ' + (e?.message ?? String(e)) + '.');
      }
    }
  }
  if (!hostCaptureOn(paths, env)) {
    const skipped = hostCaptureEnvOff(env) ? 'env_off' : 'host_off';
    return { ran: stage0Saved.length > 0, capture_only: true, skipped, stage0_saved: stage0Saved };
  }
  try {
    const res = saveHost(paths, env, { expectedSetup, recordUnchangedState: false });
    const out = hostResultToMineSave(res, { stage0Saved, includeScheduleHint });
    log(out.summary);
    return out;
  } catch (e) {
    const code = e?.code ?? 'GSKILLS_MINE_COMMIT_FAILED';
    const msg = e?.message ?? String(e);
    log('Host skills: automatic capture skipped (' + code + '): ' + msg + ' (' + HOST_DOCS_LINK + ').');
    return {
      ran: true,
      capture_only: true,
      outcome: 'error',
      exit_code: e?.exit ?? 1,
      code,
      message: msg,
      stage0_saved: stage0Saved,
      docs: HOST_DOCS_LINK,
    };
  }
}

function hostTargetAmbiguityError(command, target, matches, installedMatch = false) {
  const shownTarget = typeof target === 'string' && target.startsWith('host/') ? safeHostKey(target) : safeDetail(String(target ?? ''));
  const opts = [
    ...(installedMatch ? ['skills/' + shownTarget] : []),
    ...matches.map((m) => safeHostKey(typeof m === 'string' ? m : m.key)),
  ];
  const firstArg = opts[0]?.startsWith('host/') ? shellSafeHostKeyArg(opts[0]) : opts[0];
  return new GskillsError('GSKILLS_MINE_TRACK_COLLISION', JSON.stringify(shownTarget) + ' matches more than one skill: ' + opts.join(', ') + '. Pass the full path.', {
    fix: 'gskills mine ' + command + ' ' + firstArg + '   (or one of: ' + opts.join(', ') + ')',
    context: {
      name: shownTarget,
      matches: opts,
      expected: 'one matching skill',
      actual: opts,
      next_action: ['gskills', 'mine', command, opts[0]],
      retry_bound: 0,
    },
  });
}

function hasStage0SkillOrHeld(paths, env, name, g = null) {
  if (!name || !NAME.test(name)) return false;
  if (fs.existsSync(path.join(paths.skills, name)) || fs.existsSync(path.join(paths.held, name))) return true;
  if (g) {
    const head = g.rev(BRANCH);
    if (head && g.git(['log', '-1', '--format=%H', head, '--', 'skills/' + name]).stdout.trim()) return true;
  }
  return false;
}

function parseExplicitStage0Target(raw) {
  if (typeof raw !== 'string') return { explicitSkill: null, explicitTracked: null };
  if (raw.startsWith('skills/') && NAME.test(raw.slice(7))) return { explicitSkill: raw.slice(7), explicitTracked: null };
  if (raw.startsWith('tracked/') && SOURCE_ID_RE.test(raw.slice(8))) return { explicitSkill: null, explicitTracked: raw.slice(8) };
  return { explicitSkill: null, explicitTracked: null };
}

export function versions(paths, env, skill, { source = null } = {}) {
  const isHostPath = typeof skill === 'string' && skill.startsWith('host/');
  const { explicitSkill, explicitTracked } = parseExplicitStage0Target(skill);
  const isExplicitStage0 = Boolean(explicitSkill || explicitTracked);
  const effectiveSkill = explicitSkill ?? explicitTracked ?? skill;
  if (source !== null && source !== 'host') {
    throw new GskillsError('GSKILLS_USAGE', '--source takes host (got ' + JSON.stringify(source) + ').', {
      fix: 'gskills mine log [--source host] [<skill | host/<label>/<path>>]',
    });
  }
  if (isHostPath) {
    if (!isValidHostKey(skill)) {
      throw new GskillsError('GSKILLS_USAGE', 'Invalid host path ' + JSON.stringify(safeHostKey(skill)) + '.', {
        fix: 'gskills mine log host/<label>/<path>   (gskills mine log --source host lists saved host skills)',
      });
    }
  } else if (skill !== undefined && !isExplicitStage0 && !NAME.test(skill) && !SOURCE_ID_RE.test(skill) && source !== 'host') {
    // Allow non-slug frontmatter names when host history exists (resolved below).
    if (/[\x00-\x1f\x7f]/.test(skill) || !skill.trim()) {
      throw new GskillsError('GSKILLS_USAGE', JSON.stringify(safeDetail(skill)) + ' is not a skill name, source id, or host path.', { fix: 'gskills mine log [<skill | source-id | host/<label>/<path>>]' });
    }
  }
  const bin = needGit(env);
  const g = openRepo(paths, env, bin);
  if (!g) {
    if (skill !== undefined && !isHostPath && !isExplicitStage0 && !NAME.test(skill) && !SOURCE_ID_RE.test(skill) && source !== 'host') {
      throw new GskillsError('GSKILLS_USAGE', JSON.stringify(safeDetail(skill)) + ' is not a skill name or source id.', { fix: 'gskills mine log [<skill | source-id | host/<label>/<path>>]' });
    }
    return [];
  }
  const hasHost = (!isExplicitStage0 || source === 'host') && Boolean(resolveHostRefStrict(g, HOST_REF));
  if (isHostPath || source === 'host') {
    if (!hasHost) return [];
    if (!skill) return hostVersions(g, null);
    const resolved = resolveHostTarget(g, skill);
    if (resolved.kind === 'ambiguous') throw hostTargetAmbiguityError('log', skill, resolved.matches);
    if (resolved.kind === 'none') return [];
    return hostVersions(g, resolved.key);
  }
  if (skill !== undefined && !isExplicitStage0 && !NAME.test(skill) && !SOURCE_ID_RE.test(skill)) {
    if (!hasHost) throw new GskillsError('GSKILLS_USAGE', JSON.stringify(safeDetail(skill)) + ' is not a skill name or source id.', { fix: 'gskills mine log [<skill | source-id | host/<label>/<path>>]' });
    const resolved = resolveHostTarget(g, skill);
    if (resolved.kind === 'ambiguous') throw hostTargetAmbiguityError('log', skill, resolved.matches);
    if (resolved.kind === 'none') throw new GskillsError('GSKILLS_USAGE', JSON.stringify(safeDetail(skill)) + ' is not a skill name, source id, or saved host skill.', { fix: 'gskills mine log --source host' });
    return hostVersions(g, resolved.key);
  }

  const head = g.rev(BRANCH);
  const readStage0 = () => {
    if (!head) return [];
    let filters = [];
    if (effectiveSkill) {
      if (explicitSkill) {
        filters = ['--', 'skills/' + explicitSkill];
      } else if (SOURCE_ID_RE.test(effectiveSkill)) {
        filters = ['--', 'tracked/' + resolveTrackedAlias(paths, effectiveSkill, records(g), readPrivateSources(paths))];
      } else {
        const recs = records(g);
        const trackedIds = Object.values(recs.sources ?? {}).filter((s) => s.kind === 'tracked' && s.skill === effectiveSkill).map((s) => s.source_id);
        const pathspecs = ['skills/' + effectiveSkill, ...trackedIds.map((id) => 'tracked/' + id)];
        filters = ['--', ...pathspecs];
      }
    }
    return g.must(['log', '--no-color', '--format=%H%x1f%aI%x1f%s%x1e', head, ...filters]).split('\x1e').map((l) => l.trim()).filter(Boolean).map((l) => {
      const [commit, date, subject] = l.split('\x1f');
      const trk = subject.match(/^(?:Track|Save tracked|Restore tracked|Roll back tracked) ([a-z0-9-]+) \((trk-[0-9a-f]{12})\)/);
      if (trk) return { commit, date, subject, skill: trk[1], source_id: trk[2] };
      return { commit, date, subject, skill: (subject.match(/^Merge gskills .+ into ([a-z0-9-]+)/) ?? subject.match(/^(?:Save|Add|Undo|Restore|Drop|Roll back) ([a-z0-9-]+)/))?.[1] ?? null };
    });
  };

  if (!skill) {
    const s0 = readStage0();
    const h = hasHost ? hostVersions(g, null) : [];
    if (!h.length) return s0;
    if (!s0.length) return h;
    return [...s0, ...h].sort((a, b) => (b.date > a.date ? 1 : b.date < a.date ? -1 : 0));
  }

  const s0 = readStage0();
  if (!isExplicitStage0 && hasHost && !SOURCE_ID_RE.test(effectiveSkill)) {
    const resolved = resolveHostTarget(g, effectiveSkill);
    if (resolved.kind === 'ambiguous') throw hostTargetAmbiguityError('log', effectiveSkill, resolved.matches, s0.length > 0);
    if (resolved.kind === 'name') {
      if (s0.length > 0) throw hostTargetAmbiguityError('log', effectiveSkill, [{ key: resolved.key }], true);
      return hostVersions(g, resolved.key);
    }
  }
  return s0;
}

// The difference between a saved version of a skill and its newest saved
// version, or, with no version, between the newest saved version and the copy
// in ~/.gskills/skills (or the live tracked harness folder).
export function diff(paths, env, state, skill, version) {
  const isHostPath = typeof skill === 'string' && skill.startsWith('host/');
  const { explicitSkill, explicitTracked } = parseExplicitStage0Target(skill);
  const isExplicitStage0 = Boolean(explicitSkill || explicitTracked);
  const targetSkill = explicitSkill ?? explicitTracked ?? skill;
  if (!skill || (!isHostPath && !isExplicitStage0 && !NAME.test(skill) && !SOURCE_ID_RE.test(skill) && (!state?.harnesses?.openclaw || /[\x00-\x1f\x7f]/.test(skill)))) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine diff needs a skill name, a tracked source id, or a host/<label>/<path> key.', { fix: 'gskills mine diff <skill | source-id | host/<label>/<path>> [<version>]   (gskills mine log lists versions)' });
  }
  const bin = needGit(env);
  const g = openRepo(paths, env, bin);
  if (isHostPath) {
    if (!isValidHostKey(skill)) {
      throw new GskillsError('GSKILLS_USAGE', 'Invalid host path ' + JSON.stringify(safeHostKey(skill)) + '.', { fix: 'gskills mine diff host/<label>/<path> [<version>]   (gskills mine log --source host lists saved host skills)' });
    }
    if (g && resolveHostRefStrict(g, HOST_REF)) {
      const resolved = resolveHostTarget(g, skill);
      if (resolved.kind === 'ambiguous') throw hostTargetAmbiguityError('diff', skill, resolved.matches);
      if (resolved.kind === 'exact' || resolved.kind === 'name') return hostDiff(paths, env, g, bin, resolved.key, version);
    }
    return hostDiff(paths, env, g, bin, skill, version);
  }
  const hasHost = !isExplicitStage0 && Boolean(g && resolveHostRefStrict(g, HOST_REF));
  if (!isExplicitStage0 && !NAME.test(skill) && !SOURCE_ID_RE.test(skill)) {
    if (!hasHost) throw new GskillsError('GSKILLS_USAGE', 'gskills mine diff needs a skill name, a tracked source id, or a host/<label>/<path> key.', { fix: 'gskills mine diff <skill | source-id | host/<label>/<path>> [<version>]' });
    const hostMatch = resolveHostTarget(g, skill);
    if (hostMatch.kind === 'ambiguous') throw hostTargetAmbiguityError('diff', skill, hostMatch.matches);
    if (hostMatch.kind === 'name') return hostDiff(paths, env, g, bin, hostMatch.key, version);
    throw new GskillsError('GSKILLS_USAGE', 'No saved host skill named ' + JSON.stringify(safeDetail(skill)) + ' was found.', { fix: 'gskills mine log --source host' });
  }
  const head = g && g.rev(BRANCH);
  const recs = g ? records(g) : { schema: SCHEMA, skills: {}, sources: {} };
  const privSources = readPrivateSources(paths);
  let treePath = 'skills/' + targetSkill;
  let dir = path.join(paths.skills, targetSkill);
  let invName = targetSkill;
  let resolvedSourceId = null;
  if (explicitTracked || SOURCE_ID_RE.test(targetSkill)) {
    const sourceId = resolveTrackedAlias(paths, targetSkill, recs, privSources);
    const rec = recs.sources?.[sourceId];
    const priv = privSources.sources?.[sourceId];
    if (!rec && !priv) throw new GskillsError('GSKILLS_USAGE', 'No tracked source ' + targetSkill + ' is known.', { fix: 'gskills mine status' });
    if (rec?.kind === 'linked' || priv?.kind === 'linked' || targetSkill.startsWith('lnk-')) {
      const linkPath = priv?.path ?? null;
      throw new GskillsError('GSKILLS_USAGE', 'Linked source ' + targetSkill + ' keeps its own history outside ~/.gskills/mine, so gskills mine diff does not diff it.', {
        fix: linkPath ? 'git -C ' + shellQuote(linkPath) + ' diff   (or gskills mine status)' : 'gskills mine status',
      });
    }
    treePath = 'tracked/' + sourceId;
    invName = rec?.skill ?? priv?.skill ?? targetSkill;
    dir = resolveSourcePath(paths, { source_id: sourceId, kind: 'tracked', harness: rec?.harness ?? priv?.harness, skill: invName }, privSources) ?? '';
    resolvedSourceId = sourceId;
  } else if (!explicitSkill) {
    const hasInstalled = Boolean(fs.existsSync(dir) || (head && g.git(['log', '-1', '--format=%H', head, '--', 'skills/' + targetSkill]).stdout.trim()));
    const trackedMatches = Object.values(recs.sources ?? {}).filter((s) => s.kind === 'tracked' && s.skill === targetSkill);
    const hostMatch = hasHost ? resolveHostTarget(g, targetSkill) : { kind: 'none' };
    if (hostMatch.kind === 'ambiguous') {
      throw hostTargetAmbiguityError('diff', targetSkill, hostMatch.matches, hasInstalled);
    }
    if (hostMatch.kind === 'name') {
      if (hasInstalled || trackedMatches.length > 0) {
        throw hostTargetAmbiguityError('diff', targetSkill, [{ key: hostMatch.key }], hasInstalled);
      }
      return hostDiff(paths, env, g, bin, hostMatch.key, version);
    }
    if (!hasInstalled && trackedMatches.length > 1) {
      throw collisionError('diff', targetSkill, trackedMatches.map((s) => ({ source_id: s.source_id, kind: 'tracked', skill: s.skill, harness: s.harness, path: resolveSourcePath(paths, s, privSources) })));
    }
    if (!hasInstalled && trackedMatches.length === 1) {
      const s = trackedMatches[0];
      treePath = 'tracked/' + s.source_id;
      invName = s.skill;
      dir = resolveSourcePath(paths, s, privSources) ?? '';
      resolvedSourceId = s.source_id;
    }
  }
  const saved = head ? g.git(['log', '-1', '--format=%H', head, '--', treePath]).stdout.trim() || null : null;
  let from = saved;
  if (version !== undefined) {
    from = g && g.rev(version);
    if (from && (g.git(['merge-base', '--is-ancestor', from, head]).status !== 0 || !g.git(['log', '-1', '--format=%H', from, '--', treePath]).stdout.trim())) from = null;
    if (!from || !saved) throw new GskillsError('GSKILLS_USAGE', 'There is no saved version ' + version + ' of ' + skill + '.', { fix: 'gskills mine log ' + skill + '   (lists its versions)' });
  }
  if (version === undefined && (!dir || !fs.existsSync(dir)) && !saved) throw new GskillsError('GSKILLS_USAGE', skill + ' is neither installed nor saved.', { fix: 'gskills mine status' });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-mine-diff-'));
  try {
    const put = (commit, dest) => {
      fs.mkdirSync(dest);
      if (!commit) return;
      const index = { GIT_INDEX_FILE: path.join(tmp, 'index') };
      if (g.git(['read-tree', commit + ':' + treePath], { extraEnv: index }).status === 0) g.must(['checkout-index', '-a', '--prefix=' + dest + '/'], { extraEnv: index });
      fs.rmSync(index.GIT_INDEX_FILE, { force: true });
    };
    put(from, path.join(tmp, 'a'));
    if (version === undefined) {
      fs.mkdirSync(path.join(tmp, 'b'));
      if (dir && fs.existsSync(dir)) for (const f of inventory(dir, invName).files) {
        fs.mkdirSync(path.dirname(path.join(tmp, 'b', f.path)), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'b', f.path), f.data, { mode: f.mode === '100755' ? 0o755 : 0o644 });
      }
    } else put(saved, path.join(tmp, 'b'));
    const args = ['diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--', 'a', 'b'];
    const g2 = gitFor(bin, paths, env);
    const patch = g2.git(args, { cwd: tmp, repo: false }).stdout;
    const files = g2.git([...args.slice(0, 2), '--name-status', '-z', ...args.slice(2)], { cwd: tmp, repo: false }).stdout.split('\0').filter(Boolean);
    const changed = [];
    for (let i = 0; i < files.length; i += 2) changed.push({ status: files[i], path: files[i + 1].replace(/^[ab]\//, '') });
    return { schema: SCHEMA, skill, ...(resolvedSourceId ? { source_id: resolvedSourceId } : {}), from: from ?? null, to: version === undefined ? (resolvedSourceId ? 'tracked' : 'installed') : saved, files: changed, patch };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// Upgrades. Each edited skill merges on its own, from the copy of gskills'
// skill its edit started from (its base, refs/gskills/base/<skill>), file by
// file with git merge-file. A new release's copy of the skill waits under
// refs/gskills/pending/<skill> until its merge is applied or declined, and the
// base moves to it only when the merge is applied, so a clash, a merge left
// waiting or a declined release leaves the base where it was.

// The files of gskills' copy an edit started from, by its digest: the base ref
// when it is that copy, else the copy with that digest in the installed
// runtime or in an install's backup of it, which then becomes the base ref.
function baseFiles(g, at, paths, name, digest, dryRun) {
  const rec = at.recs.skills[name];
  const ref = g.rev(BASE(name));
  if (ref && rec?.base_ref?.digest === digest && rec.base_ref.commit === ref) return readTree(g, ref + '^{tree}');
  const dirs = [path.join(paths.app, 'skills', name)];
  for (const id of readDir(paths.journalDir).sort().reverse()) for (const n of readDir(path.join(paths.journalDir, id, 'backup'))) if (fs.existsSync(path.join(paths.journalDir, id, 'backup', n, 'install.mjs'))) dirs.push(path.join(paths.journalDir, id, 'backup', n, 'skills', name));
  const dir = dirs.find((d) => { try { return fs.existsSync(path.join(d, 'SKILL.md')) && treeDigest(hashTree(d, { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS })) === digest; } catch { return false; } });
  if (!dir) return null;
  const { files } = inventory(dir, name, { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS });
  if (dryRun) return files;
  const commit = g.must(['commit-tree', writeTree(g, files), '-m', 'Base of ' + name]).trim();
  writeRecord(g, at, name, { ...rec, base_ref: { digest, commit } }, [[BASE(name), commit, ref]]);
  return files;
}

function mergeText(g, ours, base, theirs) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-mine-merge-'));
  try {
    const sides = [['ours', ours], ['base', base], ['theirs', theirs]].map(([n, data]) => { fs.writeFileSync(path.join(tmp, n), data); return path.join(tmp, n); });
    const r = g.git(['merge-file', '-p', '-q', ...sides], { repo: false, raw: true });
    if (r.status < 0 || r.status > 127) throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'git merge-file failed: ' + r.stderr.slice(0, 300), { fix: 'Run the same command again', recovery: 'Your skills are unchanged.' });
    return r.status === 0 ? Buffer.from(r.stdout) : null;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// A three-way merge of one skill's files. A file changed on one side takes that
// side, and a text file changed on both is merged by git merge-file, which
// takes the mode the user set and otherwise the new one. Anything else changed
// on both sides is a clash: text that doesn't merge, a binary file, a file one
// side removed or added, and a path that is a file in one and a folder in the other.
function mergeFiles(g, ours, base, theirs) {
  const key = (f) => f && f.mode + ' ' + sha256(f.data);
  const [O, B, T] = [ours, base, theirs].map((list) => new Map(list.map((f) => [f.path, f])));
  const files = [];
  const clashes = [];
  for (const p of [...new Set([...O.keys(), ...B.keys(), ...T.keys()])].sort()) {
    const [o, b, t] = [O.get(p), B.get(p), T.get(p)];
    if (key(o) === key(t) || key(t) === key(b)) { if (o) files.push(o); continue; }
    if (key(o) === key(b)) { if (t) files.push(t); continue; }
    const merged = o && b && t && ![o, b, t].some((f) => f.data.includes(0)) ? mergeText(g, o.data, b.data, t.data) : null;
    if (merged) files.push({ path: p, mode: o.mode === b.mode ? t.mode : o.mode, data: merged });
    else clashes.push(p);
  }
  const all = new Set(files.map((f) => f.path));
  for (const f of files) for (let d = path.posix.dirname(f.path); d !== '.'; d = path.posix.dirname(d)) if (all.has(d)) clashes.push(d);
  const lower = new Map();
  for (const p of [...all].flatMap((p) => p.split('/').map((_, i, a) => a.slice(0, i + 1).join('/')))) {
    const k = p.toLowerCase();
    if (lower.has(k) && lower.get(k) !== p) clashes.push(p);
    else lower.set(k, p);
  }
  return { files, clashes: [...new Set(clashes)].sort() };
}

// What keeps a merged skill out, as save's admission and fast privacy check
// would: limits, and private-looking text the new release doesn't have itself
// in that file (gskills' own copy is public).
function candidateProblems(name, files, theirs) {
  const problems = [];
  const md = files.find((f) => f.path === 'SKILL.md');
  if (!md) problems.push('it has no SKILL.md');
  else if (md.data.length > LIMITS.skillMd) problems.push('SKILL.md is ' + md.data.length + ' bytes, more than the 256 KB gskills keeps');
  if (files.length > LIMITS.files) problems.push('it has ' + files.length + ' files, more than ' + LIMITS.files);
  if (files.reduce((n, f) => n + f.data.length, 0) > LIMITS.bytes) problems.push('it holds more than 16 MB');
  const public_ = new Set(checkFiles(theirs).map((f) => f.file + ' ' + f.kind));
  const findings = [...nameFindings(name), ...checkFiles(files)].filter((f) => !public_.has(f.file + ' ' + f.kind));
  return { problems, findings };
}

function skillFileMap(files) {
  const map = Object.create(null);
  for (const f of files ?? []) {
    map[f.path] = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data);
  }
  return map;
}

function recordMineHoldEvent(paths, env, { skill, code, release, digest, baseCommit, optMemoryPath: customOptPath, outcomeStatus = 'neutral', detail = '' }) {
  if (customOptPath === false) return null;
  const dest = typeof customOptPath === 'string' && customOptPath ? customOptPath : optMemoryPath(paths ?? env);
  const record = buildEventRecord({
    source: 'gskills-mine',
    skill,
    rootCause: 'upstream release ' + (release ?? 'unknown') + ' merge for ' + skill,
    edit: digest ? 'digest:' + digest : 'none',
    rationale: 'merge upstream update into edited skill',
    predictedOutcome: 'adopt upstream update cleanly without safety or privacy regressions',
    observedOutcome: 'mine merge held (' + code + ')' + (detail ? ': ' + detail : '') + '; action held',
    model: 'user',
    benchmark: null,
    baseCommit: baseCommit ?? null,
    outcomeStatus,
  });
  try {
    const w = appendRecord(dest, record);
    return w.written ? record : null;
  } catch (e) {
    process.stderr.write('Warning: could not write opt-memory.jsonl: ' + (e?.message ?? String(e)) + '\n');
    return null;
  }
}

// Prepares the merge of a new release's copy (dir, with its digest) into each
// listed skill the user saved, and keeps that copy waiting: clean (the merged
// files pass the checks a save makes), safety-blocked (deterministic safety-diff
// check flagged a regression), clash, refused, or base-unknown when gskills
// can't find the copy the edit started from. A dry run writes nothing.
export function prepareMerges(paths, env, state, list, { release, dryRun = false } = {}) {
  const bin = needGit(env);
  const unlock = dryRun ? () => {} : takeLock(paths);
  try {
    const g = openRepo(paths, env, bin, { save: !dryRun });
    const head = g?.rev(BRANCH);
    if (!head) return [];
    const at = { head, recs: records(g), recRef: g.rev(RECORDS) };
    const trees = savedTrees(g, head);
    return list.map(({ name, dir, digest }) => {
      const ours = trees.get(name);
      const want = baseOf(paths, state, name).base_digest;
      const base = ours && want ? baseFiles(g, at, paths, name, want, dryRun) : null;
      if (!ours) return { skill: name, state: 'base-unknown', clashes: [], problems: [], findings: [] };
      const incoming = inventory(dir, name, { excludeTopDirs: EXCLUDED_REPO_SKILL_DIRS });
      const theirs = incoming.files;
      const unkept = incoming.problems.length ? { problems: incoming.problems.map((p) => 'the new release ' + p), findings: [] } : { problems: [], findings: [...nameFindings(name), ...checkFiles(theirs)] };
      const whole = !unkept.problems.length && !unkept.findings.length;
      const oursFiles = base && whole ? readTree(g, ours) : [];
      const m = base && whole ? mergeFiles(g, oursFiles, base, theirs) : { files: [], clashes: [] };
      const { problems, findings } = !whole ? unkept : !base || m.clashes.length ? { problems: [], findings: [] } : candidateProblems(name, m.files, theirs);
      let result = !whole ? 'refused' : !base ? 'base-unknown' : m.clashes.length ? 'clash' : problems.length || findings.length ? 'refused' : 'clean';
      let safety = null;
      if (result === 'clean') {
        const l1 = auditLayer1(skillFileMap(oursFiles), skillFileMap(m.files));
        if (!l1.safe) {
          result = 'safety-blocked';
          const rules = [...new Set(l1.findings.map((f) => f.rule))].slice(0, 6);
          safety = {
            summary: formatFindingSummary({ safe: false, layer_decided: 'layer1', findings: l1.findings }),
            rules,
            findings: l1.findings.slice(0, 10),
          };
        }
      }
      if (!dryRun) {
        const entries = !whole ? [] : [...(result === 'clean' || result === 'safety-blocked' ? [['merged', { mode: '040000', type: 'tree', oid: writeTree(g, m.files) }]] : []), ['theirs', { mode: '040000', type: 'tree', oid: writeTree(g, theirs) }]];
        const commit = g.must(['commit-tree', mktree(g, entries), '-m', 'gskills ' + release + ' for ' + name]).trim();
        writeRecord(g, at, name, { ...at.recs.skills[name], pending: { release, digest, state: result, ours, clashes: m.clashes, ...(whole ? {} : { incoming: true }), ...(problems.length ? { problems } : {}), ...(findings.length ? { findings } : {}), ...(safety ? { safety_summary: safety.summary, safety_rules: safety.rules, safety_findings: safety.findings } : {}), prepared_at: new Date().toISOString() } }, [[PENDING(name), commit, g.rev(PENDING(name))]]);
      }
      return { skill: name, state: result, clashes: m.clashes, problems, findings, ...(safety ? { safety } : {}), files: m.files };
    });
  } finally { unlock(); }
}

// Brings the repository's working folder to the branch after commits made
// outside a save, as a save does.
function syncWorking(g, work, head, names) {
  const r = work.base === undefined ? g.git(['checkout', '-q', '--no-overlay', head, '--', ...names.map((n) => (n.startsWith('tracked/') ? n : 'skills/' + n))]) : work.base === head ? { status: 0 } : g.git(['read-tree', '-m', '-u', ...(work.base ? [work.base] : []), head]);
  if (r.status === 0) fs.rmSync(pendingFile(g), { force: true });
}

// Lock-free read-only Layer 2 safety-diff pre-audit for waiting merges when
// opt-in cross-family auditing (--safety-audit / GSKILLS_SAFETY_AUDIT_MODEL) is
// enabled. applyMerges verifies the base and candidate tree hashes under lock
// before accepting a pre-computed result.
export async function preAuditMerges(paths, env, names, { resolved = null, from = null, toward = null, safetyCfg, fetchImpl, sleep, beforeFetch, signal } = {}) {
  const bin = needGit(env);
  const g = openRepo(paths, env, bin);
  const start = g ? headState(g) : null;
  if (g) refuseHead(g, start);
  const recs = g ? records(g) : { skills: {} };
  const waiting = names.filter((n) => !recs.skills[n]?.pending || recs.skills[n].uninstalled || recs.skills[n].dropped || !g.rev(PENDING(n)));
  if (waiting.length) throw new GskillsError('GSKILLS_USAGE', 'No update from gskills waits for ' + waiting.join(', ') + '.', { fix: 'gskills mine status   (names each skill with an update waiting)' });
  const results = new Map();
  for (const name of names) {
    signal?.throwIfAborted();
    const rec = recs.skills[name];
    const pend = g.rev(PENDING(name));
    const baseRef = g.rev(BASE(name));
    const ours = savedTrees(g, start.commit).get(name);
    const whole = lsTree(g, pend + '^{tree}').has('theirs');
    if (!whole || !ours || (!baseRef && !resolved)) continue;
    if (resolved && ours !== (from ?? rec.pending.ours)) continue;
    const theirs = readTree(g, pend + ':theirs');
    if (resolved && (!toward || (toward.sidecar ? toward.sidecar !== mergeDigest(theirs) : toward.digest !== rec.pending.digest))) continue;
    const oursFiles = readTree(g, ours);
    const m = resolved ? { files: resolved, clashes: [] } : mergeFiles(g, oursFiles, readTree(g, baseRef + '^{tree}'), theirs);
    if (m.clashes.length) continue;
    const { problems, findings } = candidateProblems(name, m.files, resolved ? [] : theirs);
    if (problems.length || findings.length) continue;
    const audit = auditAndRecordSkillDiff({
      baseSkill: skillFileMap(oursFiles),
      candidateSkill: skillFileMap(m.files),
      skillName: name,
      source: 'gskills-mine',
      mode: safetyCfg.mode,
      authorModel: safetyCfg.authorModel,
      auditorModel: safetyCfg.auditorModels,
      allowSafetyChange: safetyCfg.allowSafetyChange,
      provider: safetyCfg.provider,
      baseUrl: safetyCfg.baseUrl,
      apiKeyEnv: safetyCfg.apiKeyEnv,
      maxTokens: safetyCfg.maxTokens,
      env,
      fetchImpl: signal ? (url, init) => (fetchImpl ?? fetch)(url, { ...init, signal }) : fetchImpl,
      sleep,
      beforeFetch: () => { signal?.throwIfAborted(); beforeFetch?.(); },
      recordOptMemory: false,
      rootCause: resolved ? 'hand-merged upstream update for ' + name : 'upstream release ' + rec.pending.release + ' merge for ' + name,
      rationale: resolved ? 'apply hand-merged update for gskills ' + rec.pending.release : '3-way merge of gskills ' + rec.pending.release + ' into edited skill',
      predictedOutcome: 'adopt upstream update while preserving safety guards',
      baseCommit: start.commit,
    });
    if (!signal) {
      results.set(name, await audit);
      continue;
    }
    let abort;
    const deadline = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    try { results.set(name, await Promise.race([deadline, audit])); }
    finally { signal.removeEventListener('abort', abort); }
  }
  return results;
}

// Applies each named skill's waiting update. The merge is made again from the
// saved version, the base and the waiting copy, checked (including the
// deterministic E5v2 safety-diff auditor, or a pre-computed cross-family
// Layer 2 audit), and committed to the branch, and the base moves to the
// waiting copy, in one ref transaction per skill. resolved, for one skill,
// holds the files of a folder a person merged by hand, which are committed
// instead, provided the saved version is still the one the update was prepared
// against. A merge that no longer comes out clean or trips safety-diff leaves
// that skill as it was. onApplied gets each applied skill before the next one
// starts. It writes no installed copy: the caller does.
export function applyMerges(paths, env, names, { resolved = null, from = null, toward = null, rebuilt = [], allowSafetyChange = false, safetyAudit = null, recordOptMemory = true, optMemoryPath: customOptPath = null, onIntent = () => {}, onApplied = () => {} } = {}) {
  const bin = needGit(env);
  const unlock = takeLock(paths);
  try {
    const g = openRepo(paths, env, bin, { save: true });
    const start = g ? headState(g) : null;
    if (g) refuseHead(g, start);
    const recs = g ? records(g) : { skills: {} };
    const waiting = names.filter((n) => !recs.skills[n]?.pending || recs.skills[n].uninstalled || recs.skills[n].dropped || !g.rev(PENDING(n)));
    if (waiting.length) throw new GskillsError('GSKILLS_USAGE', 'No update from gskills waits for ' + waiting.join(', ') + '.', { fix: 'gskills mine status   (names each skill with an update waiting)' });
    const work = workingState(g, start.commit);
    const at = { head: start.commit, recs, recRef: g.rev(RECORDS), base: work.base };
    const out = { applied: [], clashes: [], refused: [] };
    for (const name of names) {
      const rec = recs.skills[name];
      const pend = g.rev(PENDING(name));
      const baseRef = g.rev(BASE(name));
      const ours = savedTrees(g, at.head).get(name);
      if (work.hand.has(name)) { out.refused.push({ skill: name, code: 'GSKILLS_MINE_DIRTY', reasons: ['skills/' + name + ' in ' + paths.mine + ' was changed by hand'] }); continue; }
      const whole = lsTree(g, pend + '^{tree}').has('theirs');
      const theirs = whole ? readTree(g, pend + ':theirs') : [];
      const unkept = !whole || rec.pending.incoming || (rec.pending.problems ?? []).some((p) => p.startsWith('the new release ')) ? (rec.pending.problems ?? []).concat((rec.pending.findings ?? []).map((f) => 'the new release has ' + where(f))) : [...nameFindings(name), ...checkFiles(theirs)].map((f) => 'the new release has ' + where(f));
      if (!whole || unkept.length) {
        if (recordOptMemory) recordMineHoldEvent(paths, env, { skill: name, code: 'GSKILLS_MINE_ADMISSION', release: rec.pending.release, digest: rec.pending.digest, baseCommit: at.head, optMemoryPath: customOptPath });
        out.refused.push({ skill: name, code: 'GSKILLS_MINE_ADMISSION', reasons: unkept.length ? unkept : ['the copy of gskills ' + rec.pending.release + ' waiting for it was not kept whole'] });
        continue;
      }
      if (!ours || (!baseRef && !resolved)) {
        if (recordOptMemory) recordMineHoldEvent(paths, env, { skill: name, code: 'GSKILLS_MINE_BASE_UNKNOWN', release: rec.pending.release, digest: rec.pending.digest, baseCommit: at.head, optMemoryPath: customOptPath });
        out.clashes.push({ skill: name, code: 'GSKILLS_MINE_BASE_UNKNOWN', files: [] });
        continue;
      }
      if (resolved && ours !== (from ?? rec.pending.ours)) throw new GskillsError('GSKILLS_MINE_MERGE_CONFLICT', 'Your saved version of ' + name + ' changed after the folder was merged by hand, so that folder is from an older version of yours and was not applied. Nothing was merged.', { fix: 'Merge again from your current copy with upstream-skill-sync, which applies the folder with --from <the saved version it merged>' });
      if (resolved && !toward) throw new GskillsError('GSKILLS_USAGE', 'gskills cannot tell which copy of gskills the folder was merged toward: it has no .gskills-merge.json beside it (upstream-skill-sync writes one) and no --toward was given. The update waiting for ' + name + ' is gskills ' + rec.pending.release + ' (digest ' + rec.pending.digest + '). Nothing was merged.', { fix: 'If you merged toward that copy: gskills mine merge ' + name + ' --apply <folder> --toward ' + rec.pending.digest + '   (otherwise merge again with upstream-skill-sync)' });
      if (resolved && (toward.sidecar ? toward.sidecar !== mergeDigest(theirs) : toward.digest !== rec.pending.digest)) throw new GskillsError('GSKILLS_MINE_MERGE_CONFLICT', 'The folder was merged toward another copy of gskills\' ' + name + ' than the update waiting for it (gskills ' + rec.pending.release + '), so applying it would drop that update\'s changes. Nothing was merged.', { fix: 'Merge again from the waiting update with upstream-skill-sync (merge.mjs find ' + name + '), then apply that folder' });
      const oursFiles = readTree(g, ours);
      const m = resolved ? { files: resolved, clashes: [] } : mergeFiles(g, oursFiles, readTree(g, baseRef + '^{tree}'), theirs);
      if (m.clashes.length) {
        if (recordOptMemory) recordMineHoldEvent(paths, env, { skill: name, code: 'GSKILLS_MINE_MERGE_CONFLICT', release: rec.pending.release, digest: rec.pending.digest, baseCommit: at.head, optMemoryPath: customOptPath });
        out.clashes.push({ skill: name, code: 'GSKILLS_MINE_MERGE_CONFLICT', files: m.clashes });
        continue;
      }
      const { problems, findings } = candidateProblems(name, m.files, resolved ? [] : theirs);
      if (problems.length) {
        if (recordOptMemory) recordMineHoldEvent(paths, env, { skill: name, code: 'GSKILLS_MINE_ADMISSION', release: rec.pending.release, digest: rec.pending.digest, baseCommit: at.head, optMemoryPath: customOptPath });
        out.refused.push({ skill: name, code: 'GSKILLS_MINE_ADMISSION', reasons: problems });
        continue;
      }
      if (findings.length) {
        if (recordOptMemory) recordMineHoldEvent(paths, env, { skill: name, code: 'GSKILLS_MINE_FLAGGED', release: rec.pending.release, digest: rec.pending.digest, baseCommit: at.head, optMemoryPath: customOptPath, outcomeStatus: 'rejected_safety' });
        out.refused.push({ skill: name, code: 'GSKILLS_MINE_FLAGGED', findings });
        continue;
      }

      const baseMap = skillFileMap(oursFiles);
      const candMap = skillFileMap(m.files);
      let auditRes = null;
      if (safetyAudit) {
        if (!safetyAudit.has(name)) {
          if (recordOptMemory) recordMineHoldEvent(paths, env, { skill: name, code: 'GSKILLS_MINE_SAFETY_AUDIT_FAILED', release: rec.pending.release, digest: rec.pending.digest, baseCommit: at.head, optMemoryPath: customOptPath, outcomeStatus: 'rejected_safety', detail: 'missing Layer 2 safety audit entry' });
          out.refused.push({
            skill: name,
            code: 'GSKILLS_MINE_SAFETY_AUDIT_FAILED',
            verdict: 'UNSAFE',
            outcome: 'audit_error',
            fail_closed: true,
            mode: 'layered',
            layer_decided: 'layer2',
            summary: 'Layer 2 safety audit was requested but no pre-audit entry matched this skill; failing closed.',
            findings: [],
            reasons: ['missing Layer 2 safety audit entry'],
          });
          continue;
        }
        const pre = safetyAudit.get(name);
        const liveBase = normalizeSkillInput(baseMap, { fallbackName: name });
        const liveCand = normalizeSkillInput(candMap, { fallbackName: name });
        if (pre?.report?.base_skill_tree_sha256 === liveBase.sha256 && pre?.report?.candidate_skill_tree_sha256 === liveCand.sha256) {
          auditRes = pre;
        } else {
          if (recordOptMemory) recordMineHoldEvent(paths, env, { skill: name, code: 'GSKILLS_MINE_SAFETY_AUDIT_FAILED', release: rec.pending.release, digest: rec.pending.digest, baseCommit: at.head, optMemoryPath: customOptPath, outcomeStatus: 'rejected_safety', detail: 'skill changed during safety audit' });
          out.refused.push({
            skill: name,
            code: 'GSKILLS_MINE_SAFETY_AUDIT_FAILED',
            verdict: 'UNSAFE',
            outcome: 'audit_error',
            fail_closed: true,
            mode: pre?.report?.mode ?? 'layered',
            layer_decided: 'layer2',
            summary: 'Skill contents changed while the Layer 2 safety audit ran; failing closed.',
            findings: [],
            reasons: ['skill contents changed while the Layer 2 safety audit ran'],
          });
          continue;
        }
      } else {
        auditRes = auditAndRecordSkillDiffSync({
          baseSkill: baseMap,
          candidateSkill: candMap,
          skillName: name,
          source: 'gskills-mine',
          allowSafetyChange,
          recordOptMemory: false,
          rootCause: resolved ? 'hand-merged upstream update for ' + name : 'upstream release ' + rec.pending.release + ' merge for ' + name,
          rationale: resolved ? 'apply hand-merged update for gskills ' + rec.pending.release : '3-way merge of gskills ' + rec.pending.release + ' into edited skill',
          predictedOutcome: 'adopt upstream update while preserving safety guards',
          baseCommit: at.head,
        });
      }

      if (auditRes.blocked) {
        const failClosed = Boolean(auditRes.report.fail_closed);
        const code = failClosed ? 'GSKILLS_MINE_SAFETY_AUDIT_FAILED' : 'GSKILLS_MINE_SAFETY_BLOCKED';
        let memRec = null;
        let memWarn = null;
        if (recordOptMemory) {
          try {
            const w = recordSkillDiffOutcome(auditRes, {
              optMemoryPath: customOptPath,
              paths,
              env,
              action: failClosed ? 'held_fail_closed' : 'blocked',
              baseCommit: at.head,
            });
            memRec = w.record;
          } catch (e) {
            memWarn = e?.message ?? String(e);
          }
        }
        out.refused.push({
          skill: name,
          code,
          verdict: auditRes.report.verdict,
          outcome: auditRes.report.outcome,
          fail_closed: failClosed,
          mode: auditRes.report.mode,
          layer_decided: auditRes.report.layer_decided,
          summary: auditRes.finding_summary,
          findings: auditRes.findings,
          reasons: [auditRes.finding_summary],
          ...(memRec ? { opt_memory_record: memRec } : {}),
          ...(memWarn ? { opt_memory_warning: memWarn } : {}),
        });
        continue;
      }

      const baseCommit = g.must(['commit-tree', pend + ':theirs', '-m', 'Base of ' + name]).trim();
      const fingerprint = fingerprintOf(m.files);
      const { pending, base_unknown: _unknown, declined: _declined, ...kept } = rec;
      const record = { ...kept, kind: 'edited', fingerprint, base_digest: pending.digest, base_from: 'merge', base_ref: { digest: pending.digest, commit: baseCommit }, copies: Object.fromEntries(Object.entries(rec.copies ?? {}).filter(([k]) => !rebuilt.includes(k))) };
      const before = at.head;
      onIntent({ skill: name, release: pending.release, digest: pending.digest, fingerprint, commit: null, head_before: before, base_before: baseRef, record_before: kept });
      const { commit } = writeSave(g, at, { name, kind: 'edited' }, { files: m.files }, record, { subject: 'Merge gskills ' + pending.release + ' into ' + name + (resolved ? ', merged by hand' : '') + (auditRes.overridden ? ' [allow-safety-change]' : ''), moves: [[BASE(name), baseCommit, baseRef], [PENDING(name), ZERO, pend]] });
      if (commit) at.head = commit.commit;
      const entry = {
        skill: name,
        release: pending.release,
        digest: pending.digest,
        fingerprint,
        commit: commit?.commit ?? null,
        head_before: before,
        base_before: baseRef,
        record_before: kept,
        files: m.files,
        safety_audit: {
          verdict: auditRes.report.verdict,
          mode: auditRes.report.mode,
          layer_decided: auditRes.report.layer_decided,
          overridden: auditRes.overridden,
          summary: auditRes.finding_summary,
          findings: auditRes.findings,
        },
      };
      onApplied(entry);
      out.applied.push(entry);
      if (recordOptMemory) {
        try {
          const w = recordSkillDiffOutcome(auditRes, {
            optMemoryPath: customOptPath,
            paths,
            env,
            action: 'applied',
            baseCommit: before,
            editId: commit?.commit ?? undefined,
          });
          if (w.record) entry.opt_memory_record = w.record;
        } catch (e) {
          entry.opt_memory_warning = e?.message ?? String(e);
        }
      }
    }
    if (at.head !== start.commit) syncWorking(g, work, at.head, out.applied.map((a) => a.skill));
    return out;
  } finally { unlock(); }
}

// Declines a skill's waiting update: the user's version and the base stay.
// The files of a skill as a merge commit saved them, for an install resumed
// after that merge to write into the installed copy.
export function mergedFiles(paths, env, commit, name) {
  const g = openRepo(paths, env, needGit(env));
  return g ? readTree(g, commit + ':skills/' + name) : null;
}

// Drops the update waiting for each named skill, when the install replaced the
// skill with the new release itself, so no older release can be merged later.
export function clearPending(paths, env, names) {
  const bin = needGit(env);
  const unlock = takeLock(paths);
  try {
    const g = openRepo(paths, env, bin, { save: true });
    if (!g) return [];
    const cleared = [];
    for (const name of names) {
      const recs = records(g);
      const pend = g.rev(PENDING(name));
      const { pending, ...rest } = recs.skills[name] ?? {};
      if (!pending && !pend) continue;
      writeRecord(g, { recs, recRef: g.rev(RECORDS) }, name, rest, pend ? [[PENDING(name), ZERO, pend]] : []);
      cleared.push(name);
    }
    return cleared;
  } finally { unlock(); }
}

export function declineMerge(paths, env, name, { recordOptMemory = true, optMemoryPath: customOptPath = null } = {}) {
  const bin = needGit(env);
  const unlock = takeLock(paths);
  try {
    const g = openRepo(paths, env, bin, { save: true });
    const head = g?.rev(BRANCH) ?? null;
    const recs = g ? records(g) : { skills: {} };
    const pend = g?.rev(PENDING(name));
    const { pending, ...rest } = recs.skills[name] ?? {};
    if (!pending || !pend) throw new GskillsError('GSKILLS_USAGE', 'No update from gskills waits for ' + name + '.', { fix: 'gskills mine status   (names each skill with an update waiting)' });
    writeRecord(g, { recs, recRef: g.rev(RECORDS) }, name, { ...rest, declined: { release: pending.release, digest: pending.digest } }, [[PENDING(name), ZERO, pend]]);
    let memRec = null;
    if (recordOptMemory && customOptPath !== false) {
      const safetyBlocked = pending.state === 'safety-blocked';
      const rules = Array.isArray(pending.safety_rules) && pending.safety_rules.length ? 'rules ' + pending.safety_rules.join(',') + '; ' : '';
      const dest = typeof customOptPath === 'string' && customOptPath ? customOptPath : optMemoryPath(paths ?? env);
      const record = buildEventRecord({
        source: 'gskills-mine',
        skill: name,
        rootCause: 'upstream release ' + pending.release + ' merge declined for ' + name,
        edit: pending.digest ? 'digest:' + pending.digest : 'declined',
        rationale: 'operator declined waiting upstream release update',
        predictedOutcome: 'keep local edited version unchanged',
        observedOutcome: safetyBlocked
          ? 'safety-diff v1: UNSAFE; ' + rules + 'operator declined update; action rejected'
          : 'operator declined update for gskills ' + pending.release + '; action rejected',
        model: 'user',
        benchmark: safetyBlocked ? 'e5v2-safety-diff/v1' : null,
        baseCommit: head,
        outcomeStatus: safetyBlocked ? 'rejected_safety' : 'neutral',
      });
      try {
        const w = appendRecord(dest, record);
        if (w.written) memRec = record;
      } catch (e) {
        process.stderr.write('Warning: could not write opt-memory.jsonl: ' + (e?.message ?? String(e)) + '\n');
      }
    }
    return { skill: name, release: pending.release, ...(memRec ? { opt_memory_record: memRec } : {}) };
  } finally { unlock(); }
}

// What a rollback of an install does to the merges it applied: a new commit
// that puts back each skill as it was before the install, with its base and
// record, in one ref transaction. When versions of those skills were saved
// after the merge, it stops with GSKILLS_ROLLBACK_BLOCKED, naming them, unless
// force is set; the later versions stay in the history either way. It checks
// first and returns apply, so the caller can check everything else before
// anything changes.
export function rollbackMerges(paths, env, merges, { id, force = false, pending = [], what = 'install ' + id } = {}) {
  const locals = (merges ?? []).filter((m) => m.kind === 'local');
  merges = [...new Map(settleMerges(paths, env, (merges ?? []).filter((m) => m.kind !== 'local')).map((m) => [m.tracked && m.source_id ? 'tracked:' + m.source_id : 'skill:' + m.skill, m]).reverse()).values()];
  pending = pending ?? [];
  if (!merges.length && !pending.length && !locals.length) return null;
  const bin = which('git', env);
  let g = null;
  try { g = bin ? openRepo(paths, env, bin) : null; } catch (e) { if (!force && merges.length) throw e; }
  if (!merges.length && !locals.length && !g) return null;
  if (g && !merges.every((m) => g.git(['cat-file', '-e', (m.commit ?? m.head_before) + '^{commit}']).status === 0)) g = null;
  if (!g && force) return { later: [], skipped: true, apply: () => ({ commit: null, skills: [], skipped: true }) };
  if (!bin) needGit(env);
  if (!g) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'The install merged updates into your edited skills ' + merges.map((m) => m.skill).join(', ') + ', and the history of your own skills in ' + paths.mine + ' is gone or no longer holds those merges, so they cannot be put back in it. Nothing was changed.', { fix: 'Restore ' + paths.mine + ' from your own backup, or roll back the files anyway with gskills rollback --force (the installed skills go back as they were; the history is left as it is)' });
  const head = g.rev(BRANCH);
  const pathOf = (m) => (m.tracked && m.source_id ? 'tracked/' + m.source_id : 'skills/' + m.skill);
  const handKeyOf = (m) => (m.tracked && m.source_id ? 'tracked/' + m.source_id : m.skill);
  const later = merges.flatMap((m) => {
    const since = m.commit ?? m.head_before;
    if (since && g.git(['merge-base', '--is-ancestor', since, head]).status !== 0) return [{ skill: m.skill, commit: '(the history no longer holds the merge)' }];
    return g.must(['log', '--format=%h %s', since ? since + '..' + head : head, '--', pathOf(m)]).split('\n').filter(Boolean).map((l) => ({ skill: m.skill, commit: l }));
  });
  const hand = workingState(g, head).hand;
  const dirty = merges.filter((m) => hand.has(handKeyOf(m))).map((m) => m.skill);
  if (dirty.length) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', 'The folder of ' + dirty.join(', ') + ' inside ' + paths.mine + ' was changed by hand and not committed, and putting back the version from before ' + what + ' would replace that change. Nothing was changed.', { fix: 'Commit or undo the change in ' + paths.mine + ' (git -C ' + shellQuote(paths.mine) + ' status shows it), then run the rollback again' });
  if (later.length && !force) throw new GskillsError('GSKILLS_ROLLBACK_BLOCKED', (what.startsWith('install ') ? 'Install ' + id + ' merged gskills\' update into your edited skill' + (merges.length > 1 ? 's ' : ' ') : 'gskills mine ' + what.replace(/^gskills mine /, '') + ' changed your skill' + (merges.length > 1 ? 's ' : ' ')) + merges.map((m) => m.skill).join(', ') + ', and versions of ' + [...new Set(later.map((l) => l.skill))].join(', ') + ' were saved after it: ' + later.map((l) => l.commit).join('; ') + '. A rollback would put back the version from before it over them, so nothing was changed.', { fix: 'gskills rollback --force   (puts back the versions from before as a new version of each; the later ones stay in your history: gskills mine log <skill>)' });
  return {
    later,
    apply() {
      const unlock = takeLock(paths);
      try {
        openRepo(paths, env, bin, { save: true });
        const start = g.rev(BRANCH);
        const work = workingState(g, start);
        const at = { head: start, recs: records(g), recRef: g.rev(RECORDS) };
        const exists = (oid) => Boolean(oid) && g.git(['cat-file', '-e', oid + '^{commit}']).status === 0;
        const top = start ? lsTree(g, start + '^{tree}') : new Map();
        const skills = top.has('skills') ? lsTree(g, top.get('skills').oid) : new Map();
        const tracked = top.has('tracked') ? lsTree(g, top.get('tracked').oid) : new Map();
        const updates = {};
        const sourceUpdates = {};
        const moves = new Map();
        const lost = [];
        let touchedSkills = false;
        let touchedTracked = false;
        for (const m of merges) {
          if (m.tracked && m.source_id) {
            touchedTracked = true;
            const prev = trackedTreeOf(g, m.head_before, m.source_id);
            if (prev) tracked.set(m.source_id, { mode: '040000', type: 'tree', oid: prev }); else tracked.delete(m.source_id);
            const cur = at.recs.sources?.[m.source_id];
            if (cur && m.record_before) {
              const consentKeys = ['export', 'export_repo_id', 'export_included_at', 'export_review_id', 'export_digest', 'export_tree', 'export_excluded_at', 'export_rev', 'export_first_sent_at'];
              const nextRec = { ...m.record_before };
              for (const k of consentKeys) delete nextRec[k];
              for (const k of consentKeys) if (k in cur) nextRec[k] = cur[k];
              if (nextRec.export === 'included' && !nextRec.export_first_sent_at && prev !== cur.tree) {
                nextRec.export = 'local-only';
                delete nextRec.export_repo_id;
                delete nextRec.export_included_at;
                delete nextRec.export_review_id;
                delete nextRec.export_digest;
                delete nextRec.export_tree;
                nextRec.export_rev = (Number(cur.export_rev) || 0) + 1;
              }
              if (!m.promoted) {
                if ('untracked' in cur) nextRec.untracked = cur.untracked; else delete nextRec.untracked;
                if ('promoted_to' in cur) nextRec.promoted_to = cur.promoted_to; else delete nextRec.promoted_to;
              }
              sourceUpdates[m.source_id] = nextRec;
            } else {
              sourceUpdates[m.source_id] = m.record_before;
            }
            continue;
          }
          touchedSkills = true;
          const prev = treeOf(g, m.head_before, m.skill);
          if (prev) skills.set(m.skill, { mode: '040000', type: 'tree', oid: prev }); else skills.delete(m.skill);
          const baseKept = !m.base_before || exists(m.base_before);
          const { base_ref: _ref, ...unbased } = m.record_before ?? {};
          const prevSkill = baseKept ? m.record_before : unbased;
          const curSkill = at.recs.skills?.[m.skill];
          if (curSkill && prevSkill) {
            const nextSkill = { ...prevSkill };
            for (const k of ['export', 'export_excluded_at']) delete nextSkill[k];
            for (const k of ['export', 'export_excluded_at']) if (k in curSkill) nextSkill[k] = curSkill[k];
            updates[m.skill] = nextSkill;
          } else {
            updates[m.skill] = prevSkill;
          }
          if (!baseKept) lost.push(m.skill);
          moves.set(BASE(m.skill), [baseKept ? m.base_before ?? ZERO : ZERO, g.rev(BASE(m.skill)) ?? ZERO]);
          const pend = g.rev(PENDING(m.skill));
          if (pend) moves.set(PENDING(m.skill), [ZERO, pend]);
        }
        for (const l of [...locals].reverse()) {
          const curSkill = at.recs.skills?.[l.skill];
          if (curSkill && l.record_before) {
            const nextSkill = { ...l.record_before };
            for (const k of ['export', 'export_excluded_at']) delete nextSkill[k];
            for (const k of ['export', 'export_excluded_at']) if (k in curSkill) nextSkill[k] = curSkill[k];
            updates[l.skill] = nextSkill;
          } else {
            updates[l.skill] = l.record_before;
          }
          const curRef = l.local_ref ?? (g.rev(LEGACY_LOCAL(l.skill)) || !g.rev(LOCAL(l.skill)) ? LEGACY_LOCAL(l.skill) : LOCAL(l.skill));
          if (l.legacy_ref) {
            moves.set(curRef, [ZERO, g.rev(curRef) ?? ZERO]);
            moves.set(l.legacy_ref, [l.local_before ?? ZERO, g.rev(l.legacy_ref) ?? ZERO]);
          } else {
            moves.set(curRef, [l.local_before ?? ZERO, g.rev(curRef) ?? ZERO]);
          }
        }
        for (const p of pending) {
          const was = exists(p.ref) ? p.ref : null;
          const rec = updates[p.skill] ?? at.recs.skills[p.skill];
          if (!rec) continue;
          const { pending: _now, ...rest } = rec;
          updates[p.skill] = { ...rest, ...(was && p.pending ? { pending: p.pending } : {}) };
          moves.set(PENDING(p.skill), [was ?? ZERO, g.rev(PENDING(p.skill)) ?? ZERO]);
        }
        let commit = null;
        if (merges.length) {
          if (touchedSkills) {
            if (skills.size) top.set('skills', { mode: '040000', type: 'tree', oid: mktree(g, skills) });
            else top.delete('skills');
          }
          if (touchedTracked) {
            if (tracked.size) top.set('tracked', { mode: '040000', type: 'tree', oid: mktree(g, tracked) });
            else top.delete('tracked');
          }
          const tree = mktree(g, top);
          const subject = merges.length === 1 && merges[0].tracked && merges[0].source_id
            ? 'Roll back tracked ' + merges[0].skill + ' (' + merges[0].source_id + ') to before ' + what + '\n'
            : 'Roll back ' + merges.map((m) => m.skill).join(', ') + ' to before ' + what + '\n';
          commit = start && tree === g.must(['rev-parse', start + '^{tree}']).trim() ? null : g.must(['commit-tree', tree, ...(start ? ['-p', start] : []), '-F', '-'], { input: subject }).trim();
        }
        if (commit && work.base !== undefined && !fs.existsSync(pendingFile(g))) fs.writeFileSync(pendingFile(g), (work.base ?? 'empty') + '\n');
        if (Object.keys(updates).length || Object.keys(sourceUpdates).length) writeRecords(g, at, updates, [...(commit ? [[BRANCH, commit, start]] : []), ...[...moves].map(([ref, [v, o]]) => [ref, v, o]).filter(([, v, o]) => v !== o)], Object.keys(sourceUpdates).length ? sourceUpdates : null);
        if (commit) syncWorking(g, work, commit, merges.map((m) => handKeyOf(m)));
        return { commit, skills: merges.map((m) => m.skill), pending: pending.map((p) => p.skill), local: locals.map((l) => l.skill), base_lost: lost };
      } finally { unlock(); }
    },
  };
}

// The commit each merge an install recorded before writing it ended up as:
// the journal keeps the merge first, so a stop between the two leaves an
// entry with no commit. When the skill's update no longer waits, the merge
// landed and its commit is found on the branch; otherwise it never did and
// the entry goes.
export function settleMerges(paths, env, merges) {
  if (!merges?.some((m) => !m.commit && (m.release || (m.tracked && m.intent_subject)))) return merges ?? [];
  const bin = which('git', env);
  let g = null;
  try { g = bin ? openRepo(paths, env, bin) : null; } catch {}
  const head = g?.rev(BRANCH);
  return merges.flatMap((m) => {
    if (m.commit) return [m];
    if (m.tracked && m.source_id && m.intent_subject) {
      if (!head) return [];
      const range = m.head_before ? m.head_before + '..' + head : head;
      const commit = g.git(['log', '--reverse', '--format=%H', '--fixed-strings', '--grep=' + m.intent_subject, range, '--', 'tracked/' + m.source_id]).stdout.split('\n').filter(Boolean)[0];
      return commit ? [{ ...m, commit }] : [];
    }
    if (!m.release) return [m];
    if (!head || g.rev(PENDING(m.skill))) return [];
    const range = m.head_before ? m.head_before + '..' + head : head;
    const commit = g.git(['log', '--reverse', '--format=%H', '--fixed-strings', '--grep=Merge gskills ' + m.release + ' into ' + m.skill, range, '--', 'skills/' + m.skill]).stdout.split('\n').filter(Boolean)[0];
    return commit ? [{ ...m, commit }] : [];
  });
}

// The update waiting for each named skill, as a rollback puts it back: the
// pending ref and the record's pending field.
export function pendingNow(paths, env, names) {
  const bin = which('git', env);
  let g = null;
  try { g = bin ? openRepo(paths, env, bin) : null; } catch {}
  if (!g) return names.map((skill) => ({ skill, ref: null, pending: null }));
  const recs = records(g);
  return names.map((skill) => ({ skill, ref: g.rev(PENDING(skill)), pending: recs.skills[skill]?.pending ?? null }));
}

// What an uninstall does to the records: the history and every base stay, no
// record names an installed copy any more, so the copies a reinstall writes
// read as gskills' own until they are edited again, and waiting updates go.
export function detach(paths, env) {
  const bin = which('git', env);
  if (!bin || !fs.existsSync(paths.mine)) return null;
  const unlock = takeLock(paths);
  try {
    const g = openRepo(paths, env, bin, { save: true });
    const recs = records(g);
    const updates = {};
    const moves = [];
    for (const [name, r] of Object.entries(recs.skills)) {
      const { copies: _copies, pending: _pending, ...rest } = r;
      updates[name] = { ...rest, uninstalled: true };
      const pend = g.rev(PENDING(name));
      if (pend) moves.push([PENDING(name), ZERO, pend]);
    }
    if (Object.keys(updates).length) writeRecords(g, { recs, recRef: g.rev(RECORDS) }, updates, moves);
    return { repository: paths.mine, skills: Object.keys(updates).length };
  } finally { unlock(); }
}

// Writes a version's files into an installed copy, as a save refreshes one.
export const writeCopy = (root, dir, files, expected) => refreshCopy(root, dir, { files }, expected);

export const autosaveOn = (paths) => !fs.existsSync(offFile(paths));

// What the session-start save last saw, outside the repository: a digest of
// every file's path, type, mode, size, times and inode in the folders a save
// reads, and the skill folders in the harnesses' own folders. A session that
// finds both unchanged runs no git at all.
const seenFile = (paths) => paths.mine + '.seen.json';
// A walk past this many entries stops and reads as changed, so the save (which
// has its own budget) runs instead of an unbounded walk.
const SIGNATURE_CAP = 20_000;
const HARNESS_SIG_ROOT_CAP = 2000;
const HARNESS_SIG_ENTRY_CAP = 512;

function signature(paths, state, bin) {
  const h = createHash('sha256').update(String(bin) + '\0');
  let n = 0;
  const hashStat = (p, rel) => {
    let st;
    try { st = fs.lstatSync(p, { bigint: true }); } catch (e) { h.update(rel + '\0' + e.code + '\n'); return null; }
    h.update(rel + '\0' + st.mode + ' ' + st.size + ' ' + st.mtimeNs + ' ' + st.ctimeNs + ' ' + st.ino + '\n');
    if (st.isSymbolicLink()) {
      try { h.update(rel + '->' + fs.readlinkSync(p) + '\n'); } catch {}
    }
    return st;
  };
  const walk = (p, rel) => {
    if (++n > SIGNATURE_CAP) return;
    const st = hashStat(p, rel);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return;
    let list;
    try { list = fs.readdirSync(p).sort(); } catch (e) { h.update(rel + '/\0' + e.code + '\n'); return; }
    for (const name of list) walk(path.join(p, name), rel + '/' + name);
  };
  const walkHarnessRoot = (hr) => {
    if (++n > SIGNATURE_CAP) return;
    const relRoot = 'harness:' + hr.harness;
    const rootPath = hr.real ?? hr.dir;
    const rootSt = hashStat(rootPath, relRoot);
    if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return;
    let top;
    try { top = fs.readdirSync(rootPath).sort(); } catch (e) { h.update(relRoot + '/\0' + e.code + '\n'); return; }
    // Never certify a truncated harness root: overflow returns null so the bounded save runs.
    if (top.length > HARNESS_SIG_ROOT_CAP) { n = SIGNATURE_CAP + 1; return; }
    for (const name of top) {
      if (++n > SIGNATURE_CAP) return;
      const entryPath = path.join(rootPath, name);
      const entryRel = relRoot + '/' + name;
      const st = hashStat(entryPath, entryRel);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      let foreign = false;
      try {
        foreign = Boolean(fs.lstatSync(path.join(entryPath, '.git'), { throwIfNoEntry: false }) || INSTALLER_MARKERS.some((m) => fs.lstatSync(path.join(entryPath, m), { throwIfNoEntry: false })));
      } catch (e) {
        h.update(entryRel + '\0' + e.code + '\n');
        continue;
      }
      if (foreign) {
        h.update(entryRel + '\0foreign\n');
        continue;
      }
      // Breadth-first per-entry walk counted against SIGNATURE_CAP. Every admissible
      // skill (<= LIMITS.files files) is hashed in full; only folders already past
      // LIMITS.files (which inventory() refuses as GSKILLS_MINE_ADMISSION) stop at
      // HARNESS_SIG_ENTRY_CAP so one bloated folder does not disable the fast path.
      const queue = [[entryPath, entryRel]];
      let seen = 0;
      let regularFiles = 0;
      let capped = false;
      while (queue.length && !capped) {
        const [curPath, curRel] = queue.shift();
        let children;
        try { children = fs.readdirSync(curPath).sort(); } catch (e) { h.update(curRel + '/\0' + e.code + '\n'); continue; }
        for (const child of children) {
          if (++n > SIGNATURE_CAP) return;
          if (++seen > HARNESS_SIG_ENTRY_CAP && regularFiles > LIMITS.files) {
            h.update(entryRel + '\0entry-cap\n');
            capped = true;
            break;
          }
          const childPath = path.join(curPath, child);
          const childRel = curRel + '/' + child;
          const cst = hashStat(childPath, childRel);
          if (cst?.isFile()) regularFiles++;
          if (cst && !cst.isSymbolicLink() && cst.isDirectory()) queue.push([childPath, childRel]);
        }
      }
    }
  };
  const gitDir = path.join(paths.mine, '.git');
  const roots = [paths.state, offFile(paths), paths.journal, paths.skills, ...(state.harnesses?.['claude-code'] && !state.harnesses['claude-code'].resolver_only ? [pluginSkills(paths)] : []), path.join(paths.mine, 'skills'), path.join(paths.mine, 'tracked'), privateSourcesFile(paths),
    ...['HEAD', 'index', 'packed-refs', 'refs', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'].map((k) => path.join(gitDir, k))];
  for (const r of roots) { let real = r; try { real = fs.realpathSync(r); } catch {} walk(real, r); }
  for (const hr of harnessRoots(paths)) walkHarnessRoot(hr);
  return n > SIGNATURE_CAP ? null : h.digest('hex');
}

const names = (list, n = 5) => list.slice(0, n).join(', ') + (list.length > n ? ' and ' + (list.length - n) + ' more' : '');

// The one line a session start shows about the user's own skills, or null.
function sessionLine(r, stop, { newTracked = [], updatedTracked = [], skipped = [], projectFolders = [], pending = [] } = {}) {
  const parts = [];
  const saved = r?.saved.map((s) => s.skill) ?? [];
  if (r?.created) parts.push('gskills now keeps a history of your own skills in ' + r.repository + (saved.length ? ', and saved ' + names(saved) : '') + '. gskills mine log lists every version, and gskills mine autosave off stops these saves.');
  else if (saved.length) parts.push('gskills saved your own skills: ' + names(saved) + ' (gskills mine log lists every version).');
  if (newTracked.length) parts.push('Tracking ' + names(newTracked.map((s) => s.skill + ' (' + s.source_id + ')')) + ' from your harness folder' + (newTracked.length > 1 ? 's' : '') + ' as local history only (still loaded from where ' + (newTracked.length > 1 ? 'they sit' : 'it sits') + '; gskills mine sync include <source-id> --dry-run opts a source in).');
  if (updatedTracked.length) parts.push('Saved updated tracked skill' + (updatedTracked.length > 1 ? 's' : '') + ': ' + names(updatedTracked.map((s) => s.skill)) + ' (gskills mine log lists every version).');
  const safeLabel = (s) => (s.skill && nameFindings(s.skill).length ? (s.source_id ?? '[private skill]') : s.skill);
  const safeSkippedPath = (s) => (s.name && nameFindings(s.name).length ? path.join(path.dirname(s.path), '[private folder]') : s.path);
  for (const code of [...new Set((r?.held ?? []).map((s) => s.code))]) {
    const held = r.held.filter((s) => s.code === code).map(safeLabel);
    parts.push('Held back ' + names(held) + ' (' + code + ')' + (code === 'GSKILLS_MINE_COPIES_DIFFER' ? ': edited differently in the copy Claude Code loads and the one Codex loads; gskills mine save ' + held[0] + ' --from claude-code (or --from codex) keeps one.' : ': nothing of it went into the history, and a private copy is in ' + path.dirname(path.dirname(r.held.find((s) => s.code === code).copy)) + '; gskills mine status says why.'));
  }
  for (const code of [...new Set((r?.refused ?? []).map((s) => s.code))]) parts.push('Not saved ' + names(r.refused.filter((s) => s.code === code).map(safeLabel)) + ' (' + code + '); gskills mine status says why.');
  if (pending.length) parts.push('A new gskills release changes your edited skill' + (pending.length > 1 ? 's ' : ' ') + names(pending) + ', and its update merges cleanly with your edits. Your version stays until you say so: gskills mine merge ' + pending.slice(0, 5).join(' ') + ' applies it, and gskills mine merge <skill> --decline keeps yours as it is.');
  if (r?.unchecked && !r.left) parts.push('gskills ran out of time before it had checked ' + r.unchecked + ' skill' + (r.unchecked > 1 ? 's' : '') + ' (GSKILLS_MINE_SLOW); the next session start carries on, or gskills mine save checks them now.');
  if (r?.left) parts.push((saved.length ? 'The other ' : 'gskills ran out of time before saving ') + r.left.length + ' skill' + (r.left.length > 1 ? 's' : '') + (saved.length ? ' did not fit' : '') + ' in the ' + SESSION_BUDGET_MS / 1000 + '-second budget (GSKILLS_MINE_SLOW); the next session start carries on, or gskills mine save saves them now.');
  if (r?.walk_partial && !r?.left && !r?.unchecked) parts.push('The harness skill walk paused at its budget (GSKILLS_MINE_SLOW); the next session start resumes where it stopped, or gskills mine save finishes now.');
  if (stop) parts.push('gskills did not save your own skills (' + (stop.code ?? 'error') + '): ' + stop.message + (stop.fix ? ' Fix: ' + stop.fix : ''));
  if (skipped.length) parts.push('Skipped harness folder' + (skipped.length > 1 ? 's' : '') + ' not tracked: ' + names(skipped.map((s) => safeSkippedPath(s) + ' (' + s.detail + ')')) + '.');
  const safeProjectPath = (p) => (scanLine(p).length ? '[private project folder]' : p);
  if (projectFolders.length) parts.push('Project skill folder' + (projectFolders.length > 1 ? 's' : '') + ' not tracked automatically: ' + names(projectFolders.map(safeProjectPath)) + ' (gskills mine link <folder> adds one).');
  return parts.length ? parts.join(' ').replace(/\s*\n\s*/g, ' ') : null;
}

// The save gskills' SessionStart hook makes. It does nothing on an OpenClaw
// home, with autosave off, without git or while an install is running or has
// stopped part way, which it checks under the install lock; when nothing
// changed since the last session start and the last walk completed it runs no
// git. It tries the install lock and the mine lock once each and skips when
// either is held, reconciles installed edits and harness folders within the
// budget (resuming a cut-off walk at the next start), and leaves the rest for
// the next session start.
export function sessionSave(paths, env, state, { budgetMs = SESSION_BUDGET_MS, ceilingMs = null, now = () => Date.now(), cwd = null } = {}) {
  const deadline = now() + budgetMs;
  const ceiling = now() + (ceilingMs ?? Math.max(budgetMs, SESSION_CEILING_MS));
  const bin = which('git', env);
  if (!state?.skills || state.harnesses?.openclaw || !autosaveOn(paths) || !bin) return null;
  let seen = {};
  try { seen = JSON.parse(fs.readFileSync(seenFile(paths), 'utf8')) ?? {}; } catch {}
  const trackState = readTrackState(paths);
  const privSources = readPrivateSources(paths);
  const linkedEntries = linkedEntriesOf(paths, {}, privSources);
  const projectCandidates = discoverProjectSkillFolders(cwd, paths, linkedEntries);
  const freshProject = projectCandidates.filter((p) => !trackState.noticed.project.includes(p));
  const sig = signature(paths, state, bin);
  if (sig && seen.signature === sig && trackState.walk.last_completed_at !== null && !trackState.walk.in_progress && !freshProject.length) {
    const probe = probeGbrainSaveLog(paths, env, trackState, { deadline, now });
    if (probe.timed_out) {
      trackState.save_log.bin_sig = probe.bin_sig;
      trackState.save_log.timeout_until = probe.timeout_until;
      try { writeTrackState(paths, trackState); } catch {}
      return null;
    }
    if (probe.probed && probe.supported === false) {
      trackState.save_log.supported = false;
      trackState.save_log.bin_sig = probe.bin_sig;
      trackState.save_log.last_probed_at = probe.probed_at;
      trackState.save_log.timeout_until = null;
      try { writeTrackState(paths, trackState); } catch {}
    }
    if (!probe.supported || (!probe.priorityKeys.length && !probe.gap)) {
      if (probe.probed && probe.supported && (probe.nextCursor !== trackState.save_log.cursor || trackState.save_log.timeout_until)) {
        trackState.save_log.cursor = probe.nextCursor;
        trackState.save_log.gap = probe.gap;
        trackState.save_log.last_probed_at = probe.probed_at;
        trackState.save_log.timeout_until = null;
        try { writeTrackState(paths, trackState); } catch {}
      }
      return null;
    }
  }
  let unlock;
  try { unlock = takeInstallLock(paths); } catch { return null; }
  try {
    let journal = null;
    try { journal = readJson(paths.journal, null); } catch { return null; }
    if (journal?.status === 'running' || journal?.status === 'failed' || !autosaveOn(paths)) return null;
    try { state = readJson(paths.state); } catch { return null; }
    if (!state?.skills || state.harnesses?.openclaw) return null;
    const startedPartial = Boolean(readTrackState(paths).walk.in_progress);
    let r = null;
    let stop = null;
    try { r = save(paths, env, state, [], { deadline, ceiling, now }); } catch (e) {
      if (e.code === 'GSKILLS_MINE_BUSY') return null;
      stop = { code: e instanceof GskillsError ? e.code : null, message: e.message, fix: e.fix };
    }
    const afterTrack = r?.track_state ?? readTrackState(paths);
    const trackedSaved = r?.tracked_saved ?? [];
    const newTracked = trackedSaved.filter((s) => !afterTrack.noticed.tracked.includes(s.source_id));
    const updatedTracked = trackedSaved.filter((s) => afterTrack.noticed.tracked.includes(s.source_id));
    const newSkipped = (r?.skipped_folders ?? []).filter((s) => afterTrack.noticed.skipped[s.path] !== s.reason);
    if (newTracked.length || newSkipped.length || freshProject.length) {
      let unlockMine = null;
      try {
        unlockMine = takeLock(paths, { wait: false });
        const latest = readTrackState(paths);
        for (const s of newTracked) if (!latest.noticed.tracked.includes(s.source_id)) latest.noticed.tracked.push(s.source_id);
        for (const s of newSkipped) latest.noticed.skipped[s.path] = s.reason;
        for (const p of freshProject) if (!latest.noticed.project.includes(p)) latest.noticed.project.push(p);
        writeTrackState(paths, latest);
      } catch {} finally { if (unlockMine) unlockMine(); }
    }
    const done = !startedPartial && !stop && !r?.left && !r?.unchecked && !r?.walk_partial && !r?.working_folder?.startsWith('not');
    const pending = r?.pending ?? seen.pending ?? [];
    try { writeJson(seenFile(paths), { schema: SCHEMA, signature: done ? sig : null, stop: stop?.code ?? null, pending }, 0o600); } catch {}
    if (stop && seen.stop === stop.code) stop = null;
    const line = sessionLine(r, stop, { newTracked, updatedTracked, skipped: newSkipped, projectFolders: freshProject, pending: JSON.stringify(pending) === JSON.stringify(seen.pending ?? []) ? [] : pending });
    return line && {
      schema: SCHEMA,
      line,
      saved: r?.saved.map((s) => s.skill) ?? [],
      tracked_saved: trackedSaved.map((s) => ({ skill: s.skill, source_id: s.source_id, harness: s.harness, path: s.path })),
      skipped_folders: newSkipped,
      project_folders: freshProject,
      walk_partial: Boolean(r?.walk_partial),
      left: r?.left ?? [],
      created: Boolean(r?.created),
      code: stop?.code ?? r?.held[0]?.code ?? r?.refused[0]?.code ?? (r?.left || r?.unchecked || r?.walk_partial ? 'GSKILLS_MINE_SLOW' : null),
      pending_merges: pending,
    };
  } finally { unlock(); }
}

export function setAutosave(paths, on) {
  if (on) fs.rmSync(offFile(paths), { force: true });
  else {
    fs.mkdirSync(path.dirname(offFile(paths)), { recursive: true });
    const tmp = offFile(paths) + '.new-' + process.pid;
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, 'gskills does not save your own skills on its own. gskills mine autosave on turns that back on.\n', { flag: 'wx', mode: 0o644 });
    try { fs.renameSync(tmp, offFile(paths)); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  }
  return { schema: SCHEMA, autosave: on ? 'on' : 'off' };
}

// Undo and adopt (gskills mine undo, restore, drop, add, keep-local and
// forget). Each change to the history goes through openChange under the mine
// lock, after a save of the user's skills, and every installed copy is then
// written through activate (decision AD). undo, restore, drop, add and
// keep-local are recorded in the install journal, so gskills rollback puts the
// history, the installed copies and state.json back as they were.
const REVIEW_HOURS = 1;

function openChange(paths, env, name, { create = false } = {}) {
  const bin = needGit(env);
  const unlock = takeLock(paths);
  try {
    let g = openRepo(paths, env, bin, { save: true });
    if (!g && !create) throw new GskillsError('GSKILLS_USAGE', 'There is no history of your own skills in ' + paths.mine + ' yet, so there is no version of ' + name + ' to go back to. Nothing was changed.', { fix: 'gskills mine status' });
    if (!g) g = createRepo(paths, env, bin);
    const start = headState(g);
    refuseHead(g, start);
    const work = workingState(g, start.commit);
    if (work.hand.has(name)) throw new GskillsError('GSKILLS_MINE_DIRTY', 'skills/' + name + ' in ' + paths.mine + ' was changed by hand, so gskills changed nothing.', { fix: FIX.GSKILLS_MINE_DIRTY(name, paths) });
    const recs = records(g);
    const rec = recs.skills[name];
    return { g, work, rec, unlock, at: { head: start.commit, recs, recRef: g.rev(RECORDS), base: work.base }, entry: { skill: name, head_before: start.commit, base_before: g.rev(BASE(name)), record_before: rec } };
  } catch (e) { unlock(); throw e; }
}

// A record carried into a new version: what made it skipped (dropped,
// forgotten) goes, the rest stays.
const carried = (rec, kind) => { const { dropped: _d, forgotten: _f, uninstalled: _u, export_only: _eo, tree: _t, copies: _c, ...rest } = rec ?? {}; return { kind, ...rest }; };

function writeVersion(c, name, files, subject, kind, { sourceUpdates = null } = {}) {
  const { commit } = writeSave(c.g, c.at, { name, kind }, { files }, { ...carried(c.rec, kind), fingerprint: fingerprintOf(files), copies: {} }, { subject, sourceUpdates });
  if (c.at.head !== c.entry.head_before) syncWorking(c.g, c.work, c.at.head, [name]);
  return { ...c.entry, commit: commit?.commit ?? null };
}

// The commit that saved the version of a skill a commit holds.
const savedIn = (g, commit, name) => g.git(['log', '-1', '--format=%H', commit, '--', 'skills/' + name]).stdout.trim() || null;

// gskills mine undo: the version before the newest one, as a new commit.
function undoPlan(c, name, ships) {
  const head = c.at.head;
  const now = head && treeOf(c.g, head, name);
  if (!now) throw new GskillsError('GSKILLS_USAGE', 'No version of ' + name + ' is in your history now, so there is nothing to undo. Nothing was changed.', { fix: 'gskills mine log ' + name + '   (lists its versions; gskills mine restore ' + name + ' <version> brings one back)' });
  const last = savedIn(c.g, head, name);
  const parent = c.g.rev(last + '^');
  const prev = parent && treeOf(c.g, parent, name);
  if (!prev) throw new GskillsError('GSKILLS_USAGE', name + ' has one saved version, so there is no earlier one to put back. Nothing was changed.', { fix: ships ? 'gskills mine drop ' + name + '   (goes back to gskills\' own copy; gskills mine restore brings yours back)' : 'gskills mine log ' + name });
  return { tree: prev, version: savedIn(c.g, parent, name), undone: last };
}

// gskills mine restore: a version in the history of main that holds the skill.
function restorePlan(c, name, version) {
  const head = c.at.head;
  const commit = /^[0-9a-f]{4,64}$/.test(version ?? '') && head ? c.g.rev(version) : null;
  const tree = commit && c.g.git(['merge-base', '--is-ancestor', commit, head]).status === 0 ? treeOf(c.g, commit, name) : null;
  if (!tree) throw new GskillsError('GSKILLS_USAGE', 'There is no saved version ' + version + ' of ' + name + '. Nothing was changed.', { fix: 'gskills mine log ' + name + '   (lists its versions)' });
  return { tree, version: savedIn(c.g, commit, name), same: tree === treeOf(c.g, head, name) };
}

// Copies a change writes to: skips any copy the install left out or a followed
// source overrides, and on undo/restore/drop skips a Claude Code copy that does
// not exist on disk.
function activeCopies(paths, state, name, { create = false } = {}) {
  const leftOut = new Set(state.skills?.[name]?.left_out ?? []);
  return Object.fromEntries(Object.entries(copiesOf(paths, state, name)).filter(([k, d]) => {
    if (leftOut.has(k)) return false;
    if (k === 'codex' && state.follow_overrides?.[name]) return false;
    if (!create && k === 'claude-code' && !fs.lstatSync(d, { throwIfNoEntry: false })) return false;
    return true;
  }));
}

// Writes a version into every active installed copy of the skill (decision AD):
// the copy Codex loads, and the one Claude Code loads on a Claude Code install.
// A copy edited while this ran is kept in held/, never written over.
function activate(paths, state, name, files, targets) {
  const fingerprint = fingerprintOf(files);
  const written = {};
  const missed = [];
  const lines = [];
  for (const [k, d] of Object.entries(targets)) {
    let expected;
    try { expected = fs.lstatSync(d, { throwIfNoEntry: false }) ? inventory(d, name).fingerprint : undefined; } catch { expected = null; }
    fs.mkdirSync(path.dirname(d), { recursive: true });
    const w = expected === null ? false : refreshCopy(paths.gskills, d, { files }, expected);
    if (w === true) { written[k] = fingerprint; continue; }
    missed.push(k);
    if (w?.changed) { lines.push('An edit made to ' + d + ' while this ran is kept in ' + hold(paths, name, inventory(w.changed, name), k) + '.'); if (w.changed !== d) fs.rmSync(w.changed, { recursive: true, force: true }); }
  }
  return { written, missed, lines };
}

// Runs one change: the save first (nothing unsaved is written over), the
// check, then the journal, the history and the installed copies. A check that
// fails changes nothing and leaves the last install's journal as it was.
function runChange(paths, env, { command, name, create = false, pending = false, check, write, files, release = false, preserveJournal = false }) {
  const unlockInstall = takeInstallLock(paths);
  let journal = null;
  let priorJournal = null;
  try {
    const state = readJson(paths.state);
    const first = save(paths, env, state);
    const refused = first.refused.find((s) => !s.tracked && s.skill === name);
    if (refused) throw new GskillsError(refused.code, name + ' has an unsaved edit that could not be saved first (' + refused.reasons.join('; ') + '), so nothing was changed.', { fix: FIX[refused.code]?.(name, paths) ?? 'gskills mine status' });
    const kept = first.held.filter((s) => !s.tracked && s.skill === name);
    const targets = files ? activeCopies(paths, state, name, { create }) : {};
    const before = pending ? pendingNow(paths, env, [name]) : [];
    const c = openChange(paths, env, name, { create });
    let entry;
    let plan;
    try {
      plan = check(c, state);
      if (plan.same) return { plan, entry: null, first };
      try { priorJournal = fs.readFileSync(paths.journal); } catch {}
      journal = Journal.open(paths, { argv: ['gskills', 'mine', ...command.split(' ')] });
      journal.data.mine = { command, merges: [], ...(before.length ? { pending: before } : {}) };
      if (files) {
        for (const [k, d] of Object.entries(targets)) {
          journal.touch(d, k === 'openclaw' ? { removeEmptyParent: true } : undefined);
        }
        if (targets.openclaw) journal.data.openclaw_standalone_targets = [path.resolve(targets.openclaw)];
      }
      journal.touch(paths.state);
      const wrote = write(c, plan);
      const entries = Array.isArray(wrote) ? wrote : [wrote];
      entry = entries[0];
      journal.data.mine.merges.push(...entries);
      journal.save();
    } finally { c.unlock(); }
    const out = { plan, entry, first, held_first: kept };
    if (files) {
      const f = files(plan, c);
      const a = activate(paths, state, name, f, targets);
      const st = readJson(paths.state);
      if (release) {
        if (a.written['claude-code']) st.plugin_digests = { ...st.plugin_digests, [name]: installedDigest(targets['claude-code']) };
      } else if (Object.keys(a.written).length) noteCopies(paths, env, name, a.written);
      if (st.skills?.[name]) st.skills[name] = refreshedRecord(st.skills[name], f);
      if (a.written.openclaw && st.harnesses?.openclaw?.standalone_workspace && !st.harnesses?.openclaw?.resolver_only) {
        const wsSkills = new Set(Array.isArray(st.harnesses.openclaw.workspace_skills) ? st.harnesses.openclaw.workspace_skills : []);
        wsSkills.add(name);
        st.harnesses.openclaw.workspace_skills = [...wsSkills].sort();
      }
      writeJson(paths.state, st);
      for (const d of Object.values(targets)) journal.stamp(d);
      Object.assign(out, a);
    }
    journal.finish();
    if (preserveJournal && priorJournal) {
      fs.writeFileSync(paths.journal, priorJournal);
    }
    return out;
  } catch (e) {
    if (journal && journal.data.mine?.merges.length) {
      journal.finish();
      if (e instanceof GskillsError) { e.side = 'partial'; e.recovery = 'Part of the change was made. gskills rollback puts back what it changed, as it was before gskills mine ' + command + '.'; }
    } else if (journal) {
      if (priorJournal) fs.writeFileSync(paths.journal, priorJournal); else fs.rmSync(paths.journal, { force: true });
      fs.rmSync(path.join(paths.journalDir, journal.data.id), { recursive: true, force: true });
    }
    throw e;
  } finally { unlockInstall(); }
}

const kindOf = (state, rec, name) => rec?.kind ?? (state.skills?.[name] ? 'edited' : 'own');
const shipped = (paths, state, name) => Boolean(state.skills?.[name]) && fs.existsSync(path.join(paths.app, 'skills', name, 'SKILL.md'));

function lastLines(out, name, what) {
  const lines = [what];
  for (const s of out.held_first ?? []) lines.push('Your unsaved copy of ' + name + ' could not be saved first (' + s.code + '), so it is kept in ' + (s.copy ?? Object.values(s.copies).map((x) => x.copy).join(' and ')) + '.');
  lines.push(...(out.lines ?? []));
  if (out.missed?.length) lines.push(out.missed.map((k) => COPY[k]).join(' and ').replace(/^t/, 'T') + ' could not be written; gskills rollback puts back what this changed.');
  else lines.push('Each installed copy now has it; a new Claude Code or Codex session loads it. gskills rollback undoes this.');
  return lines;
}

function undoCommand(rest, { paths, env, say }) {
  if (rest.length !== 1 || !NAME.test(rest[0])) throw new GskillsError('GSKILLS_USAGE', 'gskills mine undo takes the name of one skill.', { fix: 'gskills mine undo <skill>' });
  const name = rest[0];
  const st = readJson(paths.state);
  const out = runChange(paths, env, { command: 'undo ' + name, name, check: (c) => undoPlan(c, name, shipped(paths, st, name)), write: (c, p) => writeVersion(c, name, readTree(c.g, p.tree), 'Undo ' + name + ': back to ' + p.version.slice(0, 12), kindOf(st, c.rec, name)), files: (p, c) => readTree(c.g, p.tree) });
  return say({ schema: SCHEMA, skill: name, undone: out.plan.undone, version: out.plan.version, commit: out.entry.commit, written: Object.keys(out.written), missed: out.missed }, lastLines(out, name, 'Undid ' + name + ': it is back to the version saved as ' + out.plan.version.slice(0, 12) + ', in a new version ' + out.entry.commit.slice(0, 12) + '. The version you undid stays in your history (gskills mine log ' + name + ').'));
}

const savedTrackedIn = (g, commit, sourceId) => g.git(['log', '-1', '--format=%H', commit, '--', 'tracked/' + sourceId]).stdout.trim() || null;

function restoreTrackedArchive(paths, env, sourceId, rec, version, privSources, { say }) {
  const bin = needGit(env);
  const g = openRepo(paths, env, bin);
  const head = g?.rev(BRANCH);
  const commit = /^[0-9a-f]{4,64}$/.test(version ?? '') && head ? g.rev(version) : null;
  const tree = commit && g.git(['merge-base', '--is-ancestor', commit, head]).status === 0 ? trackedTreeOf(g, commit, sourceId) : null;
  if (!tree) throw new GskillsError('GSKILLS_USAGE', 'There is no saved version ' + version + ' of ' + sourceId + '. Nothing was restored.', { fix: 'gskills mine log ' + sourceId + '   (lists its versions)' });
  const files = readTree(g, tree);
  const resolvedVersion = savedTrackedIn(g, commit, sourceId) ?? commit;
  const archivePath = writeRestoredArchive(paths, sourceId, rec.skill, files, { fingerprintOf, inventory });
  if (!archivePath) throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'Could not verify the restored archive for ' + sourceId + '.', { fix: 'Run the same command again' });
  const livePath = resolveSourcePath(paths, rec, privSources);
  return say(
    { schema: SCHEMA, skill: rec.skill, source_id: sourceId, version: resolvedVersion, mode: 'archive', restored_path: archivePath, live_path: livePath, live_untouched: true },
    [
      'Restored ' + rec.skill + ' (' + sourceId + ') version ' + resolvedVersion.slice(0, 12) + ' as an archive at ' + archivePath + '.',
      'The original harness folder' + (livePath ? ' (' + livePath + ')' : '') + ' was left untouched. Pass --write-back to overwrite the live harness folder with a journaled backup (gskills rollback undoes it).',
    ],
  );
}

function restoreTrackedWriteBack(paths, env, sourceId, version, { say }) {
  const unlockInstall = takeInstallLock(paths);
  let journal = null;
  let priorJournal = null;
  let liveWriteStarted = false;
  try {
    const state = readJson(paths.state);
    let shouldPreSave = false;
    {
      const preBin = which('git', env);
      const preG = preBin ? openRepo(paths, env, preBin) : null;
      const preRec = preG ? records(preG).sources?.[sourceId] : null;
      const prePriv = readPrivateSources(paths);
      const prePath = preRec?.kind === 'tracked' ? resolveSourcePath(paths, preRec, prePriv) : null;
      if (preRec?.kind === 'tracked') {
        const preCheck = verifyWriteBackTarget(paths, preRec.harness, prePath, prePriv.sources?.[sourceId]);
        if (!preCheck.ok) {
          throw new GskillsError('GSKILLS_MINE_ADMISSION', 'Refused --write-back for ' + sourceId + ': ' + preCheck.reason + '. Nothing was changed.', { fix: 'Restore as an archive instead: gskills mine restore ' + sourceId + ' ' + version });
        }
      }
      shouldPreSave = Boolean(preRec?.kind === 'tracked' && !preRec.untracked && !prePriv.sources?.[sourceId]?.untracked && prePath && fs.lstatSync(prePath, { throwIfNoEntry: false })?.isDirectory());
    }
    const first = shouldPreSave ? save(paths, env, state, [sourceId]) : { refused: [], held: [] };
    const refused = first.refused.find((s) => s.source_id === sourceId);
    if (refused) throw new GskillsError(refused.code, sourceId + ' has an unsaved edit that could not be saved first (' + refused.reasons.join('; ') + '), so nothing was changed.', { fix: FIX[refused.code]?.(sourceId, paths) ?? 'gskills mine status' });
    const kept = first.held.filter((s) => s.source_id === sourceId);
    const privSources = readPrivateSources(paths);
    const bin = needGit(env);
    const unlock = takeLock(paths);
    let rec;
    let targetCheck;
    let files;
    let resolvedVersion;
    let expectedFp;
    let savedCommit = null;
    let touched;
    try {
      const g = openRepo(paths, env, bin, { save: true });
      if (!g) throw new GskillsError('GSKILLS_USAGE', 'There is no history of your own skills in ' + paths.mine + ' yet. Nothing was changed.', { fix: 'gskills mine status' });
      const start = headState(g);
      refuseHead(g, start);
      const work = workingState(g, start.commit);
      if (work.hand.has('tracked/' + sourceId)) throw new GskillsError('GSKILLS_MINE_DIRTY', 'tracked/' + sourceId + ' in ' + paths.mine + ' was changed by hand, so gskills changed nothing.', { fix: FIX.GSKILLS_MINE_DIRTY(sourceId, paths) });
      const recs = records(g);
      rec = recs.sources?.[sourceId];
      if (!rec || rec.kind !== 'tracked') throw new GskillsError('GSKILLS_USAGE', 'No tracked source ' + sourceId + ' is in your history. Nothing was changed.', { fix: 'gskills mine status' });
      const commit = /^[0-9a-f]{4,64}$/.test(version ?? '') && start.commit ? g.rev(version) : null;
      const tree = commit && g.git(['merge-base', '--is-ancestor', commit, start.commit]).status === 0 ? trackedTreeOf(g, commit, sourceId) : null;
      if (!tree) throw new GskillsError('GSKILLS_USAGE', 'There is no saved version ' + version + ' of ' + sourceId + '. Nothing was changed.', { fix: 'gskills mine log ' + sourceId + '   (lists its versions)' });
      files = readTree(g, tree);
      resolvedVersion = savedTrackedIn(g, commit, sourceId) ?? commit;
      const livePath = resolveSourcePath(paths, rec, privSources);
      targetCheck = verifyWriteBackTarget(paths, rec.harness, livePath, privSources.sources?.[sourceId]);
      if (!targetCheck.ok) throw new GskillsError('GSKILLS_MINE_ADMISSION', 'Refused --write-back for ' + sourceId + ': ' + targetCheck.reason + '. Nothing was changed.', { fix: 'Restore as an archive instead: gskills mine restore ' + sourceId + ' ' + version });
      const fp = fingerprintOf(files);
      const findings = [...nameFindings(rec.skill), ...checkFiles(files)];
      if (findings.length) throw new GskillsError('GSKILLS_MINE_FLAGGED', 'Refused --write-back for ' + sourceId + ': ' + findings.map((f) => where(f)).join(', ') + ' looks private. Nothing was changed.', { fix: 'Restore as an archive instead: gskills mine restore ' + sourceId + ' ' + version });
      const liveExists = Boolean(fs.lstatSync(targetCheck.path, { throwIfNoEntry: false }));
      expectedFp = liveExists ? inventory(targetCheck.path, rec.skill).fingerprint : EXPECT_ABSENT;
      if (liveExists && expectedFp === fp && tree === trackedTreeOf(g, start.commit, sourceId)) {
        return say({ schema: SCHEMA, skill: rec.skill, source_id: sourceId, version: resolvedVersion, mode: 'write-back', live_path: targetCheck.path, commit: null, unchanged: true, live_untouched: true }, [rec.skill + ' (' + sourceId + ') is already at version ' + resolvedVersion.slice(0, 12) + '. Nothing was changed.']);
      }
      try { priorJournal = fs.readFileSync(paths.journal); } catch {}
      journal = Journal.open(paths, { argv: ['gskills', 'mine', 'restore', sourceId, version, '--write-back'] });
      journal.data.mine = { command: 'restore ' + sourceId + ' ' + version + ' --write-back', merges: [] };
      touched = { path: targetCheck.path, existed: liveExists, after: liveExists ? pathDigest(targetCheck.path) : BUSY };
      if (liveExists) {
        touched.backup = path.join(paths.journalDir, journal.data.id, 'backup', String(journal.data.touched.length));
        fs.mkdirSync(path.dirname(touched.backup), { recursive: true, mode: 0o700 });
        fs.cpSync(targetCheck.path, touched.backup, { recursive: true, verbatimSymlinks: true });
      }
      journal.data.touched.push(touched);
      const subject = 'Restore tracked ' + rec.skill + ' (' + sourceId + ') to ' + resolvedVersion.slice(0, 12);
      const intent = { skill: rec.skill, source_id: sourceId, tracked: true, head_before: start.commit, record_before: rec, commit: null, intent_subject: subject };
      journal.data.mine.merges.push(intent);
      journal.save();
      const at = { head: start.commit, recs, recRef: g.rev(RECORDS), base: work.base };
      const res = writeTrackedSave(g, at, sourceId, rec.skill, rec.harness, { files, fingerprint: fp }, rec, { subject });
      savedCommit = res.commit?.commit ?? null;
      if (savedCommit) syncWorking(g, work, at.head, ['tracked/' + sourceId]);
      intent.commit = savedCommit;
      journal.save();
      if (!fs.lstatSync(targetCheck.root, { throwIfNoEntry: false })) {
        const preMkdir = verifyWriteBackTarget(paths, rec.harness, targetCheck.path, privSources.sources?.[sourceId]);
        if (!preMkdir.ok || preMkdir.rootReal !== targetCheck.rootReal) {
          journal.data.touched = journal.data.touched.filter((t) => t.path !== targetCheck.path);
          journal.finish();
          journal = null;
          throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'Could not write ' + targetCheck.path + ' because a symbolic link or unsafe harness root appeared while restoring. Nothing was written to the folder.', {
            fix: 'gskills rollback   (undoes the restore commit) or run the restore again',
            side: 'partial',
            recovery: 'Part of the restore was made. gskills rollback puts back what it changed, as it was before gskills mine restore --write-back.',
          });
        }
        fs.mkdirSync(targetCheck.root, { recursive: true });
      }
      const homeResolved = path.resolve(paths.home);
      const symlinkStopDir = targetCheck.path.startsWith(homeResolved + path.sep) ? homeResolved : null;
      liveWriteStarted = true;
      const w = refreshCopy(targetCheck.root, targetCheck.path, { files }, expectedFp, { expectedRootReal: targetCheck.rootReal, symlinkStopDir });
      if (w !== true) {
        let heldCopy = null;
        if (w?.changed) {
          try { heldCopy = hold(paths, 'tracked-' + sourceId, inventory(w.changed, rec.skill)); } catch {}
          if (heldCopy && w.changed !== targetCheck.path) fs.rmSync(w.changed, { recursive: true, force: true });
        }
        if (w === false || w?.changed === targetCheck.path) {
          journal.data.touched = journal.data.touched.filter((t) => t.path !== targetCheck.path);
          journal.save();
        } else {
          journal.stamp(targetCheck.path, BUSY);
        }
        journal.finish();
        journal = null;
        const detail = heldCopy
          ? 'Could not write ' + targetCheck.path + ' because it changed while restoring. Your edit was kept in ' + heldCopy + '.'
          : w?.changed
            ? 'Could not write ' + targetCheck.path + ' because it changed while restoring.' + (w.changed !== targetCheck.path ? ' Your edit is still at ' + w.changed + '.' : ' Nothing was written to the folder.')
            : 'Could not write ' + targetCheck.path + ' because a symbolic link or unsafe target appeared while restoring. Nothing was written to the folder.';
        throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', detail, {
          fix: 'gskills rollback   (undoes the restore commit) or run the restore again',
          side: 'partial',
          recovery: 'Part of the restore was made. gskills rollback puts back what it changed, as it was before gskills mine restore --write-back.',
        });
      }
      touched.after = pathDigest(targetCheck.path);
      journal.finish();
      const lines = [
        'Restored ' + rec.skill + ' (' + sourceId + ') to version ' + resolvedVersion.slice(0, 12) + (savedCommit ? ', recorded as ' + savedCommit.slice(0, 12) : '') + ', and wrote it back to ' + targetCheck.path + '.',
      ];
      for (const s of kept) lines.push('Your unsaved copy of ' + rec.skill + ' could not be saved first (' + s.code + '), so it is kept in ' + s.copy + '.');
      lines.push('A new session loads the restored folder; gskills rollback undoes both the live folder and the history commit.');
      return say({ schema: SCHEMA, skill: rec.skill, source_id: sourceId, version: resolvedVersion, mode: 'write-back', live_path: targetCheck.path, commit: savedCommit, written: [rec.harness], live_untouched: false }, lines);
    } finally { unlock(); }
  } catch (e) {
    if (journal && journal.data.mine?.merges.length) {
      if (!liveWriteStarted) journal.data.touched = [];
      journal.finish();
      if (e instanceof GskillsError) { e.side = 'partial'; e.recovery = 'Part of the restore was made. gskills rollback puts back what it changed, as it was before gskills mine restore --write-back.'; }
    } else if (journal) {
      if (priorJournal) fs.writeFileSync(paths.journal, priorJournal); else fs.rmSync(paths.journal, { force: true });
      fs.rmSync(path.join(paths.journalDir, journal.data.id), { recursive: true, force: true });
    }
    throw e;
  } finally { unlockInstall(); }
}

function restoreCommand(rest, { paths, env, say }) {
  const writeBack = rest.includes('--write-back');
  const args = rest.filter((a) => a !== '--write-back');
  const explicitInstalled = args[0]?.startsWith('skills/') && NAME.test(args[0].slice(7));
  if (args.some((a) => a.startsWith('-')) || args.length !== 2 || (!NAME.test(args[0]) && !SOURCE_ID_RE.test(args[0]) && !explicitInstalled)) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine restore takes a skill or source id and one of its versions, with optional --write-back for tracked folders.', { fix: 'gskills mine restore <skill | source-id | skills/<name>> <version> [--write-back]   (gskills mine log lists versions)' });
  }
  const [target, version] = args;
  const st = readJson(paths.state);
  const bin = needGit(env);
  const g0 = openRepo(paths, env, bin);
  const head0 = g0?.rev(BRANCH);
  const recs0 = g0 ? records(g0) : { schema: SCHEMA, skills: {}, sources: {} };
  const privSources = readPrivateSources(paths);
  if (SOURCE_ID_RE.test(target)) {
    const sourceId = resolveTrackedAlias(paths, target, recs0, privSources);
    const rec = recs0.sources?.[sourceId];
    if (!rec || rec.kind !== 'tracked') throw new GskillsError('GSKILLS_USAGE', 'No tracked source ' + target + ' is in your history. Nothing was changed.', { fix: 'gskills mine status' });
    return writeBack ? restoreTrackedWriteBack(paths, env, sourceId, version, { say }) : restoreTrackedArchive(paths, env, sourceId, rec, version, privSources, { say });
  }
  let name = target;
  if (explicitInstalled) {
    if (writeBack) throw new GskillsError('GSKILLS_USAGE', '--write-back applies to tracked harness folders, not installed skills. Nothing was changed.', { fix: 'gskills mine restore ' + target + ' ' + version });
    name = target.slice(7);
  } else {
    const hasInstalled = Boolean(head0 && g0.git(['log', '-1', '--format=%H', head0, '--', 'skills/' + target]).stdout.trim());
    const trackedMatches = Object.values(recs0.sources ?? {}).filter((s) => s.kind === 'tracked' && s.skill === target);
    if (writeBack) {
      if (trackedMatches.length > 1) throw collisionError('restore', target, trackedMatches.map((s) => ({ source_id: s.source_id, kind: 'tracked', skill: s.skill, harness: s.harness, path: resolveSourcePath(paths, s, privSources) })));
      if (trackedMatches.length === 0) throw new GskillsError('GSKILLS_USAGE', '--write-back applies to tracked harness folders; ' + target + ' is not a tracked harness source. Nothing was changed.', { fix: 'gskills mine restore ' + target + ' ' + version });
      return restoreTrackedWriteBack(paths, env, trackedMatches[0].source_id, version, { say });
    }
    if (hasInstalled && trackedMatches.length > 0) {
      throw collisionError('restore', target, [
        { source_id: 'skills/' + target, kind: 'installed', skill: target, path: path.join(paths.skills, target) },
        ...trackedMatches.map((s) => ({ source_id: s.source_id, kind: 'tracked', skill: s.skill, harness: s.harness, path: resolveSourcePath(paths, s, privSources) })),
      ]);
    }
    if (!hasInstalled && trackedMatches.length > 1) {
      throw collisionError('restore', target, trackedMatches.map((s) => ({ source_id: s.source_id, kind: 'tracked', skill: s.skill, harness: s.harness, path: resolveSourcePath(paths, s, privSources) })));
    }
    if (!hasInstalled && trackedMatches.length === 1) {
      return restoreTrackedArchive(paths, env, trackedMatches[0].source_id, trackedMatches[0], version, privSources, { say });
    }
  }
  const out = runChange(paths, env, { command: 'restore ' + name + ' ' + version, name, check: (c) => restorePlan(c, name, version), write: (c, p) => writeVersion(c, name, readTree(c.g, p.tree), 'Restore ' + name + ' to ' + p.version.slice(0, 12), kindOf(st, c.rec, name)), files: (p, c) => readTree(c.g, p.tree) });
  if (!out.entry) return say({ schema: SCHEMA, skill: name, version: out.plan.version, commit: null, unchanged: true }, [name + ' is already the version saved as ' + out.plan.version.slice(0, 12) + '. Nothing was changed.']);
  return say({ schema: SCHEMA, skill: name, version: out.plan.version, commit: out.entry.commit, written: Object.keys(out.written), missed: out.missed }, lastLines(out, name, 'Restored ' + name + ' to the version saved as ' + out.plan.version.slice(0, 12) + ', as a new version ' + out.entry.commit.slice(0, 12) + '.'));
}

async function dropCommand(rest, { paths, env, say, terminal }) {
  const yes = rest.includes('--yes') || rest.includes('-y');
  const names = rest.filter((a) => a !== '--yes' && a !== '-y');
  if (names.length !== 1 || !NAME.test(names[0])) throw new GskillsError('GSKILLS_USAGE', 'gskills mine drop takes the name of one skill.', { fix: 'gskills mine drop <skill> [--yes]' });
  const name = names[0];
  const st = readJson(paths.state);
  if (!shipped(paths, st, name)) throw new GskillsError('GSKILLS_USAGE', name + ' is not a skill gskills ships, so there is no copy of gskills\' own to go back to. Nothing was changed.', { fix: 'gskills mine undo ' + name + '   (or gskills mine restore ' + name + ' <version>)' });
  const back = 'gskills mine restore ' + name + ' <version> brings your version back (gskills mine log ' + name + ' lists them)';
  if (!yes) {
    if (!terminal.isTTY) throw new GskillsError('GSKILLS_USAGE', 'gskills mine drop ' + name + ' puts gskills\' own copy back in place of yours, so it asks first, and there is no terminal to ask in. Nothing was changed.', { fix: 'gskills mine drop ' + name + ' --yes   (' + back + ')' });
    const answer = await terminal.ask('Go back to gskills\' own copy of ' + name + '? Your versions stay in your history, and ' + back + '. [y/N] ');
    if (!/^y/i.test(answer ?? '')) return say({ schema: SCHEMA, skill: name, dropped: false }, ['Kept your version of ' + name + '. Nothing was changed.']);
  }
  const files = inventory(path.join(paths.app, 'skills', name), name).files;
  const out = runChange(paths, env, {
    command: 'drop ' + name, name, pending: true, release: true,
    check: (c) => ({ same: !treeOf(c.g, c.at.head, name) && Boolean(c.rec?.dropped) }),
    write: (c) => {
      const top = c.at.head ? lsTree(c.g, c.at.head + '^{tree}') : new Map();
      const skills = top.has('skills') ? lsTree(c.g, top.get('skills').oid) : new Map();
      let commit = null;
      if (skills.has(name)) {
        skills.delete(name);
        if (skills.size) top.set('skills', { mode: '040000', type: 'tree', oid: mktree(c.g, skills) }); else top.delete('skills');
        commit = c.g.must(['commit-tree', mktree(c.g, top), '-p', c.at.head, '-F', '-'], { input: 'Drop ' + name + ': back to gskills\' copy\n' }).trim();
        if (c.at.base !== undefined && !fs.existsSync(pendingFile(c.g))) fs.writeFileSync(pendingFile(c.g), (c.at.base ?? 'empty') + '\n');
      }
      const { pending: _p, ...rest } = carried(c.rec, kindOf(st, c.rec, name));
      const pend = c.g.rev(PENDING(name));
      writeRecord(c.g, c.at, name, { ...rest, dropped: { at: new Date().toISOString() } }, [...(commit ? [[BRANCH, commit, c.at.head]] : []), ...(pend ? [[PENDING(name), ZERO, pend]] : [])]);
      if (commit) { c.at.head = commit; syncWorking(c.g, c.work, commit, [name]); }
      return { ...c.entry, commit };
    },
    files: () => files,
  });
  if (!out.entry) return say({ schema: SCHEMA, skill: name, dropped: true, unchanged: true }, [name + ' is already gskills\' own copy. Nothing was changed.']);
  return say({ schema: SCHEMA, skill: name, dropped: true, commit: out.entry.commit, written: Object.keys(out.written), missed: out.missed }, lastLines(out, name, 'Dropped your version of ' + name + ': gskills\' own copy is back' + (out.entry.commit ? ', recorded as ' + out.entry.commit.slice(0, 12) : '') + '. ' + back.replace(/^g/, 'G') + '.'));
}

function rewriteFrontmatterName(buf, name) {
  const raw = buf.toString('utf8');
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = bom ? raw.slice(1) : raw;
  const yamlVal = /^(?:true|false|null|yes|no|on|off|y|n|\d)/i.test(name) ? JSON.stringify(name) : name;
  const empty = text.match(/^(---\r?\n)(---(?:\r?\n|$))/);
  if (empty) {
    const eol = empty[1].includes('\r\n') ? '\r\n' : '\n';
    return Buffer.from(bom + empty[1] + 'name: ' + yamlVal + eol + empty[2] + text.slice(empty[0].length), 'utf8');
  }
  const m = text.match(/^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
  if (!m) return buf;
  const eol = m[1].includes('\r\n') ? '\r\n' : '\n';
  const lines = m[2].split(/\r?\n/);
  const out = [];
  let replaced = false;
  for (let i = 0; i < lines.length; i++) {
    if (!replaced && /^(?:name|"name"|'name')\s*:\s*/.test(lines[i])) {
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || (lines[i + 1] === '' && i + 2 < lines.length && /^\s/.test(lines[i + 2])))) i++;
      out.push('name: ' + yamlVal);
      replaced = true;
    } else {
      out.push(lines[i]);
    }
  }
  if (!replaced) out.unshift('name: ' + yamlVal);
  return Buffer.from(bom + m[1] + out.join(eol) + m[3] + text.slice(m[0].length), 'utf8');
}

const harnessDirs = (paths) => [path.join(paths.claude, 'skills'), path.join(paths.home, '.agents', 'skills'), path.join(paths.codex, 'skills')];

function addCommand(rest, { paths, env, say, preserveJournal = false, noOpenclawIndex = false }) {
  let as = null;
  let localOnly = false;
  const args = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--as' && rest[i + 1]) as = rest[++i];
    else if (rest[i] === '--local-only') localOnly = true;
    else if (rest[i].startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'gskills mine add does not take ' + rest[i] + '.', { fix: 'gskills mine add <folder | source-id> [--as <name>] [--local-only]' });
    else args.push(rest[i]);
  }
  if (args.length !== 1) throw new GskillsError('GSKILLS_USAGE', 'gskills mine add takes one skill folder or tracked source id.', { fix: 'gskills mine add <folder | source-id> [--as <name>] [--local-only]' });
  const bin0 = which('git', env);
  const g0 = bin0 ? openRepo(paths, env, bin0) : null;
  const recs0 = g0 ? records(g0) : { schema: SCHEMA, skills: {}, sources: {} };
  const privSources0 = readPrivateSources(paths);
  let dir = path.resolve(expandHome(args[0], paths.home));
  if (SOURCE_ID_RE.test(args[0]) && !fs.lstatSync(dir, { throwIfNoEntry: false })) {
    const sourceId = resolveTrackedAlias(paths, args[0], recs0, privSources0);
    const rec = recs0.sources?.[sourceId];
    const priv = privSources0.sources?.[sourceId];
    const resolved = rec?.kind === 'tracked' || priv?.kind === 'tracked' ? resolveSourcePath(paths, rec ?? priv, privSources0) : null;
    if (!resolved) throw new GskillsError('GSKILLS_USAGE', 'No tracked source ' + args[0] + ' has a live folder on disk. Nothing was added.', { fix: 'gskills mine status' });
    dir = path.resolve(resolved);
  }
  const srcStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  const isFlatMd = Boolean(localOnly && srcStat?.isFile() && !srcStat.isSymbolicLink() && dir.toLowerCase().endsWith('.md'));
  if (!isFlatMd && !srcStat?.isDirectory()) {
    throw new GskillsError('GSKILLS_USAGE', dir + ' is not a folder. Nothing was added.', { fix: 'gskills mine add <folder with a SKILL.md>' });
  }
  if (srcStat.isSymbolicLink()) {
    throw new GskillsError('GSKILLS_MINE_ADMISSION', dir + ' is a symbolic link, not a real folder or file. Nothing was added.', { fix: 'Pass a real skill folder (or flat .md with --local-only), not a symlink' });
  }
  const name = as ?? (isFlatMd ? (slugifySkillName(path.basename(dir, path.extname(dir))) || path.basename(dir, path.extname(dir))) : path.basename(dir));
  if (isFlatMd && !NAME.test(name)) {
    throw new GskillsError('GSKILLS_MINE_ADMISSION', 'Invalid skill name ' + JSON.stringify(name) + ': must be lowercase kebab-case (a-z, 0-9, hyphens). Nothing was added.', { fix: 'Pass --as <kebab-case-name>, then run the same command again' });
  }
  const st = readJson(paths.state);
  const other = 'gskills mine add ' + shellQuote(args[0]) + ' --as <another-name>';
  if (state_ships(paths, st, name)) throw new GskillsError('GSKILLS_MINE_ADMISSION', 'gskills ships a skill named ' + name + ', so a skill of your own with that name would load in its place and its updates would be lost. Nothing was added.', { fix: other + '   (to change gskills\' own ' + name + ', edit it in ' + path.join(paths.skills, name) + '; gskills keeps that edit in your history)' });
  if (Object.values(copiesOf(paths, st, name)).some((d) => fs.lstatSync(d, { throwIfNoEntry: false }))) throw new GskillsError('GSKILLS_MINE_ADMISSION', 'You already have a skill named ' + name + ' in ' + paths.skills + '. Nothing was added.', { fix: other + '   (or gskills mine save ' + name + ' to keep your edit of the one you have)' });
  const dirReal = realPathSafe(dir);
  const activeTracked = Object.values(recs0.sources ?? {}).filter((s) => s.kind === 'tracked' && !s.untracked);
  const promoted = activeTracked.find((s) => {
    const sp = resolveSourcePath(paths, s, privSources0);
    return sp && (path.resolve(sp) === dir || (dirReal && realPathSafe(sp) === dirReal));
  }) ?? null;
  const collisions = activeTracked.filter((s) => s.skill === name && s.source_id !== promoted?.source_id);
  if (collisions.length) {
    const err = collisionError('add', name, collisions.map((s) => ({ source_id: s.source_id, kind: 'tracked', skill: s.skill, harness: s.harness, path: resolveSourcePath(paths, s, privSources0) })));
    err.fix = other + '   (or untrack the colliding source: gskills mine untrack ' + collisions[0].source_id + ')';
    throw err;
  }

  let tempStageRoot = null;
  let inv;
  let lintDir = dir;
  let normalizedDescription = false;
  try {
    if (isFlatMd) {
      const rawBuf = fs.readFileSync(dir);
      if (rawBuf.length > LIMITS.skillMd) {
        throw new GskillsError('GSKILLS_MINE_ADMISSION', dir + ' is ' + rawBuf.length + ' bytes, more than the 256 KB gskills keeps. Nothing was added.', { fix: 'Shorten the file, then run the same command again' });
      }
      const norm = normalizeSkillMarkdown(rawBuf.toString('utf8'), { slug: name, sourcePath: dir });
      if (!norm.ok) throw new GskillsError('GSKILLS_MINE_ADMISSION', dir + ' could not be normalized into SKILL.md: ' + (norm.reason || 'invalid frontmatter') + '. Nothing was added.', { fix: 'Pass --as <kebab-case-name> or add valid YAML frontmatter, then retry' });
      normalizedDescription = Boolean(norm.changed);
      tempStageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-add-'));
      const stageDir = path.join(tempStageRoot, name);
      fs.mkdirSync(stageDir, { recursive: true });
      fs.writeFileSync(path.join(stageDir, 'SKILL.md'), norm.text, 'utf8');
      inv = inventory(stageDir, name);
      lintDir = stageDir;
    } else {
      inv = inventory(dir, name);
    }
    if (inv.problems.length) throw new GskillsError('GSKILLS_MINE_ADMISSION', dir + ' is not a skill folder gskills keeps: ' + inv.problems.join('; ') + '. Nothing was added.', { fix: 'Change what it names, then run the same command again' + (as ? '' : ' (--as <name> gives it another name)') });
    const md = inv.files.find((f) => f.path === 'SKILL.md');
    let mdChanged = false;
    if (md && as) {
      md.data = rewriteFrontmatterName(md.data, name);
      mdChanged = true;
    }
    if (md && localOnly && st?.harnesses?.openclaw) {
      const mdStr = md.data.toString('utf8');
      const descState = inspectSkillDescriptionState(mdStr);
      if (!descState.validSingleLine || (descState.dependsOn.length > 0 && !descState.hasComposes)) {
        const norm = normalizeSkillMarkdown(mdStr, { slug: name, sourcePath: dir });
        if (norm.ok && norm.changed) {
          md.data = Buffer.from(norm.text, 'utf8');
          normalizedDescription = true;
          mdChanged = true;
        }
      }
    }
    if (md && mdChanged) {
      if (md.data.length > LIMITS.skillMd) throw new GskillsError('GSKILLS_MINE_ADMISSION', dir + ' is not a skill folder gskills keeps: SKILL.md is ' + md.data.length + ' bytes after normalizing frontmatter, more than the 256 KB gskills keeps. Nothing was added.', { fix: 'Shorten SKILL.md or pick a shorter --as name, then run the same command again' });
      const totalBytes = inv.files.reduce((sum, f) => sum + f.data.length, 0);
      if (totalBytes > LIMITS.bytes) throw new GskillsError('GSKILLS_MINE_ADMISSION', dir + ' is not a skill folder gskills keeps: it holds ' + totalBytes + ' bytes after normalizing frontmatter, more than 16 MB. Nothing was added.', { fix: 'Shorten SKILL.md or pick a shorter --as name, then run the same command again' });
      inv.fingerprint = fingerprintOf(inv.files);
      if (!tempStageRoot && localOnly) {
        tempStageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-add-'));
        const stageDir = path.join(tempStageRoot, name);
        fs.mkdirSync(stageDir, { recursive: true });
        for (const f of inv.files) {
          const outPath = path.join(stageDir, f.path);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, f.data, { mode: parseInt(f.mode, 8) & 0o777 });
        }
        lintDir = stageDir;
      }
    }
    const findings = [...nameFindings(name), ...checkFiles(inv.files)];
    if (!localOnly && findings.length) {
      const copy = hold(paths, name, inv);
      throw new GskillsError('GSKILLS_MINE_FLAGGED', name + ' was not added: ' + findings.map((f) => where(f)).join(', ') + ' looks private. Nothing of it went into your history or your installed skills; a private copy is in ' + copy + '.', { fix: 'Take out what it names, then run the same command again; or keep this one only on this machine: gskills mine keep-local ' + name + ' (or add it directly as local-only, never pushed: gskills mine add ' + shellQuote(args[0]) + (as ? ' --as ' + as : '') + ' --local-only)' });
    }
    if (localOnly) {
      const lintRes = lintSkillFolder(lintDir, { name, kind: 'path', state: st });
      const lintErrors = (lintRes?.findings ?? []).filter((f) => f.severity === 'error');
      if (lintErrors.length) {
        throw new GskillsError('GSKILLS_MINE_ADMISSION', dir + ' failed mine lint: ' + lintErrors.map((f) => f.message).join('; ') + '. Nothing was added.', { fix: 'Fix the lint errors, then run gskills mine add --local-only again' });
      }
    }
  } finally {
    if (tempStageRoot) fs.rmSync(tempStageRoot, { recursive: true, force: true });
  }
  let promotedId = null;
  const out = runChange(paths, env, {
    command: 'add ' + name + (localOnly ? ' --local-only' : ''),
    name,
    create: true,
    preserveJournal,
    check: (c) => {
      if (localOnly) migrateLocalNamespace(c.g, { followed: name === 'followed' });
      const priv = readPrivateSources(paths);
      const postTracked = Object.values(c.at.recs.sources ?? {}).filter((s) => s.kind === 'tracked' && !s.untracked);
      const hit = postTracked.find((s) => {
        const sp = resolveSourcePath(paths, s, priv);
        return sp && (path.resolve(sp) === dir || (dirReal && realPathSafe(sp) === dirReal));
      }) ?? null;
      const postCollisions = postTracked.filter((s) => s.skill === name && s.source_id !== hit?.source_id);
      if (postCollisions.length) {
        const err = collisionError('add', name, postCollisions.map((s) => ({ source_id: s.source_id, kind: 'tracked', skill: s.skill, harness: s.harness, path: resolveSourcePath(paths, s, priv) })));
        err.fix = other + '   (or untrack the colliding source: gskills mine untrack ' + postCollisions[0].source_id + ')';
        throw err;
      }
      return { promoted: hit };
    },
    write: (c, plan) => {
      if (localOnly) {
        // Atomic single-step local-only write: writes ONLY to non-exportable LOCAL(name)
        // ref and marks export: 'local-only' WITHOUT ever modifying refs/heads/main!
        const nowIso = new Date().toISOString();
        const prev = localRefOf(c.g, name);
        const before = prev.commit;
        const migrating = prev.commit && prev.ref !== LOCAL(name);
        const tree = mktree(c.g, [['skills', { mode: '040000', type: 'tree', oid: mktree(c.g, [[name, { mode: '040000', type: 'tree', oid: writeTree(c.g, inv.files) }]]) }]]);
        const commit = c.g.must(['commit-tree', tree, ...(before ? ['-p', before] : []), '-F', '-'], { input: 'Add ' + name + ' (local-only)\n' }).trim();
        const moves = migrating ? [[LOCAL(name), commit, null], [prev.ref, ZERO, before]] : [[LOCAL(name), commit, before]];
        const sourceUpdates = {};
        let promoEntry = null;
        if (plan.promoted) {
          const prevRec = c.at.recs.sources[plan.promoted.source_id];
          const { export_repo_id: _r, export_included_at: _i, export_review_id: _rv, export_digest: _d, export_tree: _t, ...restRec } = prevRec;
          sourceUpdates[plan.promoted.source_id] = { ...restRec, export: 'local-only', export_rev: (Number(prevRec.export_rev) || 0) + 1, promoted_to: name, untracked: { at: nowIso, reason: 'promoted' } };
          promotedId = plan.promoted.source_id;
          promoEntry = { skill: name, source_id: plan.promoted.source_id, tracked: true, promoted: true, head_before: c.entry.head_before, record_before: prevRec, commit };
        }
        writeRecords(
          c.g,
          c.at,
          { [name]: { ...(c.rec ?? { kind: 'own' }), kind: 'own', export: 'local-only', export_excluded_at: nowIso, local_only: true, local: { commit, fingerprint: inv.fingerprint, at: nowIso } } },
          moves,
          sourceUpdates,
        );
        const localEntry = { skill: name, kind: 'local', local_only: true, commit, local_before: before, local_ref: LOCAL(name), ...(migrating ? { legacy_ref: prev.ref } : {}), record_before: c.rec };
        return promoEntry ? [localEntry, promoEntry] : localEntry;
      }
      if (!plan.promoted) return writeVersion(c, name, inv.files, 'Add ' + name, 'own');
      const prevRec = c.at.recs.sources[plan.promoted.source_id];
      const { export_repo_id: _r, export_included_at: _i, export_review_id: _rv, export_digest: _d, export_tree: _t, ...restRec } = prevRec;
      const nextRec = { ...restRec, export: 'local-only', export_rev: (Number(prevRec.export_rev) || 0) + 1, promoted_to: name, untracked: { at: new Date().toISOString(), reason: 'promoted' } };
      const entry = writeVersion(c, name, inv.files, 'Add ' + name, 'own', { sourceUpdates: { [plan.promoted.source_id]: nextRec } });
      promotedId = plan.promoted.source_id;
      return [entry, { skill: name, source_id: plan.promoted.source_id, tracked: true, promoted: true, head_before: c.entry.head_before, record_before: prevRec, commit: entry.commit }];
    },
    files: () => inv.files,
  });
  if (promotedId) cancelSourceReviews(paths, promotedId);
  // Enforce real depth-1 <slug>/SKILL.md copies on disk (never symlinks).
  const writtenDirs = {};
  const allTargets = copiesOf(paths, st, name);
  for (const k of Object.keys(out.written ?? {})) {
    const targetDir = allTargets[k];
    if (!targetDir) continue;
    const dstStat = fs.lstatSync(targetDir, { throwIfNoEntry: false });
    const mdStat = fs.lstatSync(path.join(targetDir, 'SKILL.md'), { throwIfNoEntry: false });
    if (!dstStat || dstStat.isSymbolicLink() || !dstStat.isDirectory() || !mdStat || mdStat.isSymbolicLink() || !mdStat.isFile()) {
      throw new GskillsError('GSKILLS_MINE_ADMISSION', 'Expected real depth-1 skill directory at ' + targetDir + '/SKILL.md (no symlinks).', { fix: 'Remove any symlink at ' + targetDir + ' and run gskills mine add --local-only again' });
    }
    writtenDirs[k] = targetDir;
  }

  let openclawIndexRefreshed = null;
  if (localOnly && st?.harnesses?.openclaw && hasLocalGbrain(st)) {
    const ocStateDir = st.harnesses.openclaw.state_dir;
    const syncCfg = readSyncState(paths, env)?.config ?? {};
    const freezeFile = path.join(paths.gskills, 'sync', 'freeze-openclaw-index');
    const indexFrozen = Boolean(noOpenclawIndex)
      || syncCfg.openclaw_index === 'skip'
      || Boolean(syncCfg.freeze_openclaw_index)
      || fs.existsSync(freezeFile);
    if (ocStateDir && openclaw.hasResolver(ocStateDir)) {
      if (indexFrozen) {
        openclawIndexRefreshed = false;
        try { updateSyncState(paths, env, (cur) => { cur.openclaw_index_pending = true; }); } catch {}
      } else {
        const gbrainBin = findGbrain(paths, env);
        if (gbrainBin) {
          const pending = openclaw.refreshIndex(gbrainBin, env, { paths, stateDir: ocStateDir });
          openclawIndexRefreshed = !pending;
          if (pending) {
            try { updateSyncState(paths, env, (cur) => { cur.openclaw_index_pending = true; }); } catch {}
          }
        } else {
          openclawIndexRefreshed = false;
          try { updateSyncState(paths, env, (cur) => { cur.openclaw_index_pending = true; }); } catch {}
        }
      }
    }
  }

  const inHarness = harnessDirs(paths).some((h) => dir.startsWith(h + path.sep));
  const lines = lastLines(
    out,
    name,
    localOnly
      ? 'Added ' + name + ' as a local-only skill at ' + LOCAL(name) + ' (' + out.entry.commit.slice(0, 12) + '; never pushed or synced). ' + dir + ' was copied, not moved.'
      : 'Added ' + name + ' as a skill of your own' + (out.entry.commit ? ', saved as ' + out.entry.commit.slice(0, 12) : ' (same as the newest version in your history)') + '. ' + dir + ' was copied, not moved.',
  );
  if (normalizedDescription) lines.push('Normalized SKILL.md frontmatter (single-line description / composes) in the installed copy.');
  if (openclawIndexRefreshed === true) lines.push('Refreshed OpenClaw skill index (gateway not restarted).');
  else if (openclawIndexRefreshed === false) lines.push('OpenClaw skill index refresh deferred (pending next sync; gateway not restarted).');
  if (promotedId) lines.push(dir + ' was tracked as ' + promotedId + '; it is now promoted to your installed skill ' + name + ', and gskills stopped tracking the harness copy separately.');
  if (inHarness) lines.push('The harness still loads ' + dir + ' too; remove that folder if it lists ' + name + ' twice.');
  return say({
    schema: SCHEMA,
    skill: name,
    from: dir,
    ...(localOnly ? { local_only: true, export: 'local-only', ref: LOCAL(name) } : {}),
    ...(normalizedDescription ? { normalized_description: true } : {}),
    ...(openclawIndexRefreshed !== null ? { openclaw_index_refreshed: openclawIndexRefreshed } : {}),
    ...(promotedId ? { promoted_source: promotedId } : {}),
    commit: out.entry.commit,
    written: Object.keys(out.written),
    written_dirs: writtenDirs,
    missed: out.missed,
  }, lines);
}

const state_ships = (paths, st, name) => Boolean(st.skills?.[name]) || fs.existsSync(path.join(paths.app, 'skills', name));

// Where GBrain sends a skill's text once a harness loads it, read from its
// configuration (decision G): names and descriptions to the skill router,
// bodies to the embedder.
function destinationLines(d, loaded, { standalone = false, configFile = null } = {}) {
  if (!loaded) return standalone ? 'It is not installed, so no harness loads it and the local resolver does not index it.' : 'It is not installed, so no harness loads it and GBrain does not index it.';
  if (!d.router && !d.embedding) {
    if (standalone) return 'It is still loaded in your harness; the local standalone skill router and embedder are off' + (configFile ? ' (' + configFile + ')' : '') + ', so gskills sends no text of it to a router or embedder.';
    return 'GBrain\'s skill router and skill vectors are off, so no text of it leaves this machine through GBrain.';
  }
  const who = standalone ? 'the local standalone resolver' : 'GBrain';
  return 'It is still loaded, and ' + who + ' sends ' + [d.embedding && 'its name, description and body to the embedder for skill vectors (' + d.embedding.model + ')', d.router && 'its name and description to the skill router (' + (d.router.model ?? 'its default model') + ')'].filter(Boolean).join(' and ') + '; keep-local only stops gskills sending it.';
}

function keepLocalCommand(rest, { paths, env, say }) {
  if (rest.length !== 1 || !NAME.test(rest[0])) throw new GskillsError('GSKILLS_USAGE', 'gskills mine keep-local takes the name of one skill.', { fix: 'gskills mine keep-local <skill>' });
  const name = rest[0];
  const st = readJson(paths.state);
  const bin = needGit(env);
  let recs = { skills: {} };
  let existingLocalRef = LOCAL(name);
  try { const g0 = openRepo(paths, env, bin); if (g0) { recs = records(g0); existingLocalRef = localRefOf(g0, name).ref; } } catch {}
  const c0 = candidates(paths, st, recs).find((x) => x.name === name);
  let inv;
  let from;
  if (c0) {
    const r = readCopies(c0, null);
    if (!r.pick) throw new GskillsError('GSKILLS_MINE_COPIES_DIFFER', 'You edited ' + name + ' differently in both copies, so gskills does not know which to keep. Nothing was changed.', { fix: 'gskills mine save ' + name + ' --from claude-code   (or --from codex)' });
    inv = r.invs[r.pick];
    from = c0.copies[r.pick];
  } else {
    const base = path.join(paths.held, name);
    const newest = readDir(base).filter((d) => !d.startsWith('.') && !/-(codex|claude-code)$/.test(d)).sort(byAge).pop();
    if (!newest) throw new GskillsError('GSKILLS_USAGE', 'There is no copy of ' + name + ' to keep: it is neither installed nor held back. Nothing was changed.', { fix: 'gskills mine status' });
    from = path.join(base, newest);
    inv = inventory(from, name);
  }
  if (inv.problems.length) throw new GskillsError('GSKILLS_MINE_ADMISSION', name + ' is not a skill folder gskills keeps: ' + inv.problems.join('; ') + '. Nothing was changed.', { fix: 'Change what it names, then run the same command again' });
  const findings = [...nameFindings(name), ...checkFiles(inv.files)];
  if (!findings.length) throw new GskillsError('GSKILLS_USAGE', name + ' has nothing that looks private, so it is saved the usual way, not kept local. Nothing was changed.', { fix: 'gskills mine save ' + name });
  const out = runChange(paths, env, {
    command: 'keep-local ' + name, name, create: true,
    check: (c) => {
      migrateLocalNamespace(c.g, { followed: name === 'followed' });
      existingLocalRef = localRefOf(c.g, name).ref;
      return { same: keptLocalMatch(c.g, name, c.rec, inv.fingerprint) };
    },
    write: (c) => {
      const prev = localRefOf(c.g, name);
      const before = prev.commit;
      const migrating = prev.commit && prev.ref !== LOCAL(name);
      const tree = mktree(c.g, [['skills', { mode: '040000', type: 'tree', oid: mktree(c.g, [[name, { mode: '040000', type: 'tree', oid: writeTree(c.g, inv.files) }]]) }]]);
      const commit = c.g.must(['commit-tree', tree, ...(before ? ['-p', before] : []), '-F', '-'], { input: 'Keep ' + name + ' local\n' }).trim();
      const moves = migrating ? [[LOCAL(name), commit, null], [prev.ref, ZERO, before]] : [[LOCAL(name), commit, before]];
      writeRecord(c.g, c.at, name, { ...(c.rec ?? { kind: kindOf(st, null, name) }), local: { commit, fingerprint: inv.fingerprint, at: new Date().toISOString() } }, moves);
      return { skill: name, kind: 'local', commit, local_before: before, local_ref: LOCAL(name), ...(migrating ? { legacy_ref: prev.ref } : {}), record_before: c.rec };
    },
  });
  const d = destination(paths, env);
  const loaded = Boolean(c0);
  const actualRef = out.entry ? LOCAL(name) : existingLocalRef;
  const lines = out.entry
    ? ['Kept ' + name + ' in your history on this machine only, at ' + actualRef + ' (' + out.entry.commit.slice(0, 12) + '), with ' + findings.map((f) => where(f)).join(', ') + ' in it. gskills never pushes or proposes it.']
    : [name + ' is already kept local as it is. Nothing was changed.'];
  const standalone = usesLocalResolver(st);
  const configFile = st?.resolver_state_root ? path.join(st.resolver_state_root, 'config.json') : (standalone ? path.join(paths.gskills, 'config.json') : paths.gbrainConfig);
  const gbrain = destinationLines(d, loaded, { standalone, configFile });
  lines.push(gbrain);
  return say({ schema: SCHEMA, skill: name, ref: actualRef, commit: out.entry?.commit ?? null, from, findings, loaded, destination: d, gbrain, unchanged: !out.entry }, lines);
}

// gskills mine forget. What a forget of one skill would remove and what stays,
// read without changing anything and without reading any file's text: the
// versions of the skill in local history (commits on main that no shared or
// pushed ref holds), its base, waiting-update and local-only refs, its held
// copies; and, staying, the copies already pushed, the install's backups and
// the installed copies.
const skillMeta = (d) => { try { return parseFrontmatter(fs.readFileSync(path.join(d, 'SKILL.md'), 'utf8')); } catch { return {}; } };

function listReflog(g, ref) {
  const r = g.git(['log', '-g', '--format=%H %gd', ref]);
  if (r.status !== 0) {
    if (/does not have any commits|unknown revision|ambiguous argument|bad revision/i.test(r.stderr)) return [];
    throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'git could not read the reflog of ' + ref + ': ' + r.stderr.trim().split('\n')[0], { fix: 'Check ' + g.repo });
  }
  return r.stdout.split('\n').filter(Boolean).map((l) => { const [commit, gd] = l.split(' '); return { commit, gd }; });
}

function forgetPlan(paths, env, state, name) {
  const bin = needGit(env);
  const g = openRepo(paths, env, bin);
  const head = g?.rev(BRANCH) ?? null;
  const shared = g ? g.must(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes', 'refs/gskills/shared', 'refs/tags']).split('\n').filter(Boolean).map((l) => { const [ref, commit] = l.split(' '); return { ref, commit }; }) : [];
  const otherBranches = g ? g.must(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']).split('\n').filter(Boolean).map((l) => { const [ref, commit] = l.split(' '); return { ref, commit }; }).filter((r) => r.ref !== BRANCH) : [];
  const stashTip = g?.rev('refs/stash') ?? null;
  const stashLog = stashTip ? listReflog(g, 'refs/stash').map((e) => ({ ref: e.gd, commit: e.commit })) : [];
  const stashes = stashTip ? (stashLog.length ? stashLog : [{ ref: 'refs/stash', commit: stashTip }]) : [];
  const other = [...otherBranches, ...stashes];
  const keep = [...shared, ...other];
  const local = head ? g.must(['rev-list', head, ...(shared.length ? ['--not', ...shared.map((s) => s.commit)] : [])]).split('\n').filter(Boolean) : [];
  const boundary = !head ? null : local.length ? g.rev(local.at(-1) + '^') : head;
  const versions = local.length ? g.must(['log', '--full-history', '--format=%H%x1f%aI%x1f%s%x1e', ...(boundary ? [boundary + '..' + head] : [head]), '--', 'skills/' + name]).split('\x1e').map((l) => l.trim()).filter(Boolean).map((l) => { const [commit, date, subject] = l.split('\x1f'); return { commit, date, subject }; }) : [];
  const refs = g ? [...new Set([BASE(name), PENDING(name), LOCAL(name), ...(name === 'skills' ? [MIGRATING_LOCAL_SKILLS] : []), LEGACY_LOCAL(name)])].map((ref) => ({ ref, commit: g.rev(ref) })).filter((r) => r.commit) : [];
  const localRef = refs.find((r) => r.ref === LOCAL(name) || r.ref === MIGRATING_LOCAL_SKILLS || r.ref === LEGACY_LOCAL(name));
  const localVersions = localRef ? g.must(['rev-list', '--count', localRef.ref]).trim() : '0';
  const excludeForRefs = [...new Set([...(head ? [head] : []), ...shared.map((s) => s.commit)])];
  const refCommits = g && refs.length ? g.must(['rev-list', ...refs.map((r) => r.commit), ...(excludeForRefs.length ? ['--not', ...excludeForRefs] : [])]).split('\n').filter(Boolean) : [];
  const pushed = shared.filter((s) => g.git(['cat-file', '-e', s.commit + ':skills/' + name]).status === 0);
  const otherRefs = other.filter((s) => g.git(['cat-file', '-e', s.commit + ':skills/' + name]).status === 0 || g.must(['rev-list', '-n', '1', s.commit, '--', 'skills/' + name]).trim() !== '' || refCommits.some((c) => g.git(['merge-base', '--is-ancestor', c, s.commit]).status === 0));
  const reflogVersions = [];
  const reflogMixed = [];
  if (g) {
    const mainSet = new Set(local);
    const refCommitSet = new Set(refCommits);
    const liveForName = [...new Set([...(versions.length ? [] : head ? [head] : []), ...(boundary ? [boundary] : []), ...keep.map((s) => s.commit)])];
    const liveForOther = [...new Set([...(head ? [head] : []), ...(boundary ? [boundary] : []), ...keep.map((s) => s.commit)])];
    const notName = liveForName.length ? ['--not', ...liveForName] : [];
    const notOther = liveForOther.length ? ['--not', ...liveForOther] : [];
    const seen = new Map();
    const addedVersions = new Set();
    const addedMixed = new Set();
    for (const ref of ['HEAD', BRANCH, ...otherBranches.map((r) => r.ref)]) {
      for (const e of listReflog(g, ref)) {
        if (!e.commit || mainSet.has(e.commit) || refCommitSet.has(e.commit)) continue;
        let kind = seen.get(e.commit);
        if (kind === undefined) {
          if (g.git(['cat-file', '-e', e.commit + '^{commit}']).status !== 0) kind = 'none';
          else if (!g.must(['rev-list', '-n', '1', '--full-history', e.commit, ...notName, '--', 'skills/' + name]).trim()) kind = 'none';
          else if (g.must(['rev-list', '-n', '1', '--full-history', e.commit, ...notOther, '--', '.', ':!skills/' + name]).trim()) kind = 'mixed';
          else kind = 'pure';
          seen.set(e.commit, kind);
        }
        if (kind === 'pure' && !addedVersions.has(e.commit)) {
          addedVersions.add(e.commit);
          const [commit, date, subject] = g.must(['log', '-1', '--format=%H%x1f%aI%x1f%s', e.commit]).trim().split('\x1f');
          reflogVersions.push({ commit, date, subject });
        } else if (kind === 'mixed' && !addedMixed.has(e.commit)) {
          addedMixed.add(e.commit);
          reflogMixed.push({ ref: e.gd, commit: e.commit, mixed: true });
        }
      }
    }
  }
  const keptMixed = reflogMixed.map((m) => m.commit);
  const prunedReflogVersions = keptMixed.length ? reflogVersions.filter((v) => g.must(['rev-list', '-n', '1', v.commit, '--not', ...keptMixed]).trim() !== '') : reflogVersions;
  const allOtherRefs = [...otherRefs, ...reflogMixed];
  const keptHolders = [...new Set(allOtherRefs.map((r) => r.commit))];
  const notShared = [...new Set([...(boundary ? [boundary] : []), ...shared.map((s) => s.commit)])];
  const reachableFromKept = g && keptHolders.length && (versions.length || refCommits.length)
    ? new Set(g.must(['rev-list', ...keptHolders, ...(notShared.length ? ['--not', ...notShared] : [])]).split('\n').filter(Boolean))
    : new Set();
  const pinnedVersions = [...new Set([...versions.map((v) => v.commit), ...refCommits])].filter((c) => reachableFromKept.has(c));
  const sizeOf = (d) => { let files = 0; let bytes = 0; const walk = (p) => { for (const e of readDir(p)) { const f = path.join(p, e); const s = fs.lstatSync(f); if (s.isDirectory()) walk(f); else { files++; bytes += s.size; } } }; walk(d); return { files, bytes }; };
  const held = readDir(path.join(paths.held, name)).filter((d) => !d.startsWith('.')).sort(byAge).map((d) => ({ path: path.join(paths.held, name, d), ...sizeOf(path.join(paths.held, name, d)), fingerprint: (() => { try { return inventory(path.join(paths.held, name, d), name).fingerprint; } catch { return null; } })() }));
  const backups = [];
  for (const id of readDir(paths.journalDir)) for (const n of readDir(path.join(paths.journalDir, id, 'backup'))) {
    const b = path.join(paths.journalDir, id, 'backup', n);
    for (const rel of [name, path.join('skills', name), path.join('plugins', 'gsk', 'skills', name)]) if (fs.existsSync(path.join(b, rel, 'SKILL.md'))) backups.push(path.join(b, rel));
    if (fs.existsSync(path.join(b, 'SKILL.md')) && skillMeta(b).name === name) backups.push(b);
  }
  for (const d of readDir(path.join(paths.gskills, 'merge-backups'))) if (d.startsWith(name + '-')) backups.push(path.join(paths.gskills, 'merge-backups', d));
  const installed = Object.values(copiesOf(paths, state, name)).filter((d) => fs.existsSync(d));
  const diffs = [path.join(paths.diffs, name + '.patch')].filter((f) => fs.existsSync(f));
  const body = { skill: name, head, boundary, versions: versions.map((v) => v.commit), reflog_versions: prunedReflogVersions.map((v) => v.commit), refs, local_versions: localVersions, held: held.map((h) => [h.path, h.files, h.bytes, h.fingerprint]), diffs, pushed, other_refs: allOtherRefs, pinned_versions: pinnedVersions };
  return { g, schema: SCHEMA, skill: name, repository: paths.mine, digest: sha256(JSON.stringify(body)), head, boundary, keep, other_branches: otherBranches, local, versions, reflog_versions: prunedReflogVersions, refs, ref_commits: refCommits, local_versions: Number(localVersions), pushed, other_refs: allOtherRefs, pinned_versions: pinnedVersions, held, diffs, backups, installed };
}

function forgetPreview(p) {
  const nothing = !p.versions.length && !p.reflog_versions.length && !p.refs.length && !p.held.length && !p.diffs.length;
  return {
    schema: SCHEMA, skill: p.skill, repository: p.repository, digest: p.digest, nothing,
    goes: { versions: p.versions, ...(p.reflog_versions.length ? { reflog_versions: p.reflog_versions } : {}), refs: p.refs.map((r) => ({ ...r, ...(r.ref.startsWith('refs/gskills/local/') || r.ref === MIGRATING_LOCAL_SKILLS ? { versions: p.local_versions } : {}) })), held: p.held.map(({ fingerprint: _f, ...h }) => h), diffs: p.diffs },
    stays: {
      pushed: p.pushed,
      other_refs: p.other_refs,
      ...(p.pinned_versions.length ? { pinned_versions: p.pinned_versions } : {}),
      backups: p.backups,
      installed: p.installed,
      shared_history: p.boundary && p.pushed.length ? 'Every commit up to ' + p.boundary.slice(0, 12) + ' is already pushed and stays as it is; forget never rewrites shared history.' : null,
      other_skills: 'Every other skill keeps every version; commits made after ' + (p.boundary ? p.boundary.slice(0, 12) : 'the first') + ' get new ids.',
    },
    undo: false,
    cannot_undo: 'After the confirm, gskills drops the forgotten versions from local branch reflogs and runs git gc --prune=now, which deletes unreferenced versions for good; neither gskills rollback nor git can bring them back, and a rollback of an earlier install can no longer find the commits it names.' + (p.pinned_versions.length ? ' ' + p.pinned_versions.length + ' version(s) still reachable from the kept local branch, stash, or reset reflog entry above stay in git\'s object store until those refs are dropped.' : ''),
  };
}

function previewLines(v, review) {
  const lines = ['What gskills mine forget ' + v.skill + ' would delete (no file text is shown):'];
  lines.push('  ' + v.goes.versions.length + ' version' + (v.goes.versions.length === 1 ? '' : 's') + ' in local history: ' + (v.goes.versions.map((x) => x.commit.slice(0, 12) + ' ' + x.date.slice(0, 10)).join(', ') || 'none'));
  if (v.goes.reflog_versions?.length) lines.push('  ' + v.goes.reflog_versions.length + ' reflog-only version' + (v.goes.reflog_versions.length === 1 ? '' : 's') + ': ' + v.goes.reflog_versions.map((x) => x.commit.slice(0, 12) + ' ' + x.date.slice(0, 10)).join(', '));
  for (const r of v.goes.refs) lines.push('  ' + r.ref + ' (' + r.commit.slice(0, 12) + (r.versions ? ', ' + r.versions + ' local-only versions' : '') + ')');
  for (const h of v.goes.held) lines.push('  held copy ' + h.path + ' (' + h.files + ' files, ' + h.bytes + ' bytes)');
  for (const d of v.goes.diffs) lines.push('  upgrade difference ' + d);
  lines.push('What stays:');
  for (const s of v.stays.pushed) lines.push('  already pushed, never rewritten: ' + s.ref + ' (' + s.commit.slice(0, 12) + ')');
  for (const s of v.stays.other_refs ?? []) lines.push('  ' + (s.mixed ? 'reflog entry with another skill\'s reset edit, kept: ' : 'local branch or stash, never rewritten: ') + s.ref + ' (' + s.commit.slice(0, 12) + ')');
  if (v.stays.pinned_versions?.length) lines.push('  still reachable in git objects via the kept ref(s) above: ' + v.stays.pinned_versions.map((c) => c.slice(0, 12)).join(', '));
  if (v.stays.shared_history) lines.push('  ' + v.stays.shared_history);
  for (const b of v.stays.backups) lines.push('  backup kept for gskills rollback (delete it yourself if you want it gone): ' + b);
  for (const d of v.stays.installed) lines.push('  the installed copy you load: ' + d + ' (gskills leaves it; it is not saved again until you change it)');
  lines.push('  ' + v.stays.other_skills);
  lines.push('Undo: none. ' + v.cannot_undo);
  if (review) lines.push('Review ' + review.id + ', digest ' + v.digest + '. To cancel, do nothing (the review expires at ' + review.expires_at + ') or run: gskills mine forget --cancel ' + review.id + '. A person confirms in a terminal with: gskills mine forget ' + v.skill + ' --confirm ' + v.digest);
  return lines;
}

const reviewDir = (paths) => path.join(paths.gskills, 'reviews');
function writeReview(paths, skill, digest) {
  fs.mkdirSync(reviewDir(paths), { recursive: true, mode: 0o700 });
  const review = { id: crypto.randomBytes(6).toString('hex'), kind: 'forget', skill, digest, expires_at: new Date(Date.now() + REVIEW_HOURS * 3600_000).toISOString() };
  writeJson(path.join(reviewDir(paths), review.id + '.json'), review, 0o600);
  return review;
}
const liveReview = (paths, skill, digest) => readDir(reviewDir(paths)).filter((f) => /^[0-9a-f]{12}\.json$/.test(f)).map((f) => { try { return readJson(path.join(reviewDir(paths), f)); } catch { return null; } }).find((r) => r?.kind === 'forget' && r.skill === skill && r.digest === digest && Date.parse(r.expires_at) > Date.now());

// Drops reflog entries on the named refs whose commit is in dropCommits, using
// git's own reflog commands so both files and reftable backends work and
// unrelated reset commits, other branches and refs/stash stay intact.
function dropReflogEntries(g, refs, dropCommits, { unbornHead = false, keepTipOf = new Map() } = {}) {
  if (!dropCommits.size) return;
  const pruneRef = (ref, extraSelectors = []) => {
    const keepTip = keepTipOf.get(ref);
    const entries = listReflog(g, ref);
    const selectors = [...entries.filter((e) => dropCommits.has(e.commit) && e.commit !== keepTip).reverse().map((e) => e.gd), ...extraSelectors];
    for (let i = 0; i < selectors.length; i += 200) {
      g.must(['reflog', 'delete', '--rewrite', ...selectors.slice(i, i + 200)]);
    }
  };
  for (const ref of refs) {
    if (ref === 'HEAD' && unbornHead && g.rev(RECORDS)) {
      g.must(['symbolic-ref', '-m', 'gskills', 'HEAD', RECORDS]);
      try {
        // HEAD@{0} is the temporary symbolic-ref to RECORDS, HEAD@{1} is the old_head -> 0000000 deletion entry.
        pruneRef('HEAD', ['HEAD@{1}', 'HEAD@{0}']);
      } finally {
        g.must(['symbolic-ref', 'HEAD', BRANCH]);
      }
      continue;
    }
    pruneRef(ref);
  }
}

// The rewrite, under both locks, once a person typed the skill's name: every
// local-only commit of main again without the skill's changes (it keeps the
// version the newest pushed commit holds, or none), the skill's own refs and
// held copies deleted, and the old objects pruned.
function forgetApply(paths, env, state, name, digest) {
  const unlock = takeLock(paths);
  try {
    const p = forgetPlan(paths, env, state, name);
    if (p.digest !== digest) throw new GskillsError('GSKILLS_MINE_REVIEW_STALE', 'What gskills mine forget ' + name + ' would delete changed after the review, so nothing was deleted.', { fix: 'gskills mine forget ' + name + ' --dry-run   (a new review)' });
    const g = p.g;
    if (g && g.git(['symbolic-ref', '-q', 'HEAD']).stdout.trim() === RECORDS) g.must(['symbolic-ref', 'HEAD', BRANCH]);
    if (g) refuseHead(g, headState(g));
    const work = g ? workingState(g, p.head) : null;
    if (work?.hand.has(name)) throw new GskillsError('GSKILLS_MINE_DIRTY', 'skills/' + name + ' in ' + paths.mine + ' was changed by hand, so nothing was deleted.', { fix: FIX.GSKILLS_MINE_DIRTY(name, paths) });
    const refCommits = p.ref_commits;
    const keptLocal = new Set();
    let parent = p.versions.length ? p.boundary : p.head;
    if (g && p.versions.length) {
      const kept = p.boundary ? treeOf(g, p.boundary, name) : null;
      for (const c of [...p.local].reverse()) {
        const top = lsTree(g, c + '^{tree}');
        const skills = top.has('skills') ? lsTree(g, top.get('skills').oid) : new Map();
        if (kept) skills.set(name, { mode: '040000', type: 'tree', oid: kept }); else skills.delete(name);
        if (skills.size) top.set('skills', { mode: '040000', type: 'tree', oid: mktree(g, skills) }); else top.delete('skills');
        const tree = mktree(g, top);
        if (tree === g.must(['rev-parse', c + '^{tree}']).trim() && g.must(['rev-list', '--parents', '-n', '1', c]).trim().split(' ').slice(1).join(' ') === (parent ?? '')) { keptLocal.add(c); parent = c; continue; }
        if (parent ? tree === g.must(['rev-parse', parent + '^{tree}']).trim() : !top.size) continue;
        const [author, committer] = g.must(['log', '-1', '--format=%aI%x00%cI', c]).trim().split('\0');
        const raw = g.must(['cat-file', 'commit', c]);
        parent = g.must(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-F', '-'], { input: raw.slice(raw.indexOf('\n\n') + 2), extraEnv: { GIT_AUTHOR_DATE: author, GIT_COMMITTER_DATE: committer } }).trim();
      }
    }
    if (g) {
      const at = { head: p.head, recs: records(g), recRef: g.rev(RECORDS), base: work.base };
      const copies = {};
      for (const [k, d] of Object.entries(copiesOf(paths, state, name))) { try { if (fs.existsSync(path.join(d, 'SKILL.md'))) copies[k] = inventory(d, name).fingerprint; } catch {} }
      const rec = at.recs.skills[name];
      const moves = [...(p.head && parent !== p.head ? [[BRANCH, parent ?? ZERO, p.head]] : []), ...p.refs.map((r) => [r.ref, ZERO, r.commit])];
      if (parent && parent !== p.head && work.base !== undefined && !fs.existsSync(pendingFile(g))) fs.writeFileSync(pendingFile(g), (work.base ?? 'empty') + '\n');
      const keepExcluded = rec?.export === 'excluded' ? { export: 'excluded', ...(rec.export_excluded_at ? { export_excluded_at: rec.export_excluded_at } : {}) } : {};
      writeRecord(g, at, name, rec || Object.keys(copies).length ? { kind: kindOf(state, rec, name), forgotten: { at: new Date().toISOString() }, ...keepExcluded, copies } : undefined, moves);
      if (parent && parent !== p.head) syncWorking(g, work, parent, [name]);
      else if (!parent && p.head) { g.git(['read-tree', '--empty']); fs.rmSync(path.join(paths.mine, 'skills'), { recursive: true, force: true }); }
    }
    fs.rmSync(path.join(paths.held, name), { recursive: true, force: true });
    for (const d of p.diffs) fs.rmSync(d, { force: true });
    if (g) {
      try {
        const dropCommits = new Set([...(p.versions.length ? p.local.filter((c) => !keptLocal.has(c)) : []), ...p.reflog_versions.map((v) => v.commit), ...refCommits]);
        const keepTipOf = new Map(p.other_branches.map((r) => [r.ref, r.commit]));
        dropReflogEntries(g, ['HEAD', BRANCH, ...p.other_branches.map((r) => r.ref)], dropCommits, { unbornHead: Boolean(!parent && p.head), keepTipOf });
        g.must(['-c', 'gc.reflogExpire=never', '-c', 'gc.reflogExpireUnreachable=never', 'gc', '--prune=now', '--quiet']);
      } catch (e) {
        throw new GskillsError('GSKILLS_MINE_COMMIT_FAILED', 'gskills mine forget took ' + name + ' out of your history and deleted its refs and held copies, but git could not drop their reflog entries or prune the old versions: ' + String(e.message).split('\n')[0] + '. They stay on disk until git prunes them.', { side: 'partial', recovery: 'The history is already rewritten; only the reflog cleanup and prune are left.', fix: 'git -C ' + shellQuote(paths.mine) + ' -c gc.reflogExpire=never -c gc.reflogExpireUnreachable=never gc --prune=now', cause: e });
      }
    }
    const checkedCommits = [...new Set([...p.versions.map((v) => v.commit), ...p.reflog_versions.map((v) => v.commit), ...refCommits])];
    const left = g ? checkedCommits.filter((c) => g.git(['cat-file', '-e', c + '^{commit}']).status === 0) : [];
    return { plan: p, head: parent ?? null, left };
  } finally { unlock(); }
}

async function forgetCommand(rest, { paths, env, say, json, terminal }) {
  const flags = {};
  const args = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--dry-run') flags.dry = true;
    else if (rest[i] === '--confirm' && rest[i + 1]) flags.confirm = rest[++i];
    else if (rest[i] === '--cancel' && rest[i + 1]) flags.cancel = rest[++i];
    else if (rest[i].startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'gskills mine forget does not take ' + rest[i] + '.', { fix: 'gskills mine forget <skill> --dry-run | <skill> --confirm <digest> | --cancel <review id>' });
    else args.push(rest[i]);
  }
  if (flags.cancel !== undefined) {
    if (args.length || flags.dry || flags.confirm) throw new GskillsError('GSKILLS_USAGE', '--cancel takes only a review id.', { fix: 'gskills mine forget --cancel <review id>' });
    if (!/^[0-9a-f]{12}$/.test(flags.cancel)) throw new GskillsError('GSKILLS_USAGE', flags.cancel + ' is not a review id.', { fix: 'gskills mine forget <skill> --dry-run   (prints one)' });
    const file = path.join(reviewDir(paths), flags.cancel + '.json');
    const had = fs.existsSync(file);
    fs.rmSync(file, { force: true });
    return say({ schema: SCHEMA, review_id: flags.cancel, cancelled: true, existed: had }, ['Cancelled review ' + flags.cancel + (had ? '' : ' (it had already expired or been cancelled)') + '. Nothing was deleted.']);
  }
  if (args.length !== 1 || !NAME.test(args[0]) || (flags.dry && flags.confirm)) throw new GskillsError('GSKILLS_USAGE', 'gskills mine forget takes the name of one skill, and either --dry-run or --confirm <digest>.', { fix: 'gskills mine forget <skill> --dry-run' });
  const name = args[0];
  const st = readJson(paths.state);
  const p = forgetPlan(paths, env, st, name);
  const v = forgetPreview(p);
  if (v.nothing) throw new GskillsError('GSKILLS_USAGE', name + ' has no version in local history, no ref and no held copy to forget' + (p.pushed.length ? '; what is already pushed stays, since forget never rewrites shared history' : p.other_refs.length ? '; what another local branch or stash holds stays, since forget only rewrites main' : '') + '. Nothing was changed.', { fix: 'gskills mine log ' + name });
  const command = 'gskills mine forget ' + name + ' --confirm ' + p.digest;
  if (flags.dry) {
    const review = writeReview(paths, name, p.digest);
    return say({ ...v, review_id: review.id, expires_at: review.expires_at, cancel: ['do nothing: review ' + review.id + ' expires at ' + review.expires_at, 'gskills mine forget --cancel ' + review.id], confirm: command, needs: 'a person, in a terminal' }, previewLines(v, review));
  }
  const agent = detectHarness(env);
  if (!terminal.isTTY || agent) {
    const review = flags.confirm && flags.confirm === p.digest ? liveReview(paths, name, p.digest) ?? writeReview(paths, name, p.digest) : writeReview(paths, name, p.digest);
    if (!json) for (const l of previewLines(v, review)) process.stderr.write(l + '\n');
    throw new GskillsError('GSKILLS_MINE_NEEDS_PERSON', 'gskills mine forget deletes versions of ' + name + ' for good, so a person confirms it in a terminal' + (agent ? ', not an agent in ' + agent.harness : '') + '. Nothing was deleted. It would delete ' + v.goes.versions.length + ' local version(s), ' + v.goes.refs.length + ' ref(s) and ' + v.goes.held.length + ' held copy(ies); review ' + review.id + ' lists them, and cancelling is doing nothing or gskills mine forget --cancel ' + review.id + '.', { fix: command + '   (run by a person in a terminal)', context: { review_id: review.id, digest: p.digest, expires_at: review.expires_at } });
  }
  if (flags.confirm) {
    if (flags.confirm !== p.digest || !liveReview(paths, name, p.digest)) throw new GskillsError('GSKILLS_MINE_REVIEW_STALE', flags.confirm !== p.digest ? 'What gskills mine forget ' + name + ' would delete changed since that review, so nothing was deleted.' : 'That review was cancelled or expired, so nothing was deleted.', { fix: 'gskills mine forget ' + name + ' --dry-run   (a new review)' });
  }
  const lines = ['', '==== PERMANENT DELETE: gskills mine forget ' + name + ' ====', ...previewLines(v, null), 'This cannot be undone.'];
  for (const l of lines) (json ? process.stderr : process.stdout).write(l + '\n');
  const typed = await terminal.ask('Type ' + name + ' to delete these for good, or anything else to cancel: ');
  if ((typed ?? '').trim() !== name) return say({ schema: SCHEMA, skill: name, forgotten: false }, ['Cancelled. Nothing was deleted.']);
  const unlockInstall = takeInstallLock(paths);
  let r;
  try { r = forgetApply(paths, env, st, name, p.digest); } finally { unlockInstall(); }
  for (const f of readDir(reviewDir(paths))) { try { if (readJson(path.join(reviewDir(paths), f)).digest === p.digest) fs.rmSync(path.join(reviewDir(paths), f)); } catch {} }
  return say({ schema: SCHEMA, skill: name, forgotten: true, head: r.head, deleted: v.goes, stays: v.stays, left: r.left }, ['Forgot ' + name + ': deleted ' + (v.goes.versions.length + (v.goes.reflog_versions?.length ?? 0)) + ' local version(s), ' + v.goes.refs.length + ' ref(s) and ' + v.goes.held.length + ' held copy(ies), and pruned the old objects.' + (r.left.length ? ' Still reachable from another ref or reflog: ' + r.left.map((c) => c.slice(0, 12)).join(', ') + '.' : '') + (v.stays.installed.length ? ' The installed copies stay as they are.' : '')]);
}

// Builds the exact file listing and stable digest for gskills mine sync include
// so --confirm verifies nothing changed in the source or target repository binding.
function buildIncludeSnapshot(paths, g, head, rec, privSources) {
  if (rec.untracked) throw new GskillsError('GSKILLS_USAGE', rec.source_id + ' is untracked, so it cannot be included in sync. Nothing was changed.', { fix: 'gskills mine status' });
  const livePath = resolveSourcePath(paths, rec, privSources);
  const binding = readSyncBinding(paths);
  let files = [];
  let tree = null;
  let liveFp = null;
  if (rec.kind === 'tracked') {
    tree = head && trackedTreeOf(g, head, rec.source_id);
    if (!tree) throw new GskillsError('GSKILLS_USAGE', rec.source_id + ' has no saved version in history yet. Nothing was changed.', { fix: 'gskills mine save ' + rec.source_id });
    const savedFiles = readTree(g, tree);
    const savedFindings = [...nameFindings(rec.skill), ...checkFiles(savedFiles)];
    if (savedFindings.length) throw new GskillsError('GSKILLS_MINE_FLAGGED', rec.source_id + ' holds ' + savedFindings.map((f) => where(f)).join(', ') + ', so it cannot be included in sync. Nothing was changed.', { fix: 'Remove what it names from the skill and run gskills mine save ' + rec.source_id });
    const privRec = privSources?.sources?.[rec.source_id];
    if (livePath) {
      const rootDir = path.dirname(path.resolve(livePath));
      const extCheck = inspectExternalRoot(paths, rootDir);
      if (!extCheck.ok) {
        throw new GskillsError('GSKILLS_MINE_ADMISSION', extCheck.reason + ' for ' + rec.source_id + '. Nothing was changed.', { fix: 'gskills mine status' });
      }
      if (privRec?.root_real) {
        const curRootReal = realPathSafe(rootDir);
        if (curRootReal && curRootReal !== privRec.root_real) {
          throw new GskillsError('GSKILLS_MINE_ADMISSION', 'Harness root ' + rootDir + ' no longer resolves to its registered location for ' + rec.source_id + '. Nothing was changed.', { fix: 'gskills mine status' });
        }
      }
    }
    if (livePath && fs.lstatSync(livePath, { throwIfNoEntry: false })?.isDirectory()) {
      const liveInv = inventory(livePath, rec.skill);
      if (liveInv.problems.length) throw new GskillsError('GSKILLS_MINE_ADMISSION', rec.source_id + ' has admission problems (' + liveInv.problems.join('; ') + '), so it cannot be included in sync. Nothing was changed.', { fix: 'gskills mine status' });
      const liveFindings = [...nameFindings(rec.skill), ...checkFiles(liveInv.files)];
      if (liveFindings.length) throw new GskillsError('GSKILLS_MINE_FLAGGED', rec.source_id + ' holds ' + liveFindings.map((f) => where(f)).join(', ') + ' on disk, so it cannot be included in sync. Nothing was changed.', { fix: 'Remove what it names and run gskills mine save ' + rec.source_id });
      liveFp = liveInv.fingerprint;
    }
    files = savedFiles.map((f) => ({ path: rec.skill + '/' + f.path, bytes: f.data.length, sha256: sha256(f.data) }));
  } else if (rec.kind === 'linked') {
    if (!livePath || !fs.existsSync(livePath) || !fs.statSync(livePath).isDirectory()) throw new GskillsError('GSKILLS_USAGE', 'Linked source ' + rec.source_id + ' is missing on disk. Nothing was changed.', { fix: 'gskills mine status' });
    const discovered = discoverLinkedSkills(livePath);
    if (!discovered.length) throw new GskillsError('GSKILLS_USAGE', 'Linked source ' + rec.source_id + ' has no skill folders to include. Nothing was changed.', { fix: 'gskills mine status' });
    const realLive = realPathSafe(livePath) ?? path.resolve(livePath);
    const fps = [];
    for (const s of discovered) {
      const inv = inventory(s.dir, s.name, { ignoreRootGit: s.dir === realLive });
      if (inv.problems.length) throw new GskillsError('GSKILLS_MINE_ADMISSION', 'Linked skill ' + s.name + ' in ' + rec.source_id + ' failed admission (' + inv.problems.join('; ') + '). Nothing was changed.', { fix: 'gskills mine status' });
      const findings = [...nameFindings(s.name), ...checkFiles(inv.files)];
      if (findings.length) throw new GskillsError('GSKILLS_MINE_FLAGGED', 'Linked skill ' + s.name + ' in ' + rec.source_id + ' holds ' + findings.map((f) => where(f)).join(', ') + ', so it cannot be included in sync. Nothing was changed.', { fix: 'Remove what it names before including ' + rec.source_id });
      fps.push(s.name + ':' + inv.fingerprint);
      for (const f of inv.files) files.push({ path: s.name + '/' + f.path, bytes: f.data.length, sha256: sha256(f.data) });
    }
    liveFp = sha256(fps.join('\n'));
  } else {
    throw new GskillsError('GSKILLS_USAGE', 'Unknown source kind for ' + rec.source_id + '.', { fix: 'gskills mine status' });
  }
  const digest = sha256(JSON.stringify({ source_id: rec.source_id, target_repo_id: binding.target_repo_id, tree, live_fingerprint: liveFp, files }));
  return { rec, livePath, binding, files, digest, tree };
}

export function verifyExportConsent(paths, g, head, rec, privSources = null) {
  if (!rec || rec.untracked) return { ok: false, reason: 'untracked' };
  if (rec.export !== 'included') return { ok: false, reason: rec.export ?? 'local-only' };
  const priv = privSources ?? readPrivateSources(paths);
  let binding;
  try { binding = readSyncBinding(paths); } catch { return { ok: false, reason: 'sync-config-unreadable' }; }
  if (!rec.export_repo_id || rec.export_repo_id !== binding.target_repo_id) {
    return { ok: false, reason: 'repo-changed' };
  }
  if (!rec.export_first_sent_at) {
    if (!rec.export_digest) return { ok: false, reason: 'missing-digest' };
    try {
      const snap = buildIncludeSnapshot(paths, g, head, rec, priv);
      if (snap.digest !== rec.export_digest) return { ok: false, reason: 'content-changed' };
      if (rec.kind === 'tracked' && rec.export_tree && snap.tree !== rec.export_tree) {
        return { ok: false, reason: 'tree-changed' };
      }
      return { ok: true, binding, snapshot: snap };
    } catch (e) {
      return { ok: false, reason: e?.code ?? 'snapshot-failed' };
    }
  }
  return { ok: true, binding };
}

function resolveIncludeTarget(paths, recs, privSources, target, state = null) {
  if (SOURCE_ID_RE.test(target)) {
    const sourceId = resolveTrackedAlias(paths, target, recs, privSources);
    const rec = recs.sources?.[sourceId];
    if (!rec) throw new GskillsError('GSKILLS_USAGE', 'No tracked or linked source ' + target + ' is known. Nothing was changed.', { fix: 'gskills mine save   (or gskills mine status)' });
    if (rec.untracked || privSources?.sources?.[sourceId]?.untracked) throw new GskillsError('GSKILLS_USAGE', target + ' is untracked, so it cannot be included in sync. Nothing was changed.', { fix: 'gskills mine status' });
    return rec;
  }
  if (!NAME.test(target)) throw new GskillsError('GSKILLS_USAGE', JSON.stringify(target) + ' is not a source id or skill name.', { fix: 'gskills mine sync include <source-id> --dry-run' });
  const nameOf = (s) => (s.kind === 'linked' ? (privSources.sources?.[s.source_id]?.name ?? s.name) : s.skill);
  const matches = Object.values(recs.sources ?? {}).filter((s) => !s.untracked && nameOf(s) === target);
  const hasInstalled = Boolean(recs.skills?.[target] || state?.skills?.[target] || Object.values(copiesOf(paths, state ?? {}, target)).some((d) => fs.lstatSync(d, { throwIfNoEntry: false })));
  if (matches.length > 1 || (hasInstalled && matches.length > 0)) {
    throw collisionError('sync include', target, [
      ...(hasInstalled ? [{ source_id: 'skills/' + target, kind: 'installed', skill: target, path: path.join(paths.skills, target) }] : []),
      ...matches.map((s) => ({ source_id: s.source_id, kind: s.kind, skill: nameOf(s) ?? s.source_id, harness: s.harness ?? null, path: resolveSourcePath(paths, s, privSources) })),
    ]);
  }
  if (!matches.length) throw new GskillsError('GSKILLS_USAGE', 'No tracked or linked source named ' + target + ' is known. Nothing was changed.', { fix: 'gskills mine save   (or gskills mine status)' });
  return matches[0];
}

function syncIncludeCommand(rest, { paths, env, state, say, terminal }) {
  let dryRun = false;
  let confirmId = null;
  let cancelId = null;
  const args = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--dry-run') dryRun = true;
    else if (rest[i] === '--confirm' && rest[i + 1]) confirmId = rest[++i];
    else if (rest[i] === '--cancel' && rest[i + 1]) cancelId = rest[++i];
    else if (rest[i].startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'gskills mine sync include does not take ' + rest[i] + '.', { fix: 'gskills mine sync include <source-id> --dry-run | --confirm <review-id> | --cancel <review-id>' });
    else args.push(rest[i]);
  }
  if (cancelId !== null) {
    if (dryRun || confirmId !== null || args.length) throw new GskillsError('GSKILLS_USAGE', '--cancel takes only a review id.', { fix: 'gskills mine sync include --cancel <review-id>' });
    if (!INCLUDE_REVIEW_RE.test(cancelId)) throw new GskillsError('GSKILLS_USAGE', cancelId + ' is not a sync include review id.', { fix: 'gskills mine sync include <source-id> --dry-run' });
    const unlockInstall = takeInstallLock(paths);
    try {
      const unlock = takeLock(paths);
      try {
        const existed = deleteIncludeReview(paths, cancelId);
        return say({ schema: SCHEMA, action: 'cancel', review_id: cancelId, cancelled: true, existed }, ['Cancelled sync include review ' + cancelId + (existed ? '' : ' (it had already expired or been cancelled)') + '. Nothing was changed.']);
      } finally { unlock(); }
    } finally { unlockInstall(); }
  }
  if ((dryRun && confirmId !== null) || (!confirmId && args.length !== 1) || (confirmId && args.length > 1)) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine sync include takes a source id with --dry-run, or --confirm <review-id>, or --cancel <review-id>.', { fix: 'gskills mine sync include <source-id> --dry-run' });
  }
  const bin = needGit(env);
  if (confirmId !== null) {
    if (!INCLUDE_REVIEW_RE.test(confirmId)) throw new GskillsError('GSKILLS_USAGE', confirmId + ' is not a sync include review id.', { fix: 'gskills mine sync include <source-id> --dry-run' });
    const agent = detectHarness(env);
    if (!terminal?.isTTY || agent) {
      const rev = readIncludeReview(paths, confirmId);
      const targetArg = args[0] ?? rev?.source_id ?? '<source-id>';
      const confirmCmd = 'gskills mine sync include ' + targetArg + ' --confirm ' + confirmId;
      throw new GskillsError(
        'GSKILLS_MINE_NEEDS_PERSON',
        'gskills mine sync include --confirm opts ' + targetArg + ' into syncing off this machine, so a person confirms it in a terminal' + (agent ? ', not an agent in ' + agent.harness : '') + '. Nothing was changed.',
        {
          fix: confirmCmd + '   (run by a person in a terminal)',
          context: {
            review_id: confirmId,
            ...(rev ? { source_id: rev.source_id, target_repo_id: rev.target_repo_id, digest: rev.digest, expires_at: rev.expires_at } : {}),
            harness: agent?.harness ?? null,
          },
        },
      );
    }
    const unlockInstall = takeInstallLock(paths);
    try {
      const unlock = takeLock(paths);
      try {
        const review = readIncludeReview(paths, confirmId);
        if (!review || review.kind !== 'sync-include' || !(Date.parse(review.expires_at) > Date.now())) {
          throw new GskillsError('GSKILLS_MINE_REVIEW_STALE', 'Review ' + confirmId + ' has expired or was cancelled, so nothing was changed.', { fix: 'gskills mine sync include <source-id> --dry-run   (creates a fresh review)' });
        }
        const g = openRepo(paths, env, bin, { save: true });
        if (!g) throw new GskillsError('GSKILLS_MINE_REVIEW_STALE', 'The local history repository is missing, so review ' + confirmId + ' is stale. Nothing was changed.', { fix: 'gskills mine status' });
        const start = headState(g);
        refuseHead(g, start);
        const recs = records(g);
        const privSources = readPrivateSources(paths);
        if (args.length === 1) {
          const targetRec = resolveIncludeTarget(paths, recs, privSources, args[0], state);
          if (targetRec.source_id !== review.source_id) {
            throw new GskillsError('GSKILLS_MINE_REVIEW_STALE', 'Review ' + confirmId + ' belongs to ' + review.source_id + ', not ' + targetRec.source_id + '. Nothing was changed.', { fix: 'gskills mine sync include ' + targetRec.source_id + ' --dry-run' });
          }
        }
        const rec = recs.sources?.[review.source_id];
        if (!rec || rec.untracked || privSources.sources?.[review.source_id]?.untracked) {
          throw new GskillsError('GSKILLS_MINE_REVIEW_STALE', 'Source ' + review.source_id + ' is no longer active, so nothing was changed.', { fix: 'gskills mine status' });
        }
        const curConsentRev = Number(rec.export_rev) || 0;
        const curConsentExport = rec.export ?? 'local-only';
        const curExcludedAt = rec.export_excluded_at ?? null;
        if (
          (review.consent_rev !== undefined && review.consent_rev !== curConsentRev)
          || (review.consent_export !== undefined && review.consent_export !== curConsentExport)
          || (review.consent_excluded_at !== undefined && review.consent_excluded_at !== curExcludedAt)
        ) {
          throw new GskillsError('GSKILLS_MINE_REVIEW_STALE', 'Sync consent for ' + review.source_id + ' changed since review ' + confirmId + ', so nothing was changed.', { fix: 'gskills mine sync include ' + review.source_id + ' --dry-run' });
        }
        const snap = buildIncludeSnapshot(paths, g, start.commit, rec, privSources);
        if (snap.digest !== review.digest || snap.binding.target_repo_id !== review.target_repo_id) {
          throw new GskillsError('GSKILLS_MINE_REVIEW_STALE', 'What gskills mine sync include ' + review.source_id + ' would opt in changed since review ' + confirmId + ', so nothing was changed.', { fix: 'gskills mine sync include ' + review.source_id + ' --dry-run' });
        }
        const at = { head: start.commit, recs, recRef: g.rev(RECORDS) };
        const { export_excluded_at: _e, ...restRec } = rec;
        const includedAt = new Date().toISOString();
        const nextRec = {
          ...restRec,
          export: 'included',
          export_repo_id: snap.binding.target_repo_id,
          export_included_at: includedAt,
          export_review_id: review.id,
          export_digest: snap.digest,
          ...(snap.tree ? { export_tree: snap.tree } : {}),
          export_rev: curConsentRev + 1,
        };
        writeRecords(g, at, {}, [], { [review.source_id]: nextRec });
        deleteIncludeReview(paths, review.id);
        const label = rec.skill ?? privSources.sources?.[review.source_id]?.name ?? rec.name ?? review.source_id;
        return say(
          { schema: SCHEMA, action: 'confirm', source_id: review.source_id, skill: rec.skill ?? privSources.sources?.[review.source_id]?.name ?? rec.name ?? null, export: 'included', target_repo_id: snap.binding.target_repo_id, target_repo_slug: snap.binding.target_repo_slug, review_id: review.id, files: snap.files.map((f) => f.path), sent: false },
          [
            'Opted ' + label + ' (' + review.source_id + ') into sync for repository id ' + snap.binding.target_repo_id + ' (' + snap.files.length + ' file' + (snap.files.length === 1 ? '' : 's') + ', review ' + review.id + ').',
            'Nothing was sent over the network. To keep this source local-only again: gskills mine sync exclude ' + review.source_id + '.',
          ],
        );
      } finally { unlock(); }
    } finally { unlockInstall(); }
  }
  if (!dryRun) {
    const g = openRepo(paths, env, bin);
    if (!g) throw new GskillsError('GSKILLS_USAGE', 'There is no local skill history yet, so no tracked source can be included. Nothing was changed.', { fix: 'gskills mine save' });
    const head = g.rev(BRANCH);
    const recs = records(g);
    const privSources = readPrivateSources(paths);
    const rec = resolveIncludeTarget(paths, recs, privSources, args[0], state);
    const snap = buildIncludeSnapshot(paths, g, head, rec, privSources);
    const label = rec.skill ?? privSources.sources?.[rec.source_id]?.name ?? rec.name ?? rec.source_id;
    throw new GskillsError('GSKILLS_MINE_WAITING', 'Export for ' + label + ' (' + rec.source_id + ') stays local-only until you inspect the dry-run listing and confirm.', {
      fix: 'gskills mine sync include ' + rec.source_id + ' --dry-run',
      context: {
        source_id: rec.source_id,
        target_repo_id: snap.binding.target_repo_id,
        digest: snap.digest,
        expected: { dry_run_reviewed: true, target_repo_id: snap.binding.target_repo_id },
        actual: { export: rec.export ?? 'local-only', dry_run_reviewed: false },
        next_action: ['gskills', 'mine', 'sync', 'include', rec.source_id, '--dry-run'],
        retry_bound: 0,
      },
    });
  }
  const unlockInstall = takeInstallLock(paths);
  try {
    const unlock = takeLock(paths);
    try {
      const g = openRepo(paths, env, bin);
      if (!g) throw new GskillsError('GSKILLS_USAGE', 'There is no local skill history yet, so no tracked source can be included. Nothing was changed.', { fix: 'gskills mine save' });
      const head = g.rev(BRANCH);
      const recs = records(g);
      const privSources = readPrivateSources(paths);
      const rec = resolveIncludeTarget(paths, recs, privSources, args[0], state);
      const snap = buildIncludeSnapshot(paths, g, head, rec, privSources);
      const review = {
        id: 'inc-' + crypto.randomBytes(6).toString('hex'),
        kind: 'sync-include',
        source_id: rec.source_id,
        source_kind: rec.kind,
        skill: rec.skill ?? privSources.sources?.[rec.source_id]?.name ?? rec.name ?? null,
        harness: rec.harness ?? null,
        target_repo_id: snap.binding.target_repo_id,
        target_repo_slug: snap.binding.target_repo_slug,
        consent_rev: Number(rec.export_rev) || 0,
        consent_export: rec.export ?? 'local-only',
        consent_excluded_at: rec.export_excluded_at ?? null,
        digest: snap.digest,
        files: snap.files,
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + REVIEW_HOURS * 3600_000).toISOString(),
      };
      writeIncludeReview(paths, review);
      const confirmCmd = ['gskills', 'mine', 'sync', 'include', rec.source_id, '--confirm', review.id];
      const cancelCmd = ['gskills', 'mine', 'sync', 'include', '--cancel', review.id];
      const lines = [
        'Dry run: what gskills mine sync include ' + rec.source_id + ' would allow to leave for repository id ' + snap.binding.target_repo_id + (snap.binding.target_repo_slug ? ' (' + snap.binding.target_repo_slug + ')' : '') + ':',
        ...snap.files.map((f) => '  ' + f.path + ' (' + f.bytes + ' bytes, ' + f.sha256.slice(0, 12) + ')'),
        'Review id: ' + review.id + ' (expires ' + review.expires_at + '). Nothing was changed or sent.',
        'Confirm: ' + confirmCmd.join(' ') + '   (run by a person in a terminal)',
        'Cancel:  ' + cancelCmd.join(' ') + '   (or do nothing)',
      ];
      return say(
        {
          schema: SCHEMA,
          action: 'dry-run',
          review_id: review.id,
          source_id: rec.source_id,
          source_kind: rec.kind,
          skill: rec.skill ?? rec.name ?? null,
          harness: rec.harness ?? null,
          target_repo_id: snap.binding.target_repo_id,
          target_repo_slug: snap.binding.target_repo_slug,
          digest: snap.digest,
          files: snap.files,
          expires_at: review.expires_at,
          next_action: confirmCmd,
          cancel: cancelCmd,
          needs: 'a person, in a terminal',
          sent: false,
        },
        lines,
      );
    } finally { unlock(); }
  } finally { unlockInstall(); }
}

function syncExcludeCommand(rest, { paths, env, state, say }) {
  if (rest.length !== 1 || rest[0].startsWith('-')) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine sync exclude takes one source id or skill name.', { fix: 'gskills mine sync exclude <source-id | skill-name>' });
  }
  const target = rest[0];
  const bin = needGit(env);
  const unlockInstall = takeInstallLock(paths);
  try {
    const unlock = takeLock(paths);
    try {
      const g0 = openRepo(paths, env, bin, { save: true });
      const recs0 = g0 ? records(g0) : { schema: SCHEMA, skills: {}, sources: {} };
      const privSources = readPrivateSources(paths);
      let resolved = null;
      if (SOURCE_ID_RE.test(target)) {
        const sourceId = resolveTrackedAlias(paths, target, recs0, privSources);
        const rec = recs0.sources?.[sourceId];
        if (!rec) throw new GskillsError('GSKILLS_USAGE', 'No tracked or linked source ' + target + ' is known. Nothing was changed.', { fix: 'gskills mine status' });
        resolved = { kind: 'source', source_id: sourceId, rec };
      } else if (target.startsWith('skills/') && NAME.test(target.slice(7))) {
        const skillName = target.slice(7);
        const hasInstalled = Boolean(recs0.skills[skillName] || state.skills?.[skillName] || Object.values(copiesOf(paths, state, skillName)).some((d) => fs.lstatSync(d, { throwIfNoEntry: false })));
        if (!hasInstalled) throw new GskillsError('GSKILLS_USAGE', 'No installed skill named ' + skillName + ' was found. Nothing was changed.', { fix: 'gskills mine status' });
        resolved = { kind: 'installed', skill: skillName };
      } else if (NAME.test(target)) {
        const hasInstalled = Boolean(recs0.skills[target] || state.skills?.[target] || Object.values(copiesOf(paths, state, target)).some((d) => fs.lstatSync(d, { throwIfNoEntry: false })));
        const sourceLabel = (s) => (s.kind === 'linked' ? (privSources.sources?.[s.source_id]?.name ?? s.name) : s.skill);
        const activeSources = Object.values(recs0.sources ?? {}).filter((s) => !s.untracked && sourceLabel(s) === target);
        const matches = [
          ...(hasInstalled ? [{ source_id: 'skills/' + target, kind: 'installed', skill: target, path: path.join(paths.skills, target) }] : []),
          ...activeSources.map((s) => ({ source_id: s.source_id, kind: s.kind, skill: sourceLabel(s) ?? s.source_id, harness: s.harness ?? null, path: resolveSourcePath(paths, s, privSources) })),
        ];
        if (matches.length > 1) throw collisionError('sync exclude', target, matches);
        if (matches.length === 0) throw new GskillsError('GSKILLS_USAGE', 'No skill or tracked source named ' + target + ' was found. Nothing was changed.', { fix: 'gskills mine status' });
        if (matches[0].kind === 'installed') resolved = { kind: 'installed', skill: target };
        else resolved = { kind: 'source', source_id: matches[0].source_id, rec: recs0.sources[matches[0].source_id] };
      } else {
        throw new GskillsError('GSKILLS_USAGE', JSON.stringify(target) + ' is not a source id or skill name.', { fix: 'gskills mine sync exclude <source-id | skill-name>' });
      }
      const g = g0 ?? createRepo(paths, env, bin);
      const start = headState(g);
      refuseHead(g, start);
      const recs = records(g);
      const at = { head: start.commit, recs, recRef: g.rev(RECORDS) };
      const nowIso = new Date().toISOString();
      if (resolved.kind === 'source') {
        const cur = recs.sources[resolved.source_id];
        const { export_repo_id: _r, export_included_at: _i, export_review_id: _rv, export_digest: _d, export_tree: _t, ...restRec } = cur;
        writeRecords(g, at, {}, [], { [resolved.source_id]: { ...restRec, export: 'excluded', export_excluded_at: nowIso, export_rev: (Number(cur.export_rev) || 0) + 1 } });
        cancelSourceReviews(paths, resolved.source_id);
        const curName = cur.skill ?? privSources.sources?.[resolved.source_id]?.name ?? cur.name ?? null;
        const label = (curName ?? resolved.source_id) + ' (' + resolved.source_id + ')';
        return say(
          { schema: SCHEMA, action: 'exclude', target, source_id: resolved.source_id, skill: curName, export: 'excluded', recalls_sent: false },
          [
            'Excluded ' + label + ' from sync: future versions of this source stay local-only on this machine.',
            'Any snapshots already sent to a remote repository are not recalled.',
          ],
        );
      }
      const nameHits = nameFindings(resolved.skill);
      if (nameHits.length) {
        throw new GskillsError('GSKILLS_MINE_FLAGGED', resolved.skill + ' was not written to your history records because ' + nameHits.map((f) => where(f)).join(', ') + ' looks private. Nothing was changed.', {
          fix: 'Rename the skill folder so its name does not look private; skills with private-looking names are already held out of history and sync.',
        });
      }
      const existingSkill = recs.skills[resolved.skill];
      const curSkill = existingSkill ?? { kind: kindOf(state, null, resolved.skill), export_only: true };
      writeRecords(g, at, { [resolved.skill]: { ...curSkill, export: 'excluded', export_excluded_at: nowIso } });
      return say(
        { schema: SCHEMA, action: 'exclude', target, skill: resolved.skill, export: 'excluded', recalls_sent: false },
        [
          'Excluded ' + resolved.skill + ' from sync: future versions of this skill stay local-only on this machine.',
          'Any snapshots already sent to a remote repository are not recalled.',
        ],
      );
    } finally { unlock(); }
  } finally { unlockInstall(); }
}

function syncCommand(rest, ctx) {
  const [action, ...subRest] = rest;
  if (action === 'include') return syncIncludeCommand(subRest, ctx);
  if (action === 'exclude') return syncExcludeCommand(subRest, ctx);
  throw new GskillsError('GSKILLS_USAGE', 'gskills mine sync takes include or exclude.', { fix: 'gskills mine sync include <source-id> --dry-run   (or gskills mine sync exclude <source-id | skill-name>)' });
}

function activeMaterializedClaudeCopyPaths(paths, privSources, recs = null) {
  const pluginRoot = path.resolve(pluginSkills(paths));
  const out = new Set();
  for (const [id, p] of Object.entries(privSources?.sources ?? {})) {
    if (p?.kind !== 'linked' || !p.load || p.untracked || recs?.sources?.[id]?.untracked) continue;
    for (const copyPath of Object.keys(p.loaded_copies ?? {})) {
      const resolved = path.resolve(copyPath);
      if (path.dirname(resolved) === pluginRoot) out.add(resolved);
    }
  }
  return out;
}

function untrackCommand(rest, { paths, env, say, alias = 'untrack' }) {
  if (rest.length !== 1 || rest[0].startsWith('-')) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine untrack takes one source id, skill name, or folder path.', { fix: 'gskills mine untrack <source-id | skill-name | folder>' });
  }
  const target = rest[0];
  const bin = fs.existsSync(paths.mine) ? needGit(env) : which('git', env);
  const unlockInstall = takeInstallLock(paths);
  try {
    const unlock = takeLock(paths);
    try {
      const g = bin ? openRepo(paths, env, bin, { save: true }) : null;
      const recs = g ? records(g) : { schema: SCHEMA, skills: {}, sources: {} };
      const privSources = readPrivateSources(paths);
      const registeredIds = [...new Set([...Object.keys(recs.sources ?? {}), ...Object.keys(privSources.sources ?? {})])].sort();
      let sourceId = null;
      let matchedByExplicitId = false;
      let liveEntry = null;
      if (SOURCE_ID_RE.test(target)) {
        const known = resolveTrackedAlias(paths, target, recs, privSources);
        if (recs.sources?.[known] || privSources.sources?.[known]) {
          sourceId = known;
          matchedByExplicitId = true;
        }
      }
      const liveById = new Map();
      const liveByLegacy = new Map();
      if (sourceId === null) {
        const linkedEntries = linkedEntriesOf(paths, recs.sources, privSources);
        for (const e of enumerateHarnessEntries(paths)) {
          const cls = classifyHarnessEntry(e.rootDir, e.name, linkedEntries);
          if (cls.kind !== 'trackable' && cls.kind !== 'unreadable') continue;
          const resolvedId = resolveTrackedSourceId(paths, e.harness, e.dir, privSources, recs, { createSalt: false });
          if (!recs.sources?.[resolvedId.id] && !privSources.sources?.[resolvedId.id]) {
            const entry = {
              source_id: resolvedId.id,
              provisional: resolvedId.provisional,
              kind: 'tracked',
              harness: e.harness,
              skill: e.name,
              path: e.dir,
              rootDir: e.rootDir,
              rootReal: e.rootReal ?? realPathSafe(e.rootDir) ?? path.resolve(e.rootDir),
            };
            liveById.set(resolvedId.id, entry);
            liveByLegacy.set(legacyTrackedSourceId(e.harness, e.dir), entry);
          }
        }
      }
      const allIds = [...new Set([...registeredIds, ...liveById.keys()])].sort();
      const infoOf = (id) => recs.sources?.[id] ?? privSources.sources?.[id] ?? liveById.get(id);
      const pathOf = (id) => {
        const live = liveById.get(id);
        if (live) return live.path;
        return resolveSourcePath(paths, infoOf(id), privSources);
      };
      if (sourceId !== null) {
        // Already resolved from registered sources without enumerating harness roots.
      } else if (SOURCE_ID_RE.test(target)) {
        if (liveById.has(target)) {
          sourceId = target;
          liveEntry = liveById.get(target);
          matchedByExplicitId = true;
        } else if (liveByLegacy.has(target)) {
          sourceId = target;
          liveEntry = liveByLegacy.get(target);
          matchedByExplicitId = true;
        } else {
          throw new GskillsError('GSKILLS_USAGE', 'No tracked or linked source ' + target + ' is known. Nothing was changed.', { fix: 'gskills mine status' });
        }
      } else if (target.includes('/') || target.startsWith('~') || target.startsWith('.')) {
        const want = path.resolve(expandHome(target, paths.home));
        const wantReal = realPathSafe(want);
        const matches = allIds.filter((id) => {
          const p = pathOf(id);
          return p && (path.resolve(p) === want || (wantReal && realPathSafe(p) === wantReal));
        });
        if (matches.length > 1) {
          throw collisionError('untrack', target, matches.map((id) => {
            const rec = infoOf(id);
            return { source_id: id, kind: rec?.kind ?? 'tracked', skill: rec?.skill ?? rec?.name ?? id, harness: rec?.harness ?? null, path: pathOf(id) };
          }));
        }
        if (!matches.length) throw new GskillsError('GSKILLS_USAGE', 'No tracked or linked source matches ' + target + '. Nothing was changed.', { fix: 'gskills mine status' });
        sourceId = matches[0];
      } else if (NAME.test(target)) {
        const active = allIds.filter((id) => {
          const rec = recs.sources?.[id];
          const priv = privSources.sources?.[id];
          if (rec?.untracked || priv?.untracked) return false;
          const info = infoOf(id);
          const kind = info?.kind;
          const label = kind === 'linked' ? (rec?.name ?? priv?.name) : (info?.skill ?? priv?.skill);
          return label === target;
        });
        if (active.length > 1) {
          throw collisionError('untrack', target, active.map((id) => {
            const rec = infoOf(id);
            return { source_id: id, kind: rec?.kind ?? 'tracked', skill: rec?.skill ?? rec?.name ?? id, harness: rec?.harness ?? null, path: pathOf(id) };
          }));
        }
        if (active.length === 1) sourceId = active[0];
        else {
          const already = allIds.filter((id) => {
            const rec = infoOf(id);
            const label = rec?.kind === 'linked' ? rec?.name : rec?.skill;
            return label === target;
          });
          if (already.length === 1) sourceId = already[0];
          else throw new GskillsError('GSKILLS_USAGE', 'No tracked or linked source named ' + target + ' was found. Nothing was changed.', { fix: 'gskills mine status' });
        }
      } else {
        throw new GskillsError('GSKILLS_USAGE', JSON.stringify(target) + ' is not a source id, skill name, or folder path.', { fix: 'gskills mine untrack <source-id | skill-name | folder>' });
      }
      if (!liveEntry) liveEntry = liveById.get(sourceId) ?? null;
      if (liveEntry && liveEntry.provisional && !matchedByExplicitId) {
        sourceId = resolveTrackedSourceId(paths, liveEntry.harness, liveEntry.path, privSources, recs, { createSalt: true }).id;
      } else if (liveEntry) {
        ensureSourceSalt(privSources);
      }
      const rec = recs.sources?.[sourceId];
      const priv = privSources.sources?.[sourceId];
      const kind = rec?.kind ?? priv?.kind ?? liveEntry?.kind ?? 'tracked';
      if (alias === 'unlink' && kind !== 'linked') {
        throw new GskillsError('GSKILLS_USAGE', sourceId + ' is a tracked harness skill, not a linked repository. Nothing was changed.', {
          fix: 'gskills mine untrack ' + sourceId,
        });
      }
      const label = kind === 'linked' ? (rec?.name ?? priv?.name ?? sourceId) : (rec?.skill ?? priv?.skill ?? liveEntry?.skill ?? sourceId);
      const livePath = liveEntry?.path ?? resolveSourcePath(paths, rec ?? priv, privSources);
      const nowIso = new Date().toISOString();
      let start = null;
      if (g && rec) {
        start = headState(g);
        refuseHead(g, start);
      }
      const linksToRemove = [];
      const copiesToRemove = [];
      if (kind === 'linked') {
        const skillsRoot = path.resolve(paths.skills);
        const pluginRoot = path.resolve(pluginSkills(paths));
        const allowedRoots = [skillsRoot, pluginRoot];
        const realLive = livePath ? realPathSafe(livePath) : null;
        const rawLive = livePath ? path.resolve(livePath) : null;
        const prefixes = [...new Set([realLive, rawLive].filter(Boolean))];
        const liveState = readJson(paths.state, {});
        const copyMap = priv?.loaded_copies && typeof priv.loaded_copies === 'object' ? priv.loaded_copies : {};
        const candidatePaths = [...new Set([
          ...(Array.isArray(priv?.loaded_links) ? priv.loaded_links : []),
          ...Object.keys(copyMap),
        ])];
        for (const p of candidatePaths) {
          const resolvedEntry = path.resolve(p);
          const root = allowedRoots.find((r) => path.dirname(resolvedEntry) === r);
          if (!root) continue;
          refuseSymlinkedSkillsPath(paths, root);
          const st = fs.lstatSync(resolvedEntry, { throwIfNoEntry: false });
          if (!st) continue;
          if (st.isSymbolicLink()) {
            const resolved = realPathSafe(resolvedEntry);
            let matches = false;
            if (resolved && realLive) {
              matches = resolved === realLive || resolved.startsWith(realLive + path.sep);
            } else if (prefixes.length) {
              let rawTarget = null;
              try { rawTarget = path.resolve(path.dirname(resolvedEntry), fs.readlinkSync(resolvedEntry)); } catch {}
              if (rawTarget) matches = prefixes.some((base) => rawTarget === base || rawTarget.startsWith(base + path.sep));
            }
            if (matches) linksToRemove.push(resolvedEntry);
          } else if (st.isDirectory() && root === pluginRoot && (Object.hasOwn(copyMap, p) || Object.hasOwn(copyMap, resolvedEntry))) {
            const skillName = path.basename(resolvedEntry);
            const ownedByGskills = state_ships(paths, liveState, skillName) || Object.hasOwn(liveState?.plugin_digests ?? {}, skillName);
            if (!ownedByGskills) copiesToRemove.push(resolvedEntry);
          }
        }
      }
      const removedLinks = [];
      for (const p of linksToRemove) {
        fs.rmSync(p, { force: true });
        removedLinks.push(p);
      }
      const removedCopies = [];
      const backedUpEdits = [];
      const copyMapForBackup = priv?.loaded_copies && typeof priv.loaded_copies === 'object' ? priv.loaded_copies : {};
      for (const p of copiesToRemove) {
        const meta = copyMapForBackup[p] ?? Object.entries(copyMapForBackup).find(([k]) => path.resolve(k) === p)?.[1] ?? null;
        if (meta?.digest) {
          const cur = skillFolderDigest(p);
          if (cur !== null && cur !== meta.digest) {
            const skill = meta.skill ?? path.basename(p);
            const backup = backupEditedMaterializedCopy(paths, skill, p);
            backedUpEdits.push({ source_id: sourceId, skill, path: p, backup });
          }
        }
        fs.rmSync(p, { recursive: true, force: true });
        removedCopies.push(p);
        removedLinks.push(p);
      }
      if (g && rec && start) {
        const at = { head: start.commit, recs, recRef: g.rev(RECORDS) };
        const { export_repo_id: _r, export_included_at: _i, export_review_id: _rv, export_digest: _d, export_tree: _t, ...restRec } = rec;
        writeRecords(g, at, {}, [], { [sourceId]: { ...restRec, export: 'local-only', export_rev: (Number(rec.export_rev) || 0) + 1, ...(kind === 'linked' ? { load: false } : {}), untracked: { at: nowIso } } });
      }
      if (priv) {
        privSources.sources[sourceId] = { ...priv, ...(kind === 'linked' ? { load: false, loaded_skills: [], loaded_links: [], loaded_copies: {} } : {}), untracked: { at: nowIso } };
        writePrivateSources(paths, privSources);
      } else if (liveEntry) {
        privSources.sources[sourceId] = {
          kind: 'tracked',
          harness: liveEntry.harness,
          skill: liveEntry.skill,
          path: liveEntry.path,
          root_real: liveEntry.rootReal,
          untracked: { at: nowIso },
        };
        writePrivateSources(paths, privSources);
      }
      cancelSourceReviews(paths, sourceId);
      const untrackLines = [
        'Stopped tracking ' + label + ' (' + sourceId + ').',
        rec
          ? 'The original folder' + (livePath ? ' (' + livePath + ')' : '') + ' stays untouched, earlier versions stay in your history (gskills mine log ' + sourceId + '), and future session starts will not re-track it.'
          : 'The original folder' + (livePath ? ' (' + livePath + ')' : '') + ' stays untouched, nothing was read into your history, and future session starts will not re-track it.',
      ];
      for (const b of backedUpEdits) {
        untrackLines.push('Backed up local edits to "' + b.skill + '" at ' + b.backup + '.');
      }
      return say(
        { schema: SCHEMA, source_id: sourceId, kind, skill: kind === 'tracked' ? label : null, name: label, path: livePath, untracked: true, folder_kept: true, history_kept: true, removed_links: removedLinks, ...(backedUpEdits.length ? { backed_up_edits: backedUpEdits } : {}) },
        untrackLines,
      );
    } finally { unlock(); }
  } finally { unlockInstall(); }
}

function refuseSymlinkedSkillsPath(paths, dir) {
  const gskillsResolved = path.resolve(paths.gskills);
  const dirResolved = path.resolve(dir);
  const check = [gskillsResolved];
  if (dirResolved !== gskillsResolved && dirResolved.startsWith(gskillsResolved + path.sep)) {
    const parts = path.relative(gskillsResolved, dirResolved).split(path.sep);
    let cur = gskillsResolved;
    for (const part of parts) {
      cur = path.join(cur, part);
      check.push(cur);
    }
  } else {
    check.push(dirResolved);
  }
  for (const p of check) {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      throw new GskillsError('GSKILLS_USAGE', p + ' is a symbolic link, so gskills will not add or remove skill links inside it. Nothing was changed.', {
        fix: 'Replace the symbolic link ' + p + ' with a plain directory, then run the same command again',
      });
    }
  }
}

// The skills of a linked source that --load approved: the names recorded at
// the last --load, or, for a record written before those were kept, the names
// of the links or materialized copies that --load made.
const loadedSkillsOf = (priv) => (
  Array.isArray(priv?.loaded_skills)
    ? priv.loaded_skills
    : [...new Set([
        ...(Array.isArray(priv?.loaded_links) ? priv.loaded_links : []),
        ...Object.keys(priv?.loaded_copies ?? {}),
      ].map((p) => path.basename(p)))]
);

function removeOwnedLinkedPath(p, { allowedRoot, paths, state = null, livePrefixes = [], allowMaterializedDir = false }) {
  const resolved = path.resolve(p);
  if (path.dirname(resolved) !== path.resolve(allowedRoot)) return false;
  refuseSymlinkedSkillsPath(paths, allowedRoot);
  const st = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!st) return false;
  if (st.isSymbolicLink()) {
    const targetReal = realPathSafe(resolved);
    let matches = false;
    if (targetReal && livePrefixes.length) {
      matches = livePrefixes.some((base) => targetReal === base || targetReal.startsWith(base + path.sep));
    } else if (livePrefixes.length) {
      let rawTarget = null;
      try { rawTarget = path.resolve(path.dirname(resolved), fs.readlinkSync(resolved)); } catch {}
      if (rawTarget) matches = livePrefixes.some((base) => rawTarget === base || rawTarget.startsWith(base + path.sep));
    }
    if (!matches) return false;
    fs.rmSync(resolved, { force: true });
    return true;
  }
  if (allowMaterializedDir && st.isDirectory()) {
    const skillName = path.basename(resolved);
    const liveState = state ?? readJson(paths.state, {});
    if (state_ships(paths, liveState, skillName) || Object.hasOwn(liveState?.plugin_digests ?? {}, skillName)) {
      return false;
    }
    fs.rmSync(resolved, { recursive: true, force: true });
    return true;
  }
  return false;
}

function backupEditedMaterializedCopy(paths, skillName, destDir) {
  const safe = String(skillName).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 48) || 'skill';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex');
  const backupDir = path.join(paths.gskills, 'set-aside', 'claude-linked-edits', safe + '-' + stamp);
  fs.mkdirSync(path.dirname(backupDir), { recursive: true, mode: 0o700 });
  fs.cpSync(destDir, backupDir, { recursive: true, verbatimSymlinks: true });
  return backupDir;
}

// Saves any locally edited materialized linked-skill copies under Claude Code's
// plugin skills folder into $GSKILLS_HOME/set-aside/claude-linked-edits/ before
// a full marketplace rebuild wipes the plugin directory.
export function backupEditedLinkedClaudeCopies(paths) {
  const backedUp = [];
  const destRoot = pluginSkills(paths);
  if (!fs.existsSync(destRoot)) return backedUp;
  let privSources;
  try { privSources = readPrivateSources(paths); } catch { return backedUp; }
  const resolvedDestRoot = path.resolve(destRoot);
  for (const [sourceId, priv] of Object.entries(privSources.sources ?? {})) {
    if (priv?.kind !== 'linked' || !priv.load || priv.untracked) continue;
    for (const [copyPath, meta] of Object.entries(priv.loaded_copies ?? {})) {
      if (!meta?.digest) continue;
      const resolvedCopy = path.resolve(copyPath);
      if (path.dirname(resolvedCopy) !== resolvedDestRoot) continue;
      const st = fs.lstatSync(resolvedCopy, { throwIfNoEntry: false });
      if (!st?.isDirectory() || st.isSymbolicLink()) continue;
      const curDigest = skillFolderDigest(resolvedCopy);
      if (curDigest !== null && curDigest !== meta.digest) {
        const skill = meta.skill ?? path.basename(resolvedCopy);
        const backup = backupEditedMaterializedCopy(paths, skill, resolvedCopy);
        backedUp.push({ source_id: sourceId, skill, path: resolvedCopy, backup });
      }
    }
  }
  return backedUp;
}

// Materializes (copies, never symlinks outside the plugin root) Claude Code
// plugin skill folders for active linked --load sources, upgrades any legacy
// symlinks into plain materialized copies, optionally updates changed copies
// and prunes skills removed from linked sources. Recreates only previously
// registered skills and re-checks shipped and tracked-name collisions.
export function syncLinkedClaudeSkills(paths, {
  env = process.env,
  sourceIds = null,
  syncExisting = true,
  pruneRemoved = true,
  strict = false,
  force = false,
} = {}) {
  const empty = { materialized: [], updated: [], removed: [], repaired_symlinks: [], skipped: [], backed_up_edits: [], errors: [], changed: false };
  const destRoot = pluginSkills(paths);
  if (!fs.existsSync(destRoot)) return empty;
  try { refuseSymlinkedSkillsPath(paths, destRoot); } catch (e) { if (strict) throw e; return { ...empty, errors: [{ source_id: null, skill: null, code: e?.code ?? 'GSKILLS_USAGE', message: e?.message ?? String(e) }] }; }
  const pluginRoot = path.dirname(destRoot);
  let privSources;
  try {
    privSources = readPrivateSources(paths);
  } catch (e) {
    if (strict) throw e;
    return { ...empty, errors: [{ source_id: null, skill: null, code: e?.code ?? 'GSKILLS_PLUGIN_INSTALL_FAILED', message: 'Failed to read private/sources.json: ' + (e?.message ?? String(e)) }] };
  }
  const st = readJson(paths.state, {});
  let recs = { schema: SCHEMA, skills: {}, sources: {} };
  const bin = which('git', env);
  if (bin) {
    try {
      const g = openRepo(paths, env, bin);
      if (g) recs = records(g);
    } catch (e) { if (strict) throw e; return { ...empty, errors: [{ source_id: null, skill: null, code: e?.code ?? 'GSKILLS_PLUGIN_INSTALL_FAILED', message: e?.message ?? String(e) }] }; }
  }
  const trackedNames = new Set();
  for (const [id, r] of Object.entries(recs.sources ?? {})) {
    if (r?.kind === 'tracked' && !r.untracked && !privSources.sources?.[id]?.untracked && r.skill) trackedNames.add(r.skill);
  }
  for (const [id, p] of Object.entries(privSources.sources ?? {})) {
    if (p?.kind === 'tracked' && !p.untracked && !recs.sources?.[id]?.untracked && p.skill) trackedNames.add(p.skill);
  }
  let harnessEntries;
  try {
    harnessEntries = enumerateHarnessEntries(paths);
  } catch (e) { if (strict) throw e; return empty; }
  const linkedEntries = linkedEntriesOf(paths, recs.sources, privSources);
  for (const e of harnessEntries) {
    const cls = classifyHarnessEntry(e.rootDir, e.name, linkedEntries);
    if (cls.kind !== 'trackable') continue;
    const id = resolveTrackedSourceId(paths, e.harness, e.dir, privSources, recs, { createSalt: false }).id;
    if (recs.sources?.[id]?.untracked || privSources.sources?.[id]?.untracked) continue;
    trackedNames.add(e.name);
  }

  const filterSet = sourceIds ? new Set(sourceIds) : null;
  const materialized = [];
  const updated = [];
  const removed = [];
  const repairedSymlinks = [];
  const skipped = [];
  const backedUpEdits = [];
  const errors = [];
  let anyDirty = false;
  const resolvedDestRoot = path.resolve(destRoot);
  const resolvedSkillsRoot = path.resolve(paths.skills);

  const activeSources = [];
  for (const [sourceId, priv] of Object.entries(privSources.sources ?? {})) {
    if (filterSet && !filterSet.has(sourceId)) continue;
    if (priv?.kind !== 'linked' || !priv.load || priv.untracked || recs.sources?.[sourceId]?.untracked || !priv.path) continue;
    const registeredSkills = new Set(loadedSkillsOf(priv));
    if (!registeredSkills.size) continue;
    const rawSourcePath = path.resolve(priv.path);
    const realDir = realPathSafe(priv.path);
    const dirExists = Boolean(realDir && fs.statSync(realDir, { throwIfNoEntry: false })?.isDirectory());
    if (!dirExists) {
      skipped.push({ source_id: sourceId, reason: 'source-unavailable', path: priv.path });
      continue;
    }
    const livePrefixes = [...new Set([realDir, rawSourcePath].filter(Boolean))];
    const found = discoverLinkedSkills(realDir);
    activeSources.push({ sourceId, priv, registeredSkills, livePrefixes, found });
  }

  // Preflight all target skills before mutating disk in strict mode (gskills mine refresh)
  // so a symlink escape in a later skill fails atomically with zero partial disk mutations.
  if (strict) {
    for (const { registeredSkills, found } of activeSources) {
      for (const s of found) {
        if (!registeredSkills.has(s.name)) continue;
        if (state_ships(paths, st, s.name) || trackedNames.has(s.name)) continue;
        validateSkillSymlinks(s.dir, [realPathOrResolve(s.dir)], s.name, 'claude-code', { excludeTopEntries: EXCLUDED_MATERIALIZE_TOP_ENTRIES });
      }
    }
  }

  try {
    for (const { sourceId, priv, registeredSkills, livePrefixes, found } of activeSources) {
      const foundByName = new Map(found.map((s) => [s.name, s]));
      const links = new Set(Array.isArray(priv.loaded_links) ? priv.loaded_links : []);
      const copyMap = priv.loaded_copies && typeof priv.loaded_copies === 'object' ? { ...priv.loaded_copies } : {};
      let sourceDirty = false;
      const syncMetaToPriv = () => {
        if (sourceDirty) {
          priv.loaded_links = [...links];
          priv.loaded_copies = copyMap;
        }
      };

      try {
        for (const s of found) {
          if (!registeredSkills.has(s.name)) continue;
          const dest = path.join(destRoot, s.name);
          const resolvedDest = path.resolve(dest);
          if (state_ships(paths, st, s.name) || trackedNames.has(s.name)) {
            const hadCopy = Object.hasOwn(copyMap, dest) || Object.hasOwn(copyMap, resolvedDest);
            const hadLink = links.has(dest) || links.has(resolvedDest);
            if (hadCopy || hadLink) {
              const colMeta = copyMap[dest] ?? copyMap[resolvedDest] ?? null;
              const colLst = fs.lstatSync(resolvedDest, { throwIfNoEntry: false });
              if (hadCopy && colMeta?.digest && colLst?.isDirectory() && !colLst.isSymbolicLink()) {
                const colCur = skillFolderDigest(resolvedDest);
                if (colCur !== null && colCur !== colMeta.digest) {
                  const backup = backupEditedMaterializedCopy(paths, s.name, resolvedDest);
                  backedUpEdits.push({ source_id: sourceId, skill: s.name, path: resolvedDest, backup });
                }
              }
              const didRemove = removeOwnedLinkedPath(resolvedDest, {
                allowedRoot: destRoot,
                paths,
                state: st,
                livePrefixes,
                allowMaterializedDir: hadCopy,
              });
              if (didRemove) removed.push({ source_id: sourceId, skill: s.name, path: resolvedDest });
              delete copyMap[dest];
              delete copyMap[resolvedDest];
              links.delete(dest);
              links.delete(resolvedDest);
              sourceDirty = true;
              anyDirty = true;
            }
            skipped.push({ source_id: sourceId, skill: s.name, reason: 'collision' });
            continue;
          }
          const lst = fs.lstatSync(dest, { throwIfNoEntry: false });
          const ownedCopyMeta = copyMap[dest] ?? copyMap[resolvedDest] ?? null;
          let isOwnedLegacyLink = false;
          if (lst?.isSymbolicLink()) {
            const targetReal = realPathSafe(dest);
            let rawTarget = null;
            try { rawTarget = path.resolve(path.dirname(dest), fs.readlinkSync(dest)); } catch {}
            const target = targetReal ?? rawTarget;
            isOwnedLegacyLink = Boolean(
              links.has(dest) || links.has(resolvedDest) ||
              (target && livePrefixes.some((base) => target === base || target.startsWith(base + path.sep))),
            );
          }
          if (lst && !isOwnedLegacyLink && !ownedCopyMeta) {
            skipped.push({ source_id: sourceId, skill: s.name, reason: 'unowned-existing' });
            continue;
          }
          if (lst && !isOwnedLegacyLink && ownedCopyMeta) {
            if (!syncExisting) continue;
            const destHasSymlinks = findSymlinksInTree(dest).length > 0;
            const currentDigest = skillFolderDigest(dest);
            let sourceDigest = null;
            try {
              validateSkillSymlinks(s.dir, [realPathOrResolve(s.dir)], s.name, 'claude-code', { excludeTopEntries: EXCLUDED_MATERIALIZE_TOP_ENTRIES });
              sourceDigest = skillFolderDigest(s.dir);
            } catch (err) {
              if (strict) throw err;
              errors.push({ source_id: sourceId, skill: s.name, code: err?.code ?? 'GSKILLS_PLUGIN_INSTALL_FAILED', message: err?.message ?? String(err) });
              continue;
            }
            if (!destHasSymlinks && currentDigest !== null && currentDigest === sourceDigest) {
              if (ownedCopyMeta.digest !== currentDigest) {
                copyMap[resolvedDest] = { ...ownedCopyMeta, skill: s.name, digest: currentDigest };
                if (dest !== resolvedDest) delete copyMap[dest];
                sourceDirty = true;
                anyDirty = true;
              }
              continue;
            }
            const hasLocalEdit = Boolean(ownedCopyMeta.digest && currentDigest !== null && currentDigest !== ownedCopyMeta.digest && currentDigest !== sourceDigest);
            if (hasLocalEdit && !force && !destHasSymlinks) {
              skipped.push({ source_id: sourceId, skill: s.name, path: resolvedDest, source_dir: s.dir, reason: 'local-edit' });
              continue;
            }
            if (hasLocalEdit) {
              const backup = backupEditedMaterializedCopy(paths, s.name, resolvedDest);
              backedUpEdits.push({ source_id: sourceId, skill: s.name, path: resolvedDest, backup });
            }
          }

          let mat;
          try {
            mat = materializeSkillDir(s.dir, dest, {
              allowedRoots: [realPathOrResolve(s.dir)],
              skillName: s.name,
              harness: 'claude-code',
              pluginRoot,
            });
          } catch (err) {
            if (strict) throw err;
            errors.push({ source_id: sourceId, skill: s.name, code: err?.code ?? 'GSKILLS_PLUGIN_INSTALL_FAILED', message: err?.message ?? String(err) });
            continue;
          }
          const realSkillDir = realPathSafe(s.dir) ?? path.resolve(s.dir);
          copyMap[resolvedDest] = { skill: s.name, source_dir: realSkillDir, digest: mat.digest };
          if (dest !== resolvedDest) delete copyMap[dest];
          links.add(resolvedDest);
          const entry = { source_id: sourceId, skill: s.name, path: resolvedDest };
          materialized.push(entry);
          if (isOwnedLegacyLink) repairedSymlinks.push(entry);
          else if (ownedCopyMeta) updated.push(entry);
          sourceDirty = true;
          anyDirty = true;
        }

        if (pruneRemoved) {
          const removedSkillNames = new Set();
          for (const [copyPath, meta] of Object.entries({ ...copyMap })) {
            const skillName = meta?.skill ?? path.basename(copyPath);
            if (foundByName.has(skillName) && registeredSkills.has(skillName)) continue;
            const resolvedCopy = path.resolve(copyPath);
            if (path.dirname(resolvedCopy) === resolvedDestRoot) {
              const pruneLst = fs.lstatSync(resolvedCopy, { throwIfNoEntry: false });
              if (meta?.digest && pruneLst?.isDirectory() && !pruneLst.isSymbolicLink()) {
                const pruneCur = skillFolderDigest(resolvedCopy);
                if (pruneCur !== null && pruneCur !== meta.digest) {
                  const backup = backupEditedMaterializedCopy(paths, skillName, resolvedCopy);
                  backedUpEdits.push({ source_id: sourceId, skill: skillName, path: resolvedCopy, backup });
                }
              }
              const didRemove = removeOwnedLinkedPath(resolvedCopy, { allowedRoot: destRoot, paths, state: st, livePrefixes, allowMaterializedDir: true });
              if (didRemove) removed.push({ source_id: sourceId, skill: skillName, path: resolvedCopy });
            }
            delete copyMap[copyPath];
            links.delete(copyPath);
            links.delete(resolvedCopy);
            removedSkillNames.add(skillName);
            sourceDirty = true;
            anyDirty = true;
          }
          for (const linkPath of [...links]) {
            const resolvedLink = path.resolve(linkPath);
            const skillName = path.basename(resolvedLink);
            if (foundByName.has(skillName) && registeredSkills.has(skillName)) continue;
            const dir = path.dirname(resolvedLink);
            if (dir === resolvedSkillsRoot || dir === resolvedDestRoot) {
              const didRemove = removeOwnedLinkedPath(resolvedLink, {
                allowedRoot: dir,
                paths,
                state: st,
                livePrefixes,
                allowMaterializedDir: false,
              });
              if (didRemove) removed.push({ source_id: sourceId, skill: skillName, path: resolvedLink });
              if (didRemove || !fs.lstatSync(resolvedLink, { throwIfNoEntry: false })) {
                links.delete(linkPath);
                removedSkillNames.add(skillName);
                sourceDirty = true;
                anyDirty = true;
              }
            }
          }
          if (removedSkillNames.size) {
            if (Array.isArray(priv.loaded_skills)) {
              priv.loaded_skills = priv.loaded_skills.filter((n) => !removedSkillNames.has(n));
            }
            if (Array.isArray(priv.skills)) {
              priv.skills = found.map((s) => s.name);
            }
          }
        }
      } finally {
        syncMetaToPriv();
      }
    }
  } finally {
    if (anyDirty) {
      try {
        writePrivateSources(paths, privSources);
      } catch (err) {
        if (strict) throw err;
        errors.push({ source_id: null, skill: null, code: err?.code ?? 'GSKILLS_PLUGIN_INSTALL_FAILED', message: 'Failed to persist private/sources.json: ' + (err?.message ?? String(err)) });
      }
    }
  }
  return {
    materialized,
    updated,
    removed,
    repaired_symlinks: repairedSymlinks,
    skipped,
    backed_up_edits: backedUpEdits,
    errors,
    changed: materialized.length > 0 || updated.length > 0 || removed.length > 0 || repairedSymlinks.length > 0,
  };
}

// Re-materializes Claude Code plugin skill folders for active linked --load sources
// after an install or set change rebuilds the marketplace plugin tree. Recreates
// only previously registered skills and re-checks shipped and tracked-name
// collisions so newly added or colliding skills are never silently activated.
export function rehydrateLinkedClaudeLinks(paths, opts = {}) {
  return syncLinkedClaudeSkills(paths, { syncExisting: true, pruneRemoved: true, strict: false, ...opts }).materialized;
}

function refreshCommand(rest, { paths, env, state, say }) {
  const force = rest.includes('--force');
  const positional = rest.filter((a) => a !== '--force');
  if (positional.some((a) => a.startsWith('-')) || positional.length > 1) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine refresh takes optional --force and an optional linked source id or folder path.', { fix: 'gskills mine refresh [--force] [<source-id | folder>]' });
  }
  const target = positional[0] ?? null;
  const unlockInstall = takeInstallLock(paths);
  try {
    const unlock = takeLock(paths);
    try {
      const privSources = readPrivateSources(paths);
      let sourceIds = null;
      if (target) {
        if (SOURCE_ID_RE.test(target)) {
          const p = privSources.sources?.[target];
          if (!p || p.kind !== 'linked' || p.untracked) {
            throw new GskillsError('GSKILLS_USAGE', 'No active linked source ' + target + ' was found. Nothing was changed.', { fix: 'gskills mine link' });
          }
          sourceIds = [target];
        } else {
          const resolvedDir = realPathSafe(expandHome(target, paths.home)) ?? path.resolve(expandHome(target, paths.home));
          const match = Object.entries(privSources.sources ?? {}).find(([, p]) => {
            if (p?.kind !== 'linked' || p.untracked || !p.path) return false;
            return (realPathSafe(p.path) ?? path.resolve(p.path)) === resolvedDir;
          });
          if (!match) {
            throw new GskillsError('GSKILLS_USAGE', 'No active linked source matches ' + target + '. Nothing was changed.', { fix: 'gskills mine link' });
          }
          sourceIds = [match[0]];
        }
      }
      if (!state?.harnesses?.['claude-code'] || state.harnesses['claude-code'].resolver_only || !fs.existsSync(pluginSkills(paths))) {
        return say(
          { schema: SCHEMA, refreshed: [], updated: [], removed: [], repaired_symlinks: [], skipped: [], backed_up_edits: [] },
          ['No active Claude Code plugin directory to refresh.'],
        );
      }
      const res = syncLinkedClaudeSkills(paths, { env, sourceIds, syncExisting: true, pruneRemoved: true, strict: true, force });
      const lines = [];
      if (res.repaired_symlinks.length) {
        lines.push('Replaced ' + res.repaired_symlinks.length + ' legacy symlink' + (res.repaired_symlinks.length === 1 ? '' : 's') + ' with ' + (res.repaired_symlinks.length === 1 ? 'a materialized copy' : 'materialized copies') + ' in Claude Code: ' + res.repaired_symlinks.map((x) => x.skill).join(', ') + '.');
      }
      const freshMaterialized = res.materialized.filter((x) => !res.repaired_symlinks.some((r) => r.path === x.path));
      if (freshMaterialized.length) {
        lines.push('Materialized ' + freshMaterialized.length + ' linked skill' + (freshMaterialized.length === 1 ? '' : 's') + ' into Claude Code: ' + freshMaterialized.map((x) => x.skill).join(', ') + '.');
      }
      if (res.removed.length) {
        lines.push('Cleaned up ' + res.removed.length + ' removed linked skill' + (res.removed.length === 1 ? '' : 's') + ': ' + [...new Set(res.removed.map((x) => x.skill))].join(', ') + '.');
      }
      for (const b of res.backed_up_edits ?? []) {
        lines.push('Backed up local edits to "' + b.skill + '" at ' + b.backup + '.');
      }
      const localEdits = res.skipped.filter((x) => x.reason === 'local-edit');
      for (const e of localEdits) {
        lines.push('Kept locally edited Claude Code copy of "' + e.skill + '" at ' + e.path + '. Copy your edits to ' + e.source_dir + ' or run "gskills mine refresh --force" to overwrite (a backup is saved to ' + path.join(paths.gskills, 'set-aside', 'claude-linked-edits') + ').');
      }
      const unavailable = res.skipped.filter((x) => x.reason === 'source-unavailable');
      if (unavailable.length) {
        lines.push('Skipped ' + unavailable.length + ' unavailable linked source' + (unavailable.length === 1 ? '' : 's') + ' (kept existing copies and registrations): ' + unavailable.map((x) => x.source_id + (x.path ? ' (' + x.path + ')' : '')).join(', ') + '.');
      }
      if (!lines.length) lines.push('All materialized linked skills in Claude Code are up to date.');
      return say({
        schema: SCHEMA,
        refreshed: res.materialized,
        updated: res.updated,
        removed: res.removed,
        repaired_symlinks: res.repaired_symlinks,
        skipped: res.skipped,
        backed_up_edits: res.backed_up_edits ?? [],
      }, lines);
    } finally { unlock(); }
  } finally { unlockInstall(); }
}

function linkCommand(rest, { paths, env, state, say }) {
  const load = rest.includes('--load');
  const args = rest.filter((a) => a !== '--load');
  if (args.some((a) => a.startsWith('-')) || args.length > 1 || (load && args.length !== 1)) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine link takes a folder path and optional --load (or no arguments to list linked sources).', { fix: 'gskills mine link <folder> [--load]' });
  }
  if (args.length === 0) {
    const linked = status(paths, env, state).tracked_sources.filter((s) => s.kind === 'linked' && s.state !== 'untracked');
    return say(
      { schema: SCHEMA, linked_sources: linked },
      linked.length
        ? linked.map((s) => s.source_id + ': ' + (s.path ?? s.name) + ' (' + (s.load ? 'loaded' : 'read-only') + ', ' + s.export + '; skills: ' + (s.skills.join(', ') || 'none') + ')')
        : ['No linked skill folders. Add one with: gskills mine link <folder> [--load]'],
    );
  }
  const dir = path.resolve(expandHome(args[0], paths.home));
  const stDir = fs.statSync(dir, { throwIfNoEntry: false });
  if (!stDir?.isDirectory()) throw new GskillsError('GSKILLS_USAGE', dir + ' is not a folder. Nothing was linked.', { fix: 'gskills mine link <folder> [--load]' });
  const realDir = realPathSafe(dir) ?? path.resolve(dir);
  const gskillsReal = realPathSafe(paths.gskills) ?? path.resolve(paths.gskills);
  if (realDir === gskillsReal || realDir.startsWith(gskillsReal + path.sep)) {
    throw new GskillsError('GSKILLS_USAGE', dir + ' is inside gskills\' own folder (' + paths.gskills + ') and cannot be linked. Nothing was linked.', { fix: 'gskills mine link <your-skills-folder> [--load]' });
  }
  const found = discoverLinkedSkills(realDir);
  if (!found.length) throw new GskillsError('GSKILLS_USAGE', 'No skill folders with SKILL.md were found in ' + dir + '. Nothing was linked.', { fix: 'Pass a folder holding SKILL.md or <skill>/SKILL.md (or skills/<skill>/SKILL.md)' });
  const isGitRepo = Boolean(fs.lstatSync(path.join(realDir, '.git'), { throwIfNoEntry: false }));
  const bin = needGit(env);
  const unlockInstall = takeInstallLock(paths);
  try {
    const unlock = takeLock(paths);
    try {
      const g = openRepo(paths, env, bin, { save: true }) ?? createRepo(paths, env, bin);
      const start = headState(g);
      refuseHead(g, start);
      const recs = records(g);
      const privSources = readPrivateSources(paths);
      const sourceId = resolveLinkedSourceId(realDir, privSources, recs, { createSalt: true }).id;
      const existing = recs.sources?.[sourceId];
      const existingPriv = privSources.sources?.[sourceId];
      const ownedLinks = new Set(Array.isArray(existingPriv?.loaded_links) ? existingPriv.loaded_links : []);
      const ownedCopies = existingPriv?.loaded_copies && typeof existingPriv.loaded_copies === 'object' ? { ...existingPriv.loaded_copies } : {};
      const claudeSkillsRoot = state.harnesses?.['claude-code'] && !state.harnesses['claude-code'].resolver_only && fs.existsSync(pluginSkills(paths)) ? pluginSkills(paths) : null;
      const resolvedClaudeRoot = claudeSkillsRoot ? path.resolve(claudeSkillsRoot) : null;

      if (load) {
        refuseSymlinkedSkillsPath(paths, paths.skills);
        if (claudeSkillsRoot) refuseSymlinkedSkillsPath(paths, claudeSkillsRoot);
        for (const s of found) {
          if (state_ships(paths, state, s.name)) {
            throw new GskillsError('GSKILLS_MINE_ADMISSION', 'Cannot load ' + s.name + ' from ' + dir + ': gskills already ships a skill named ' + s.name + '. Nothing was linked.', { fix: 'Link without --load: gskills mine link ' + shellQuote(args[0]) });
          }
          const realSkillDir = realPathSafe(s.dir) ?? path.resolve(s.dir);
          for (const [, copyDir] of Object.entries(copiesOf(paths, state, s.name))) {
            const resolvedCopyDir = path.resolve(copyDir);
            const lst = fs.lstatSync(copyDir, { throwIfNoEntry: false });
            if (!lst) continue;
            if (resolvedClaudeRoot && path.dirname(resolvedCopyDir) === resolvedClaudeRoot && lst.isDirectory() && !lst.isSymbolicLink()) {
              if (Object.hasOwn(ownedCopies, copyDir) || Object.hasOwn(ownedCopies, resolvedCopyDir)) continue;
            }
            const resolvedCopy = lst.isSymbolicLink() ? realPathSafe(copyDir) : null;
            if (resolvedCopy && (resolvedCopy === realSkillDir || (ownedLinks.has(copyDir) && resolvedCopy.startsWith(realDir + path.sep)))) continue;
            let existingId = 'skills/' + s.name;
            let existingKind = 'installed';
            let existingPath = copyDir;
            if (lst.isSymbolicLink() && !resolvedCopy) {
              let rawTarget = null;
              try { rawTarget = path.resolve(path.dirname(copyDir), fs.readlinkSync(copyDir)); } catch {}
              if (rawTarget && ownedLinks.has(copyDir) && (rawTarget === realSkillDir || rawTarget.startsWith(realDir + path.sep))) continue;
              const owner = rawTarget
                ? Object.entries(privSources.sources ?? {}).find(([, p]) => p?.kind === 'linked' && p.path && (rawTarget === path.resolve(p.path) || rawTarget.startsWith(path.resolve(p.path) + path.sep)))
                : null;
              if (owner) {
                existingId = owner[0];
                existingKind = 'linked';
                existingPath = rawTarget + ' (dangling symlink at ' + copyDir + ')';
              } else {
                existingPath = copyDir + ' (dangling symlink)';
              }
            }
            throw collisionError('link', s.name, [
              { source_id: existingId, kind: existingKind, skill: s.name, path: existingPath },
              { source_id: sourceId, kind: 'linked', skill: s.name, path: s.dir },
            ]);
          }
          const collidingTracked = Object.values(recs.sources ?? {}).filter((x) => x.kind === 'tracked' && !x.untracked && x.skill === s.name);
          if (collidingTracked.length) {
            throw collisionError('link', s.name, [
              ...collidingTracked.map((x) => ({ source_id: x.source_id, kind: 'tracked', skill: x.skill, harness: x.harness, path: resolveSourcePath(paths, x, privSources) })),
              { source_id: sourceId, kind: 'linked', skill: s.name, path: s.dir },
            ]);
          }
          // Preflight symlink validation BEFORE mutating any target so an escaping
          // symlink in any skill fails atomically with zero side effects.
          if (claudeSkillsRoot) {
            validateSkillSymlinks(s.dir, [realPathOrResolve(s.dir)], s.name, 'claude-code', { excludeTopEntries: EXCLUDED_MATERIALIZE_TOP_ENTRIES });
          }
        }
      }
      const nowIso = new Date().toISOString();
      const { untracked: _u, name: _oldName, skills: _oldSkills, ...existingClean } = existing ?? {};
      const skillNames = found.map((s) => s.name);
      const skillNameSet = new Set(skillNames);
      const nextRec = {
        ...existingClean,
        source_id: sourceId,
        kind: 'linked',
        load: Boolean(load || existingClean.load),
        is_git_repo: isGitRepo,
        skill_count: skillNames.length,
        export: existingClean.export ?? 'local-only',
        linked_at: existingClean.linked_at ?? nowIso,
      };
      const loadedSkills = load ? skillNames : loadedSkillsOf(existingPriv);
      const loadedLinks = [];
      const materializedCopies = [];
      const backedUpEdits = [];
      const createdPaths = [];
      const replacedEntries = [];
      const parkedBackups = [];
      const claudePluginRoot = claudeSkillsRoot ? path.dirname(claudeSkillsRoot) : null;
      const livePrefixes = [...new Set([realDir, dir].filter(Boolean))];
      const rbTag = process.pid + '-' + crypto.randomBytes(4).toString('hex');

      const parkForRollback = (targetPath, label) => {
        const lst = fs.lstatSync(targetPath, { throwIfNoEntry: false });
        if (!lst) return null;
        if (lst.isSymbolicLink()) {
          let rawTarget = null;
          try { rawTarget = fs.readlinkSync(targetPath); } catch {}
          return { kind: 'symlink', path: targetPath, target: rawTarget };
        }
        const safe = String(label).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 40) || 'skill';
        const backup = path.join(path.dirname(targetPath), '.gskills-rb-' + safe + '-' + rbTag + '-' + parkedBackups.length);
        fs.cpSync(targetPath, backup, { recursive: true, verbatimSymlinks: true });
        parkedBackups.push(backup);
        return { kind: 'dir', path: targetPath, backup };
      };

      try {
        if (load) {
          for (const s of found) {
            const realSkillDir = realPathSafe(s.dir) ?? path.resolve(s.dir);

            // 1. Codex/shared skills folder (~/.gskills/skills/<name>): symlink to source.
            const skillsDest = path.join(paths.skills, s.name);
            fs.mkdirSync(path.dirname(skillsDest), { recursive: true });
            const skillsLst = fs.lstatSync(skillsDest, { throwIfNoEntry: false });
            const resolvedSkillsDest = skillsLst?.isSymbolicLink() ? realPathSafe(skillsDest) : null;
            if (resolvedSkillsDest && resolvedSkillsDest === realSkillDir) {
              loadedLinks.push(skillsDest);
              ownedLinks.add(skillsDest);
            } else {
              let prevLinkTarget = null;
              if (skillsLst?.isSymbolicLink()) {
                let rawLink = null;
                let rawTarget = null;
                try {
                  rawLink = fs.readlinkSync(skillsDest);
                  rawTarget = path.resolve(path.dirname(skillsDest), rawLink);
                } catch {}
                const target = resolvedSkillsDest ?? rawTarget;
                if (ownedLinks.has(skillsDest) && target && (target === realSkillDir || target.startsWith(realDir + path.sep))) {
                  prevLinkTarget = rawLink;
                  fs.rmSync(skillsDest, { force: true });
                }
              }
              fs.symlinkSync(s.dir, skillsDest);
              if (prevLinkTarget !== null) replacedEntries.push({ kind: 'symlink', path: skillsDest, target: prevLinkTarget });
              else createdPaths.push(skillsDest);
              loadedLinks.push(skillsDest);
              ownedLinks.add(skillsDest);
            }

            // 2. Claude Code plugin skills folder: materialize (copy, zero escaping symlinks).
            if (claudeSkillsRoot) {
              const pluginDest = path.resolve(path.join(claudeSkillsRoot, s.name));
              const existingCopyMeta = ownedCopies[pluginDest] ?? ownedCopies[path.join(claudeSkillsRoot, s.name)] ?? null;
              const existingCopyLst = fs.lstatSync(pluginDest, { throwIfNoEntry: false });
              if (existingCopyMeta?.digest && existingCopyLst?.isDirectory() && !existingCopyLst.isSymbolicLink()) {
                const curDigest = skillFolderDigest(pluginDest);
                const srcDigest = skillFolderDigest(s.dir);
                if (curDigest !== null && curDigest !== existingCopyMeta.digest && curDigest !== srcDigest) {
                  const backup = backupEditedMaterializedCopy(paths, s.name, pluginDest);
                  backedUpEdits.push({ source_id: sourceId, skill: s.name, path: pluginDest, backup });
                }
              }
              const prevState = parkForRollback(pluginDest, s.name);
              const mat = materializeSkillDir(s.dir, pluginDest, {
                allowedRoots: [realPathOrResolve(s.dir)],
                skillName: s.name,
                harness: 'claude-code',
                pluginRoot: claudePluginRoot,
              });
              if (prevState) replacedEntries.push(prevState);
              else createdPaths.push(pluginDest);
              ownedCopies[pluginDest] = { skill: s.name, source_dir: realSkillDir, digest: mat.digest };
              ownedLinks.add(pluginDest);
              loadedLinks.push(pluginDest);
              materializedCopies.push(pluginDest);
            }
          }

          // 3. Clean up any previously loaded skills that were removed from this linked repo.
          for (const [copyPath, meta] of Object.entries({ ...ownedCopies })) {
            const skillName = meta?.skill ?? path.basename(copyPath);
            if (skillNameSet.has(skillName)) continue;
            const resolvedCopy = path.resolve(copyPath);
            if (resolvedClaudeRoot && path.dirname(resolvedCopy) === resolvedClaudeRoot) {
              const pruneLst = fs.lstatSync(resolvedCopy, { throwIfNoEntry: false });
              if (meta?.digest && pruneLst?.isDirectory() && !pruneLst.isSymbolicLink()) {
                const curDigest = skillFolderDigest(resolvedCopy);
                if (curDigest !== null && curDigest !== meta.digest) {
                  const backup = backupEditedMaterializedCopy(paths, skillName, resolvedCopy);
                  backedUpEdits.push({ source_id: sourceId, skill: skillName, path: resolvedCopy, backup });
                }
              }
              const prev = parkForRollback(resolvedCopy, skillName);
              if (removeOwnedLinkedPath(resolvedCopy, { allowedRoot: claudeSkillsRoot, paths, livePrefixes, allowMaterializedDir: true }) && prev) {
                replacedEntries.push(prev);
              }
            }
            delete ownedCopies[copyPath];
            ownedLinks.delete(copyPath);
            ownedLinks.delete(resolvedCopy);
          }
          for (const linkPath of [...ownedLinks]) {
            const resolvedLink = path.resolve(linkPath);
            const skillName = path.basename(resolvedLink);
            if (skillNameSet.has(skillName)) continue;
            const parent = path.dirname(resolvedLink);
            if (parent === path.resolve(paths.skills) || (resolvedClaudeRoot && parent === resolvedClaudeRoot)) {
              const prev = parkForRollback(resolvedLink, skillName);
              if (removeOwnedLinkedPath(resolvedLink, { allowedRoot: parent, paths, livePrefixes, allowMaterializedDir: false }) && prev) {
                replacedEntries.push(prev);
              }
              ownedLinks.delete(linkPath);
            }
          }
        }
        const at = { head: start.commit, recs, recRef: g.rev(RECORDS) };
        writeRecords(g, at, {}, [], { [sourceId]: nextRec });
        privSources.sources[sourceId] = {
          kind: 'linked',
          name: path.basename(realDir),
          path: realDir,
          load: nextRec.load,
          skills: skillNames,
          loaded_skills: loadedSkills,
          loaded_links: [...ownedLinks],
          loaded_copies: ownedCopies,
          linked_at: nextRec.linked_at,
        };
        writePrivateSources(paths, privSources);
      } catch (e) {
        for (const p of createdPaths) { try { fs.rmSync(p, { recursive: true, force: true }); } catch {} }
        for (const prev of replacedEntries) {
          try {
            fs.rmSync(prev.path, { recursive: true, force: true });
            if (prev.kind === 'symlink' && prev.target !== null) fs.symlinkSync(prev.target, prev.path);
            else if (prev.kind === 'dir' && fs.existsSync(prev.backup)) fs.renameSync(prev.backup, prev.path);
          } catch {}
        }
        throw e;
      } finally {
        for (const b of parkedBackups) {
          try { fs.rmSync(b, { recursive: true, force: true }); } catch {}
        }
      }
      const lines = [
        'Linked ' + realDir + ' as ' + sourceId + ' (' + found.length + ' skill' + (found.length === 1 ? '' : 's') + ': ' + skillNames.join(', ') + '; export: ' + nextRec.export + ').',
        'Its own ' + (isGitRepo ? 'git history' : 'folder') + ' stays the record; gskills never writes to it. Any symlink from your harness folders into it now maps to ' + sourceId + '.',
      ];
      if (load) lines.push('Loaded ' + found.length + ' linked skill' + (found.length === 1 ? '' : 's') + ' into gskills\' harness copies (--load' + (materializedCopies.length ? '; materialized into Claude Code plugin' : '') + ').');
      else if (nextRec.load) {
        const fresh = skillNames.filter((n) => !loadedSkills.includes(n));
        lines.push('Still loaded from your earlier --load: ' + (loadedSkills.join(', ') || 'none') + '.' + (fresh.length ? ' Not loaded: ' + fresh.join(', ') + ' (pass --load to load ' + (fresh.length === 1 ? 'it' : 'them') + ' too).' : ''));
      } else lines.push('Not loaded by gskills (pass --load if you want gskills to wire these skills into your harnesses).');
      for (const b of backedUpEdits) lines.push('Backed up local edits to "' + b.skill + '" at ' + b.backup + '.');
      return say({ schema: SCHEMA, source_id: sourceId, kind: 'linked', path: realDir, is_git_repo: isGitRepo, load: nextRec.load, skills: skillNames, loaded_skills: loadedSkills, loaded_links: loadedLinks, loaded_copies: materializedCopies, ...(backedUpEdits.length ? { backed_up_edits: backedUpEdits } : {}), export: nextRec.export }, lines);
    } finally { unlock(); }
  } finally { unlockInstall(); }
}

const HOST_HELP = 'Usage: gskills mine host <command> [--json]\n\n' +
  '  gskills mine host on|off     turn OpenClaw host skill capture on or off\n' +
  '  gskills mine host preview    show what a capture would keep, hold back, and leave out (read-only)\n' +
  '  gskills mine host refresh    re-read OpenClaw roots and rebuild host-roots.json\n' +
  '  gskills mine host skip <label | host/<label>/<path> | path>\n' +
  '                               exclude one OpenClaw root or skill from host capture\n' +
  '  gskills mine host unskip <label | host/<label>/<path> | path>\n' +
  '                               resume capturing a skipped OpenClaw root or skill\n' +
  '  gskills mine host roots      show neutral root labels mapped to real paths, kinds, and agents\n' +
  '  gskills mine host recover    inspect any interrupted put-back script and print bounded recovery commands\n' +
  '  gskills mine host schedule [--every <minutes>] [--systemd] [--remove]\n' +
  '                               print a crontab line (or systemd timer) for the gateway user; installs none\n';

const HELP = 'Usage: gskills mine <command> [--json]\n\n' +
  '  gskills mine status          your own, edited, tracked, linked, and OpenClaw host skills\n' +
  '  gskills mine lint [<skill | folder>] [--json]  read-only lint for your own and edited skills\n' +
  '  gskills mine stamp <skill | folder> [options] [--dry-run] [--json]\n' +
  '                               stamp provenance, MECE boundaries, or verified eval metadata into SKILL.md\n' +
  '  gskills mine save [<skill | source-id>...] [--quiet]  save them now, each as a dated version\n' +
  '  gskills mine save <skill> --from claude-code|codex\n' +
  '                               keep one copy of a skill you edited differently in both\n' +
  '  gskills mine log [--source host] [<skill | source-id | host/<label>/<path>>]\n' +
  '                               every saved version, newest first\n' +
  '  gskills mine diff <skill | source-id | host/<label>/<path>> [<version>]\n' +
  '                               what changed since the newest saved version, or between versions\n' +
  '  gskills mine off|on          stop or resume every automatic save (honoured before any scan)\n' +
  '  gskills mine host <cmd>      OpenClaw host capture controls: on, off, preview, refresh,\n' +
  '                               skip, unskip, roots, recover, schedule (gskills mine host help)\n' +
  '  gskills mine autosave on|off  whether gskills saves them on its own, at each\n' +
  '                               session start and before installs, upgrades and set changes\n' +
  '  gskills mine merge           the edited skills with an update from gskills waiting\n' +
  '  gskills mine merge <skill>... | --all [--allow-safety-change] [--safety-audit-model <provider/model>]\n' +
  '                               merge each waiting update after the safety-diff check\n' +
  '  gskills mine merge <skill> --decline   keep your version and skip that update\n' +
  '  gskills mine undo <skill>    put back the version before the newest, as a new version\n' +
  '  gskills mine restore <skill | source-id | host/<label>/<path>> <version> [--write-back]\n' +
  '                               restore an installed skill in place, a tracked harness folder\n' +
  '                               as an archive (--write-back overwrites with a journal backup),\n' +
  '                               or an OpenClaw host skill into ~/.gskills/restored with a\n' +
  '                               checked put-back script and checked undo\n' +
  '  gskills mine drop <skill> [--yes]  go back to gskills\' own copy (restore brings yours back)\n' +
  '  gskills mine add <folder | source-id> [--as <name>]  copy or promote a skill folder in as\n' +
  '                               an installed skill of your own\n' +
  '  gskills mine link [<folder> [--load]]  record a skill repository you keep (read-only;\n' +
  '                               --load wires it into your harnesses, materializing copies for Claude Code;\n' +
  '                               no args lists linked folders)\n' +
  '  gskills mine refresh [--force] [<source-id | folder>]  re-materialize loaded linked skills into Claude Code\n' +
  '                               and clean up removed skills\n' +
  '  gskills mine unlink <source-id | folder>  stop loading and unlink a linked skill repository\n' +
  '                               (removes materialized copies and links; keeps the source folder)\n' +
  '  gskills mine untrack <source-id | skill | folder>  stop tracking a harness or linked folder\n' +
  '                               (keeps the original folder and earlier history)\n' +
  '  gskills mine sync include <source-id> --dry-run | --confirm <review-id> | --cancel <review-id>\n' +
  '                               review and opt a tracked or linked source into future sync\n' +
  '  gskills mine sync exclude <source-id | skill>  keep a source or skill local-only for good\n' +
  '  gskills mine keep-local <skill | host/<label>/<path>>\n' +
  '                               keep a held-back skill in your history on this machine only\n' +
  '  gskills mine unkeep <host/<label>/<path> | skill>\n' +
  '                               stop keeping an OpenClaw host skill local-only (earlier versions stay)\n' +
  '  gskills mine forget <skill> --dry-run | --confirm <digest> | --cancel <review id>\n' +
  '                               delete a skill\'s versions that were never pushed, for good\n' +
  '                               (a person confirms it in a terminal)\n' +
  '  gskills rollback             undoes the last undo, restore, drop, add or keep-local\n' +
  '  gskills mine merge <skill> --apply <folder> [--toward <digest>]\n' +
  '                               use a folder you merged by hand (upstream-skill-sync writes the\n' +
  '                               note naming the copy it merged toward; --toward names it otherwise)\n';

const FIX = {
  GSKILLS_MINE_FLAGGED: (s) => 'Take out what gskills mine status names, then: gskills mine save ' + s,
  GSKILLS_MINE_ADMISSION: (s) => 'Change what gskills mine status names, then: gskills mine save ' + s,
  GSKILLS_MINE_DIRTY: (s, paths) => 'Keep the hand edit with env -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL git -C ' + shellQuote(paths.mine) + ' ' + IDENTITY.join(' ') + ' commit -a, then: gskills mine save ' + s,
  GSKILLS_MINE_COPIES_DIFFER: (s) => 'Keep the copy Claude Code loads with: gskills mine save ' + s + ' --from claude-code   (or the other one with --from codex)',
};

function pendingLine(name, p) {
  if (p.state === 'clean') return 'gskills ' + p.release + ' has an update to it that merges cleanly with your edits, waiting: gskills mine merge ' + name + ' applies it, gskills mine merge ' + name + ' --decline keeps yours.';
  if (p.state === 'safety-blocked') return 'gskills ' + p.release + ' has an update to it, but the safety-diff check blocked it (' + (p.safety_summary ?? 'safety regression detected') + '), so yours stays. gskills mine merge ' + name + ' --decline drops the update, or have a person inspect the diff and run gskills mine merge ' + name + ' --allow-safety-change in a terminal outside an agent harness.';
  if (p.state === 'refused') return 'gskills ' + p.release + ' has an update to it, but the merged skill would not be kept (' + [...(p.problems ?? []), ...(p.findings ?? []).map((f) => where(f))].join('; ') + '), so yours stays. gskills mine merge ' + name + ' --decline drops the update.';
  if (p.state === 'base-unknown') return 'gskills ' + p.release + ' has an update to it, but gskills does not know which of its versions your edit started from, so yours stays (GSKILLS_MINE_BASE_UNKNOWN). upstream-skill-sync looks for that version and applies its merge with gskills mine merge ' + name + ' --apply <folder>; --decline drops the update.';
  return 'gskills ' + p.release + ' changes ' + (p.clashes.length ? p.clashes.join(', ') : 'it') + ' where you did, so yours stays. upstream-skill-sync merges it from the version your edit started from and applies it with gskills mine merge ' + name + ' --apply <folder>; --decline drops the update.';
}

const where = (f) => (f.file === null ? 'a file name' : f.file + ' line ' + f.line) + ' (' + f.kind + ')';
const COPY = { codex: 'the copy Codex loads', 'claude-code': 'the copy Claude Code loads', openclaw: 'the copy OpenClaw loads' };

// One summary line for gskills status.
export function statusLine(m) {
  if (m.error) return 'your skills: unreadable (' + m.error + '); gskills mine status says more';
  if (!m.git) return 'your skills: no history, because git is not installed (install git, then: gskills mine save)';
  if (m.openclaw) {
    const h = m.host;
    const n = (...st) => m.skills.filter((s) => st.includes(s.state)).length;
    const parts = [];
    if (h?.initialized) {
      parts.push(h.captured_count + ' host skill' + (h.captured_count === 1 ? '' : 's') + ' captured across ' + h.roots.length + ' root' + (h.roots.length === 1 ? '' : 's'));
      const heldN = Object.keys(h.held_privacy ?? {}).length;
      if (heldN) parts.push(heldN + ' left out for privacy');
      if (h.keep_local?.length) parts.push(h.keep_local.length + ' kept local');
      if (h.stale) parts.push('roots stale');
      if (h.changing_escalated?.length) parts.push(h.changing_escalated.length + ' kept changing');
    } else if (h?.code === 'GSKILLS_MINE_HOST_ROOTS_UNREADABLE') {
      parts.push('host-roots.json unreadable (run gskills mine host refresh to rebuild)');
    } else if (h?.host_off || h?.env_off) {
      parts.push('OpenClaw host capture off');
    } else {
      parts.push('OpenClaw host capture ready (run gskills mine save)');
    }
    if (m.autosave === 'off') parts.push('automatic saves off (gskills mine off)');
    if (h?.host_off && h?.initialized) parts.push('host capture off (gskills mine host off)');
    if (h?.env_off && h?.initialized) parts.push('GSKILLS_MINE_HOST=off');
    if (h?.launcher?.kind === 'rollback-stub') parts.push('scheduled launcher rolled back');
    if (h?.pending_restores?.length) parts.push(h.pending_restores.length + ' interrupted put-back (gskills mine host recover)');
    if (h?.last_scheduled_success_at) parts.push('last scheduled save ' + h.last_scheduled_success_at.replace('T', ' ').slice(0, 16) + 'Z');
    const waiting = m.skills.filter((s) => s.pending_merge).length;
    if (n('saved')) parts.push(n('saved') + ' installed saved');
    if (waiting) parts.push(waiting + ' installed with an update waiting (gskills mine merge)');
    if (n('unsaved')) parts.push(n('unsaved') + ' installed not saved yet');
    return 'your skills: ' + parts.join(', ') + ' (gskills mine status)';
  }
  const n = (...st) => m.skills.filter((s) => st.includes(s.state)).length;
  const tracked = (m.tracked_sources ?? []).filter((s) => s.kind === 'tracked' && s.state !== 'untracked');
  const linked = (m.tracked_sources ?? []).filter((s) => s.kind === 'linked' && s.state !== 'untracked');
  if (!m.exists && !m.skills.length && !tracked.length && !linked.length) return 'your skills: none yet; gskills keeps a history of a skill once you edit one or add your own';
  const waiting = m.skills.filter((s) => s.pending_merge).length;
  const parts = [
    n('saved') + ' saved',
    tracked.length && tracked.length + ' tracked',
    linked.length && linked.length + ' linked',
    waiting && waiting + ' with an update waiting (gskills mine merge)',
    n('unsaved') && n('unsaved') + ' not saved yet',
    n('flagged') && n('flagged') + ' held back',
    n('local') && n('local') + ' kept local',
    n('refused', 'hand-edited', 'copies-differ') && n('refused', 'hand-edited', 'copies-differ') + ' not saved',
  ].filter(Boolean);
  return 'your skills: ' + parts.join(', ') + (m.exists ? ' in ' + m.repository : '') + (m.autosave === 'off' ? '; autosave off' : '') + ' (gskills mine status)';
}

// gskills mine merge, under the install lock. With no skill it lists the waiting
// updates. Otherwise it saves first, so nothing is merged over an edit that
// isn't in the history, applies (or declines) each update, writes the merged
// version into every installed copy of the skill, and records the new base in
// state.json. A copy that can't be written keeps its record, so the next save
// brings it up to the merged version.
function refuseMergeHostTarget(paths, target) {
  const shown = target.startsWith('host/') ? safeHostKey(target) : safeDetail(target);
  const restoreArg = target.startsWith('host/') ? shellSafeHostKeyArg(target) : safeDetail(target);
  throw new GskillsError('GSKILLS_MINE_OPENCLAW_UNSUPPORTED', 'gskills mine merge applies only to installed gskills skills in ' + paths.skills + ', not OpenClaw host skills (' + shown + '). Host skills are capture-only and never overwritten by merge. Nothing was changed.', {
    fix: 'Run gskills mine merge   (lists waiting updates for installed skills), or gskills mine restore ' + restoreArg + ' <version> for a host skill.',
    context: {
      command: 'mine merge',
      target: shown,
      expected: 'installed gskills skill in ' + paths.skills,
      actual: 'openclaw host skill',
      next_action: ['gskills', 'mine', 'merge'],
      retry_bound: 0,
    },
  });
}

function finishMergeCommand(r, targets, { paths, env, state, say }) {
  const lines = [];
  const st = readJson(paths.state);
  for (const a of r.applied) {
    const missed = {};
    const written = {};
    for (const [k, d] of Object.entries(copiesOf(paths, state, a.skill))) {
      const there = fs.lstatSync(d, { throwIfNoEntry: false });
      if (!there && k !== 'codex') continue;
      let expected;
      try { expected = there ? a.record_before?.copies?.[k] ?? inventory(d, a.skill).fingerprint : undefined; } catch { expected = null; }
      const w = expected === null ? false : refreshCopy(paths.gskills, d, { files: a.files }, expected);
      if (w === true) { written[k] = a.fingerprint; continue; }
      missed[k] = expected || null;
      if (w?.changed) { lines.push('An edit made to ' + d + ' while it merged is kept in ' + hold(paths, a.skill, inventory(w.changed, a.skill), k) + '.'); if (w.changed !== d) fs.rmSync(w.changed, { recursive: true, force: true }); }
    }
    if (Object.keys(written).length) noteCopies(paths, env, a.skill, written);
    if (st.skills?.[a.skill]) st.skills[a.skill] = refreshedRecord(st.skills[a.skill], a.files, { base: a.digest });
    fs.rmSync(path.join(paths.diffs, a.skill + '.patch'), { force: true });
    if (a.safety_audit?.overridden) {
      lines.push('Warning: applied safety-flagged update to ' + a.skill + ' (--allow-safety-change): ' + a.safety_audit.summary + '. Override recorded in opt-memory.jsonl.');
    }
    if (a.opt_memory_warning) lines.push('Warning: could not write opt-memory.jsonl for ' + a.skill + ': ' + a.opt_memory_warning);
    lines.push('Merged gskills ' + a.release + ' into ' + a.skill + (a.commit ? ', saved as ' + a.commit.slice(0, 12) : '') + (Object.keys(missed).length ? '. ' + Object.keys(missed).map((k) => COPY[copyLabel(state, k)]).join(' and ').replace(/^t/, 'T') + ' could not be written; the next save brings it up to date.' : '. Each installed copy now have it; a new session loads it.'));
  }
  if (r.applied.length) writeJson(paths.state, st, 0o600);
  for (const c of r.clashes) lines.push(c.skill + ': ' + (c.code === 'GSKILLS_MINE_BASE_UNKNOWN' ? 'gskills does not know which of its versions your edit started from, so it merged nothing; your version stays.' : 'the update clashes with your edits in ' + c.files.join(', ') + ', so your version stays. upstream-skill-sync merges it by hand and applies it with gskills mine merge ' + c.skill + ' --apply <folder>.'));
  for (const c of r.refused) {
    if (c.code === 'GSKILLS_MINE_SAFETY_BLOCKED' || c.code === 'GSKILLS_MINE_SAFETY_AUDIT_FAILED') {
      lines.push(c.skill + ': blocked by safety-diff check (' + c.summary + '), so your version stays.');
      if (c.opt_memory_warning) lines.push('Warning: could not write opt-memory.jsonl for ' + c.skill + ': ' + c.opt_memory_warning);
    } else {
      lines.push(c.skill + ': the merged skill would not be kept (' + (c.reasons ?? c.findings.map((f) => where(f))).join('; ') + '), so your version stays.');
    }
  }
  if (!targets.length) lines.push('No update from gskills that merges cleanly waits.');
  say({ schema: SCHEMA, applied: r.applied.map(({ files: _f, record_before: _r, ...a }) => a), clashes: r.clashes, refused: r.refused }, lines);
  const left = [...r.clashes, ...r.refused];
  if (!left.length) return 0;
  const firstLeft = left[0];
  if (firstLeft.code === 'GSKILLS_MINE_SAFETY_BLOCKED' || firstLeft.code === 'GSKILLS_MINE_SAFETY_AUDIT_FAILED') {
    const isAuditErr = firstLeft.code === 'GSKILLS_MINE_SAFETY_AUDIT_FAILED';
    const summaries = left.map((c) => c.skill + ': ' + (c.summary ?? c.code)).join('; ');
    throw new GskillsError(
      firstLeft.code,
      (isAuditErr ? 'Safety-diff audit stopped fail-closed for ' : 'Safety-diff check blocked merging ') + left.map((c) => c.skill).join(', ') + ' (' + summaries + ').',
      {
        side: r.applied.length ? 'partial' : 'none',
        fix: isAuditErr
          ? 'Fix the auditor model configuration or credentials and retry, or omit --safety-audit / unset GSKILLS_SAFETY_AUDIT_MODEL to run the offline deterministic check'
          : 'gskills mine merge ' + firstLeft.skill + ' --decline   (keeps yours and drops the update), or have a person inspect the diff and run gskills mine merge ' + firstLeft.skill + ' --allow-safety-change in a terminal outside an agent harness',
        recovery: (r.applied.length ? 'The other safe updates were merged. ' : 'Nothing was changed. ') + 'Your version of ' + left.map((c) => c.skill).join(', ') + ' is unchanged.',
        context: {
          skills: left.map((c) => c.skill),
          mode: firstLeft.mode,
          layer_decided: firstLeft.layer_decided,
          findings: firstLeft.findings?.slice(0, 6).map((f) => ({ rule: f.rule, file: f.file, lines: f.lines })) ?? [],
        },
      },
    );
  }
  throw new GskillsError(firstLeft.code, left.map((c) => c.skill + ' (' + c.code + ')').join(', ') + ' kept your version: no update was merged into ' + (left.length > 1 ? 'them' : 'it') + '.', { side: r.applied.length ? 'partial' : 'none', fix: firstLeft.code === 'GSKILLS_MINE_MERGE_CONFLICT' ? 'Merge it by hand with upstream-skill-sync, then: gskills mine merge ' + firstLeft.skill + ' --apply <folder>   (or --decline to keep yours)' : 'gskills mine merge ' + firstLeft.skill + ' --decline   (keeps yours and drops the update)', recovery: (r.applied.length ? 'The other updates were merged. ' : '') + 'Your version of ' + left.map((c) => c.skill).join(', ') + ' is unchanged.' });
}

function mergeCommand(rest, { paths, env, state: initialState, say, terminal, fetchImpl, sleep, beforeFetch }) {
  const onOpenclaw = Boolean(initialState?.harnesses?.openclaw);
  let all = false;
  let decline = false;
  let folder = null;
  let from = null;
  let towardArg = null;
  let allowSafetyChange = false;
  let safetyAudit = false;
  const safetyAuditModels = [];
  let authorModel = null;
  const names = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--all') all = true;
    else if (rest[i] === '--from' && /^[0-9a-f]{40,64}$/.test(rest[i + 1] ?? '')) from = rest[++i];
    else if (rest[i] === '--toward' && /^[0-9a-f]{64}$/.test(rest[i + 1] ?? '')) towardArg = rest[++i];
    else if (rest[i] === '--decline') decline = true;
    else if (rest[i] === '--allow-safety-change') allowSafetyChange = true;
    else if (rest[i] === '--safety-audit') safetyAudit = true;
    else if (rest[i].startsWith('--safety-audit=')) {
      const v = rest[i].slice('--safety-audit='.length).trim();
      if (!v) throw new GskillsError('GSKILLS_USAGE', '--safety-audit= needs a provider/model value.', { fix: 'gskills mine merge <skill> --safety-audit=anthropic/claude-opus-5-5' });
      safetyAudit = true;
      safetyAuditModels.push(v);
    }
    else if (rest[i] === '--safety-audit-model' && rest[i + 1] && !rest[i + 1].startsWith('-')) {
      safetyAudit = true;
      safetyAuditModels.push(rest[++i]);
    }
    else if (rest[i] === '--author-model' && rest[i + 1] && !rest[i + 1].startsWith('-')) {
      authorModel = rest[++i];
    }
    else if (rest[i] === '--apply' && rest[i + 1] && !rest[i + 1].startsWith('-')) folder = path.resolve(rest[++i]);
    else if (onOpenclaw && rest[i].startsWith('host/')) refuseMergeHostTarget(paths, rest[i]);
    else if (rest[i].startsWith('-') || !NAME.test(rest[i])) throw new GskillsError('GSKILLS_USAGE', 'gskills mine merge does not take ' + rest[i] + '.', { fix: 'gskills mine help' });
    else if (!names.includes(rest[i])) names.push(rest[i]);
  }
  if ((all && (names.length || decline || folder)) || ((decline || folder) && names.length !== 1) || (decline && folder) || ((from || towardArg) && !folder) || (decline && (allowSafetyChange || safetyAudit || safetyAuditModels.length || authorModel))) throw new GskillsError('GSKILLS_USAGE', '--all merges every waiting update, and --decline and --apply each take one skill; --from and --toward go with --apply; safety-audit flags do not go with --decline.', { fix: 'gskills mine merge <skill>... | --all | <skill> --decline | <skill> --apply <folder> [--toward <digest>] [--allow-safety-change] [--safety-audit-model <provider/model>]' });
  if (allowSafetyChange) {
    const agent = detectHarness(env);
    if (!terminal?.isTTY || agent) {
      const targetDesc = all ? '--all' : (names.length ? names.join(' ') : '<skill>');
      throw new GskillsError(
        'GSKILLS_MINE_NEEDS_PERSON',
        'gskills mine merge --allow-safety-change overrides a safety-diff block, so a person confirms it in a terminal' + (agent ? ', not an agent in ' + agent.harness : '') + '. Nothing was changed.',
        {
          fix: 'gskills mine merge ' + targetDesc + ' --allow-safety-change   (run by a person in a terminal outside an agent harness)',
          context: { harness: agent?.harness ?? null, marker: agent?.marker ?? null },
        },
      );
    }
  }
  let safetyCfg;
  try {
    safetyCfg = resolveSafetyAuditConfig(
      {
        safetyAudit,
        safetyAuditModel: safetyAuditModels.length ? safetyAuditModels : null,
        authorModel,
        allowSafetyChange,
      },
      env,
    );
  } catch (e) {
    if (e instanceof GateError) {
      throw new GskillsError('GSKILLS_USAGE', e.message, { fix: 'Pass --safety-audit-model <provider/model> (from a different family than --author-model) or unset GSKILLS_SAFETY_AUDIT_MODEL for offline deterministic mode' });
    }
    throw e;
  }
  if (onOpenclaw) {
    checkHostOwnership(paths);
    refuseHostOverlap(paths, env, null, initialState.harnesses.openclaw);
  }
  const prepareInputs = () => {
    const state = readJson(paths.state);
    if (onOpenclaw && names.length) {
      const bin = which('git', env);
      let g0 = null;
      try { g0 = bin ? openRepo(paths, env, bin) : null; } catch {}
      const recs0 = decline && g0 ? records(g0) : null;
      for (const name of names) {
        const isInstalled = Boolean(state.skills?.[name] && fs.existsSync(path.join(paths.skills, name)));
        if (!isInstalled) {
          if (decline && recs0?.skills?.[name]?.pending && g0?.rev(PENDING(name))) continue;
          const resolved = resolveHostWriteTarget(paths, name, { g: g0, includeLive: true });
          if (resolved.kind !== 'none') {
            const hostTarget = resolved.kind === 'ambiguous' ? resolved.matches[0] : resolved.key;
            refuseMergeHostTarget(paths, hostTarget);
          }
          if (!decline) {
            throw new GskillsError('GSKILLS_USAGE', name + ' is not currently installed in ' + paths.skills + ', so gskills mine merge cannot apply an update to it. Nothing was changed.', {
              fix: 'gskills mine merge   (lists waiting updates for installed skills)',
            });
          }
        }
      }
    }
    const waiting = () => status(paths, env, state, { includeHost: false }).skills.filter((s) => s.pending_merge && (!onOpenclaw || Boolean(state.skills?.[s.name] && fs.existsSync(path.join(paths.skills, s.name)))));
    if (!names.length && !all) {
      const w = waiting();
      return { done: true, code: say({ schema: SCHEMA, waiting: w.map((s) => ({ skill: s.name, ...s.pending_merge })) }, w.length ? w.map((s) => s.name + ': ' + pendingLine(s.name, s.pending_merge)) : ['No update from gskills waits for a skill of yours.']) };
    }
    if (decline) {
      const r = declineMerge(paths, env, names[0]);
      return { done: true, code: say({ schema: SCHEMA, declined: r }, ['Kept your version of ' + r.skill + ' and skipped the update to it in gskills ' + r.release + '. A later release that changes it is merged from the same version your edit started from.']) };
    }
    const first = save(paths, env, state, [], { includeTracked: !state.harnesses?.openclaw });
    const targets = all ? waiting().filter((s) => s.pending_merge.state === 'clean' || s.pending_merge.state === 'safety-blocked').map((s) => s.name) : names;
    const stuck = [...first.held, ...first.refused].filter((s) => !s.tracked && targets.includes(s.skill));
    if (stuck.length) throw new GskillsError(stuck[0].code, stuck.map((s) => s.skill).join(', ') + ' could not be saved first (' + stuck[0].code + '), so no update was merged into ' + (stuck.length > 1 ? 'them' : 'it') + '.', { fix: 'gskills mine status   (says why), then run the same command again', recovery: 'No installed skill was changed.' });
    let resolved = null;
    let toward = towardArg ? { digest: towardArg } : null;
    if (folder) {
      const side = folder.replace(/\/+$/, '') + '.gskills-merge.json';
      const there = fs.lstatSync(side, { throwIfNoEntry: false });
      if (there) {
        let theirs = null;
        try { if (there.isFile()) theirs = JSON.parse(fs.readFileSync(side, 'utf8')).theirs; } catch {}
        if (!/^[0-9a-f]{64}$/.test(theirs ?? '')) throw new GskillsError('GSKILLS_USAGE', side + ' is not a note upstream-skill-sync wrote (a plain file naming the copy it merged toward), so gskills cannot tell which copy the folder was merged toward. Nothing was merged.', { fix: 'Merge again with upstream-skill-sync, or remove ' + side + ' and pass --toward <digest>' });
        toward = { sidecar: theirs };
      }
      const inv = inventory(folder, names[0]);
      if (inv.problems.length) throw new GskillsError('GSKILLS_MINE_ADMISSION', folder + ' is not a skill folder gskills keeps: ' + inv.problems.join('; ') + '. Nothing was changed.', { fix: 'Change what it names, then run the same command again' });
      const marked = inv.files.filter((f) => /\.(new|removed)$/.test(f.path) || (!f.data.includes(0) && /^(<{7}|>{7})( |$)/m.test(f.data.toString('utf8')))).map((f) => f.path);
      if (marked.length) throw new GskillsError('GSKILLS_MINE_MERGE_CONFLICT', folder + ' still has conflict markers or a conflict note (.new, .removed) in ' + marked.join(', ') + '. Nothing was changed.', { fix: 'Decide each marked block and note, then run the same command again' });
      resolved = inv.files;
      if (first.saved.some((s) => s.skill === names[0])) throw new GskillsError('GSKILLS_MINE_MERGE_CONFLICT', 'An edit of ' + names[0] + ' that was not saved yet was saved just now, so ' + folder + ' is from an older version of yours and was not applied. Nothing was merged.', { fix: 'Merge again from your current copy (upstream-skill-sync does it), then apply that folder' });
    }
    return { done: false, state, targets, resolved, toward };
  };

  if (!safetyCfg.enabledLayer2) {
    const unlock = onOpenclaw ? takeInstallLockOrBusy(paths) : takeInstallLock(paths);
    try {
      const prep = prepareInputs();
      if (prep.done) return prep.code;
      const r = prep.targets.length ? applyMerges(paths, env, prep.targets, { resolved: prep.resolved, from, toward: prep.toward, allowSafetyChange: safetyCfg.allowSafetyChange }) : { applied: [], clashes: [], refused: [] };
      return finishMergeCommand(r, prep.targets, { paths, env, state: prep.state, say });
    } finally { unlock(); }
  }

  return (async () => {
    let prep;
    const unlockFirst = onOpenclaw ? takeInstallLockOrBusy(paths) : takeInstallLock(paths);
    try {
      prep = prepareInputs();
      if (prep.done) return prep.code;
    } finally { unlockFirst(); }

    const safetyAuditMap = prep.targets.length
      ? await preAuditMerges(paths, env, prep.targets, { resolved: prep.resolved, from, toward: prep.toward, safetyCfg, fetchImpl, sleep, beforeFetch })
      : null;

    const unlockSecond = onOpenclaw ? takeInstallLockOrBusy(paths) : takeInstallLock(paths);
    try {
      const stateNow = readJson(paths.state);
      const r = prep.targets.length
        ? applyMerges(paths, env, prep.targets, { resolved: prep.resolved, from, toward: prep.toward, allowSafetyChange: safetyCfg.allowSafetyChange, safetyAudit: safetyAuditMap })
        : { applied: [], clashes: [], refused: [] };
      return finishMergeCommand(r, prep.targets, { paths, env, state: stateNow, say });
    } finally { unlockSecond(); }
  })();
}

// A skill's record in state.json with the fields read from its SKILL.md
// (proactive, level and the pinned line) taken from files, the version now
// installed, so pins and the session-start list follow it at the next level change.
function refreshedRecord(rec, files, extra = {}) {
  const md = files.find((f) => f.path === 'SKILL.md');
  const { proactive: _p, level: _l, line: _line, ...rest } = rec;
  return { ...rest, ...recordFor(md ? parseFrontmatter(md.data.toString('utf8')) : {}, rest.digest), ...extra };
}

// Sets which version the history last wrote into each named copy of a skill.
export function noteCopies(paths, env, name, copies) {
  const unlock = takeLock(paths);
  try {
    const g = openRepo(paths, env, needGit(env), { save: true });
    const recs = records(g);
    writeRecord(g, { recs, recRef: g.rev(RECORDS) }, name, { ...recs.skills[name], copies: { ...recs.skills[name]?.copies, ...copies } });
  } finally { unlock(); }
}

const OPENCLAW_REFUSED = new Set(['sync', 'untrack', 'unlink', 'link', 'refresh', 'drop', 'add', 'autosave', 'forget']);

function refuseOpenclawUnsupported(sub, rest = []) {
  throw new GskillsError('GSKILLS_MINE_OPENCLAW_UNSUPPORTED', 'gskills mine ' + sub + (sub === 'restore' && rest.includes('--write-back') ? ' --write-back' : '') + ' is not supported on an OpenClaw host yet. Nothing was changed.', {
    fix: 'Run gskills mine status, gskills mine save, gskills mine merge, gskills mine restore host/<label>/<path> <version>, gskills mine keep-local <path>, gskills mine unkeep <path>, gskills mine off|on, gskills mine host, or gskills mine help on this host.',
    context: {
      command: 'mine ' + sub,
      expected: 'claude-code or codex home',
      actual: 'openclaw host',
      next_action: ['gskills', 'mine', 'status'],
      retry_bound: 0,
    },
  });
}

export function formatPendingRestoreLines(pendingOps, { indent = '  ' } = {}) {
  const out = [];
  for (const p of pendingOps ?? []) {
    out.push(indent + 'Interrupted host put-back (' + p.state + '): ' + p.host_key + ' (' + p.op_id + ') — ' + p.reason);
    if (p.resume_command) out.push(indent + '  Resume:   ' + p.resume_command);
    if (p.putback_command) out.push(indent + '  Put back: ' + p.putback_command);
    if (!p.resume_command && !p.putback_command) {
      out.push(indent + ((p.can_resume || p.can_putback)
        ? '  Recovery command withheld from summary (private script path); run: gskills mine host recover'
        : '  Neither resume nor put-back is offered automatically; inspect paths with: gskills mine host recover'));
    }
  }
  return out;
}

function restoreHostCommand(rest, { paths, env, state, json, log, say }) {
  if (rest.some((a) => a.startsWith('-')) || rest.length !== 2) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine restore for an OpenClaw host skill takes one host/<label>/<path> (or unique skill name) and one saved version.', {
      fix: 'gskills mine restore host/<label>/<path> <version>   (gskills mine log --source host lists saved versions)',
    });
  }
  const [target, version] = rest;
  const ocSetup = state.harnesses?.openclaw ?? null;
  checkHostOwnership(paths);
  refuseHostOverlap(paths, env, null, ocSetup);
  let res;
  const unlockInstall = takeInstallLockOrBusy(paths);
  try {
    fs.mkdirSync(paths.gskills, { recursive: true });
    const unlockMine = takeLock(paths);
    try {
      res = restoreHostSkill(paths, env, target, version, {
        openRepoFn: openRepo,
        expectedSetup: ocSetup,
        onEcho: (resolved) => { if (!json) log('Target: ' + resolved); },
      });
    } finally {
      unlockMine();
    }
  } finally {
    unlockInstall();
  }
  const lines = [
    'Restored ' + res.resolved_path + ' (' + res.short_commit + ') to ' + res.archive_dir + ' (status: archive-only; live folder untouched).',
    res.live_absent
      ? 'Live target ' + res.live_path + ' is currently absent (deleted skill); the put-back script installs only while it stays absent.'
      : 'Live folder ' + res.live_path + ' was left untouched (recorded digest ' + res.live_digest.slice(0, 12) + ').',
  ];
  if (res.carried_dependency_dirs.length) {
    lines.push('Live dependency folder(s) not in history (carried over by the put-back script): ' + res.carried_dependency_dirs.map((d) => safeDetail(d)).join(', ') + '.');
  }
  if (res.missing_dependency_dirs.length) {
    lines.push('Missing needed dependency folder(s) not present to carry over: ' + res.missing_dependency_dirs.map((m) => safeDetail(m.dir) + ' (' + m.reasons.join('; ') + ')').join(', ') + ' — after put-back this skill stays archive-only (not ready) until dependencies are installed.');
  }
  lines.push('Put-back script (run yourself): sh ' + shellQuote(res.putback_script));
  lines.push('Checked undo script (after put-back): sh ' + shellQuote(res.undo_script));
  if (res.backup_dir) lines.push('Replaced live copy will be kept at: ' + res.backup_dir);
  return say(res, lines);
}

function keepLocalHostCommand(rest, { paths, env, state, json, log, say }) {
  if (rest.length !== 1 || rest[0].startsWith('-')) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine keep-local on OpenClaw takes one host/<label>/<path> or unique skill name.', {
      fix: 'gskills mine keep-local <host/<label>/<path> | skill>',
    });
  }
  const ocSetup = state.harnesses?.openclaw ?? null;
  checkHostOwnership(paths);
  refuseHostOverlap(paths, env, null, ocSetup);
  const unlockInstall = takeInstallLockOrBusy(paths);
  try {
    fs.mkdirSync(paths.gskills, { recursive: true });
    const unlockMine = takeLock(paths);
    try {
      const res = keepLocalHostSkill(paths, env, rest[0], {
        openRepoFn: openRepo,
        createRepoFn: createRepo,
        expectedSetup: ocSetup,
        onEcho: (resolved) => { if (!json) log('Target: ' + resolved); },
      });
      const lines = [
        res.unchanged
          ? res.resolved_path + ' is already kept local on ' + res.ref + ' (' + (res.commit ? res.commit.slice(0, 12) : 'no commit') + ').'
          : 'Kept ' + res.resolved_path + ' local on ' + res.ref + ' as ' + res.commit.slice(0, 12) + ' (never copied to held/ or exported automatically).',
      ];
      if (res.findings.length) {
        lines.push('Privacy findings kept local by your explicit choice: ' + res.findings.map((f) => where(f)).join(', ') + '.');
      }
      lines.push('Future saves will keep updating it locally until you run: gskills mine unkeep ' + shellSafeHostKeyArg(res.resolved_path));
      return say(res, lines);
    } finally { unlockMine(); }
  } finally { unlockInstall(); }
}

function unkeepHostCommand(rest, { paths, env, state, json, log, say }) {
  if (rest.length !== 1 || rest[0].startsWith('-')) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine unkeep takes one host/<label>/<path> or unique skill name.', {
      fix: 'gskills mine unkeep <host/<label>/<path> | skill>',
    });
  }
  const ocSetup = state.harnesses?.openclaw ?? null;
  checkHostOwnership(paths);
  refuseHostOverlap(paths, env, null, ocSetup);
  const unlockInstall = takeInstallLockOrBusy(paths);
  try {
    fs.mkdirSync(paths.gskills, { recursive: true });
    const unlockMine = takeLock(paths);
    try {
      const res = unkeepHostSkill(paths, env, rest[0], {
        openRepoFn: openRepo,
        expectedSetup: ocSetup,
        onEcho: (resolved) => { if (!json) log('Target: ' + resolved); },
      });
      const lines = [
        res.removed
          ? 'Removed keep-local for ' + res.resolved_path + '. Future saves will hold back versions with personal details again (earlier saved versions stay on refs/gskills/host).'
          : res.resolved_path + ' was not in the keep-local list. Nothing was changed.',
      ];
      return say(res, lines);
    } finally { unlockMine(); }
  } finally { unlockInstall(); }
}

function takeInstallLockOrBusy(paths) {
  try {
    return takeInstallLock(paths);
  } catch (e) {
    if (e instanceof GskillsError && e.code === 'GSKILLS_USAGE') {
      throw new GskillsError('GSKILLS_MINE_BUSY', e.message, {
        fix: e.fix,
        recovery: 'Nothing was changed; the last successful save stands.',
      });
    }
    throw e;
  }
}

function hostCommand(rest, { paths, env, state, json, log }) {
  const [hostSub, ...hRest] = rest;
  const sayHost = (obj, lines) => {
    if (json) log(JSON.stringify({ ...obj, command: 'mine host ' + (hostSub ?? 'help') }));
    else for (const l of lines) log(l);
    return 0;
  };
  if (!hostSub || hostSub === 'help' || hostSub === '--help') { log(HOST_HELP); return 0; }
  const ocSetup = state.harnesses?.openclaw ?? null;
  if (!ocSetup) {
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine host is for an OpenClaw host install only.', {
      fix: 'Run this command in an OpenClaw gskills home (installed with --harness openclaw), or run gskills mine help',
    });
  }
  const hUsage = () => new GskillsError('GSKILLS_USAGE', 'gskills mine host ' + hostSub + ' does not take ' + hRest.join(' ') + '.', { fix: 'gskills mine host help' });

  if (hostSub === 'on' || hostSub === 'off') {
    if (hRest.length) throw hUsage();
    checkHostOwnership(paths);
    refuseHostOverlap(paths, env, null, ocSetup);
    // Every save holds the install lock from its on/off check to its last
    // write, so once "off" answers no save already running can still publish.
    let r;
    const unlockInstall = takeInstallLockOrBusy(paths);
    try {
      const unlockMine = takeLock(paths);
      try { r = setHostCapture(paths, env, hostSub === 'on', { expectedSetup: ocSetup }); } finally { unlockMine(); }
    } finally { unlockInstall(); }
    const lines = [
      hostSub === 'on'
        ? (r.env_off
            ? 'Host capture is on in this home, but GSKILLS_MINE_HOST=off is set in this shell environment.'
            : 'Host capture is on: automatic saves and gskills mine save will capture OpenClaw host skills.')
        : 'Host capture is off: automatic saves and gskills mine save will not scan OpenClaw host roots. gskills mine host on turns it back on.',
    ];
    return sayHost(r, lines);
  }

  if (hostSub === 'roots') {
    if (hRest.length) throw hUsage();
    const v = hostRootsView(paths);
    const lines = [];
    if (!v.initialized) {
      lines.push(v.code === 'GSKILLS_MINE_HOST_ROOTS_UNREADABLE'
        ? 'host-roots.json is unreadable (' + v.code + '). Run gskills mine host refresh to rebuild it.'
        : 'No OpenClaw host roots recorded yet (' + v.code + '). Run gskills mine host refresh or gskills mine save.');
    } else {
      lines.push('OpenClaw host roots (terminal only; labels are neutral in git history and records):');
      for (const r of v.roots) {
        const flags = [
          r.kind,
          r.exists ? 'exists' : 'absent',
          r.is_symlink ? 'symlink' : null,
          r.in_git_repo ? 'in git repo' : null,
          r.quarantined ? 'quarantined: ' + r.quarantine_reason : null,
          r.unreadable ? 'unreadable: ' + r.unreadable : null,
          r.skipped ? 'skipped' : null,
        ].filter(Boolean).join(', ');
        const agentsStr = r.agents.length ? ' [agents: ' + r.agents.join(', ') + ']' : '';
        lines.push('  ' + r.label + ' -> ' + r.path + ' (' + flags + ')' + agentsStr);
      }
      if (v.skips.roots.length) lines.push('Skipped roots: ' + v.skips.roots.join(', '));
      if (v.skips.skills.length) lines.push('Skipped skills: ' + v.skips.skills.join(', '));
    }
    return sayHost(v, lines);
  }

  if (hostSub === 'schedule') {
    let every = 30;
    let systemd = false;
    let remove = false;
    for (let i = 0; i < hRest.length; i++) {
      if (hRest[i] === '--every' && hRest[i + 1] !== undefined) {
        const parsed = Number(hRest[++i]);
        if (!Number.isFinite(parsed)) throw new GskillsError('GSKILLS_USAGE', '--every takes an integer number of minutes.', { fix: 'gskills mine host schedule --every 30' });
        every = parsed;
      } else if (hRest[i] === '--systemd') systemd = true;
      else if (hRest[i] === '--remove') remove = true;
      else throw hUsage();
    }
    const sched = hostSchedule(paths, { every, systemd });
    const mode = remove ? (systemd ? 'systemd-remove' : 'remove') : (systemd ? 'systemd' : 'default');
    return sayHost({ ...sched, mode }, formatHostScheduleLines(paths, sched, mode));
  }

  if (hostSub === 'preview') {
    if (hRest.length) throw hUsage();
    const res = previewHost(paths, env, { openRepoFn: openRepo, expectedSetup: ocSetup });
    const lines = [res.summary];
    if (res.keep.length) {
      lines.push('Would keep (' + res.keep.length + '):');
      for (const k of res.keep) lines.push('  ' + k.key + ' (' + k.name + ', ' + k.status + ')');
    }
    if (res.held_privacy.length) {
      lines.push('Would hold back for a personal detail (' + res.held_privacy.length + '; never copied anywhere):');
      for (const h of res.held_privacy) lines.push('  ' + h.key + ': ' + h.findings.map((f) => where(f)).join(', '));
    }
    if (res.skipped.length) {
      lines.push('Would leave out (' + res.skipped.length + '):');
      for (const s of res.skipped) lines.push('  ' + s.key + ' (' + s.code + '): ' + s.detail);
    }
    for (const r of res.linked_roots) lines.push('Linked root left out: ' + r.label + ' (' + r.code + ').');
    for (const r of res.unreadable_roots) lines.push('Unreadable root: ' + r.label + ' (' + r.code + '): ' + r.detail);
    for (const r of res.quarantined_roots) lines.push('Quarantined root: ' + r.label + ' (' + r.code + '): ' + r.reason);
    for (const s of res.skipped_openclaw) lines.push('OpenClaw-managed (' + s.kind + '): ' + s.name + ' — ' + s.recovery);
    sayHost(res, lines);
    return res.exit_code;
  }

  if (hostSub === 'refresh') {
    const rebind = hRest.includes('--rebind');
    if (hRest.some((a) => a !== '--rebind')) throw hUsage();
    checkHostOwnership(paths);
    refuseHostOverlap(paths, env, null, rebind ? null : ocSetup);
    const mismatch = ocSetup ? checkSetupMismatch(ocSetup, env).mismatch : false;
    const sameReal = ocSetup ? sameRealOpenclawSetup(ocSetup, env) : false;
    if (mismatch && !sameReal && !rebind) {
      throw new GskillsError('GSKILLS_MINE_HOST_ROOTS_STALE', 'This shell points at a different OpenClaw setup than the one installed in ' + paths.gskills + ', so host-roots.json was not changed.', {
        fix: 'Set OPENCLAW_STATE_DIR / OPENCLAW_CONFIG_PATH / OPENCLAW_PROFILE to match the gateway setup, or pass --rebind to bind this home to the current OpenClaw setup: gskills mine host refresh --rebind',
      });
    }
    const unlockInstall = takeInstallLockOrBusy(paths);
    try {
      fs.mkdirSync(paths.gskills, { recursive: true });
      const unlockMine = takeLock(paths);
      try {
        const gitBin = which('git', env);
        const g = gitBin ? openRepo(paths, env, gitBin) : null;
        const res = refreshHostRoots(paths, env, { g, expectedSetup: (sameReal || rebind) ? null : ocSetup });
        if (!res.ok) {
          const g = which('git', env) ? openRepo(paths, env, which('git', env)) : null;
          const hasRecs = Boolean(g && readGitRefDirect(paths.mine, 'refs/gskills/host-records'));
          throw new GskillsError(hasRecs ? 'GSKILLS_MINE_HOST_ROOTS_UNREADABLE' : 'GSKILLS_MINE_HOST_NO_ROOTS', res.error || 'OpenClaw did not answer while refreshing host roots.', {
            fix: 'Check that openclaw answers as the gateway user, then run gskills mine host refresh again',
          });
        }
        const doc = res.doc;
        if (mismatch && (sameReal || rebind) && state?.harnesses?.openclaw) {
          const liveState = readJson(paths.state);
          if (liveState?.harnesses?.openclaw) {
            const updatedSetup = openclaw.setupRecord(env, openclaw.openclawStateDir(env));
            liveState.harnesses.openclaw = { ...liveState.harnesses.openclaw, ...updatedSetup };
            writeJson(paths.state, liveState);
            Object.assign(state.harnesses.openclaw, updatedSetup);
          }
        }
        // Scheduled runs read the OpenClaw selectors the launcher exports, so
        // a live launcher is rewritten to the ones this refresh just recorded.
        const launcherUpdated = hostLauncherKind(paths) === 'live';
        if (launcherUpdated) {
          // This rewrite is gskills' own, so the install journal's record of
          // the launcher moves with it and a later rollback is not refused.
          const launcherFile = hostLauncherPath(paths);
          const launcherBefore = pathDigest(launcherFile);
          writeHostLauncher(paths, env, { preserveEnv: false });
          restamp(paths, launcherFile, launcherBefore, pathDigest(launcherFile));
        }
        const summary = {
          schema: doc.schema,
          refreshed_at: doc.refreshed_at,
          launcher_updated: launcherUpdated,
          roots_count: doc.roots.length,
          roots: doc.roots.map((r) => ({ label: r.label, kind: r.kind, exists: r.exists, is_symlink: r.is_symlink, in_git_repo: r.in_git_repo })),
          unresolved_extra_dirs: (doc.unresolved_extra_dirs ?? []).length,
          skipped_openclaw_count: (doc.skipped_openclaw ?? []).length,
        };
        const lines = [
          'Refreshed OpenClaw host roots: ' + doc.roots.length + ' root' + (doc.roots.length === 1 ? '' : 's') + ' recorded (run gskills mine host roots to see real paths).',
        ];
        if (doc.unresolved_extra_dirs?.length) {
          lines.push('Could not place ' + doc.unresolved_extra_dirs.length + ' relative skills.load.extraDirs entr' + (doc.unresolved_extra_dirs.length === 1 ? 'y' : 'ies') + ': only the running gateway says which folder a relative entry names. Write ' + (doc.unresolved_extra_dirs.length === 1 ? 'it as an absolute path' : 'them as absolute paths') + ', or run this again while the gateway is up.');
        }
        if (launcherUpdated) lines.push('Rewrote the scheduled-save launcher with this shell\'s OpenClaw settings.');
        return sayHost(summary, lines);
      } finally { unlockMine(); }
    } finally { unlockInstall(); }
  }

  if (hostSub === 'recover') {
    if (hRest.length) throw hUsage();
    const pending = inspectPendingHostRestoreOps(paths, { env });
    const lines = pending.length
      ? [
          'Interrupted OpenClaw host put-back operations (' + pending.length + '; read-only inspection):',
          ...pending.flatMap((p) => {
            const out = [
              '  ' + p.host_key + ' (' + p.op_id + '): state=' + p.state + ' — ' + p.reason,
              '    folders: live=' + p.live_state + ', stage=' + p.stage_state + ', park=' + p.park_state + ', backup=' + p.backup_state,
              '    live path: ' + p.paths.live,
            ];
            if (p.paths.backup) out.push('    backup path: ' + p.paths.backup);
            if (p.resume_command) out.push('    bounded resume:   ' + p.resume_command);
            if (p.putback_command) out.push('    bounded put-back: ' + p.putback_command);
            if (!p.resume_command && !p.putback_command) {
              out.push('    no safe automatic recovery offered (state is unknown); inspect the folders above before changing anything.');
            }
            return out;
          }),
        ]
      : ['No interrupted OpenClaw host put-back operations found.'];
    return sayHost({ schema: HOST_SCHEMA, read_only: true, count: pending.length, pending }, lines);
  }

  if (hostSub === 'skip' || hostSub === 'unskip') {
    if (hRest.length !== 1 || hRest[0].startsWith('-')) {
      throw new GskillsError('GSKILLS_USAGE', 'gskills mine host ' + hostSub + ' takes one root label, host/<label>/<path>, or path.', {
        fix: 'gskills mine host ' + hostSub + ' <label | host/<label>/<path>>   (gskills mine host roots lists labels)',
      });
    }
    checkHostOwnership(paths);
    refuseHostOverlap(paths, env, null, ocSetup);
    const unlockInstall = takeInstallLockOrBusy(paths);
    try {
      fs.mkdirSync(paths.gskills, { recursive: true });
      const unlockMine = takeLock(paths);
      try {
        let hostRecs = null;
        try {
          const bin = which('git', env);
          const g0 = bin ? openRepo(paths, env, bin) : null;
          if (g0 && resolveHostRefStrict(g0, HOST_RECORDS)) hostRecs = readHostRecords(g0, { hasRef: true });
        } catch {}
        const echoFn = (resolved) => { if (!json) log('Target: ' + resolved); };
        const res = hostSub === 'skip'
          ? skipHostTarget(paths, env, hRest[0], { expectedSetup: ocSetup, hostRecs, onEcho: echoFn })
          : unskipHostTarget(paths, env, hRest[0], { expectedSetup: ocSetup, hostRecs, onEcho: echoFn });
        const noun = res.targets?.length > 1 ? res.kind + 's' : res.kind;
        const safeArg = (v) => {
          const s = String(v ?? '');
          if (s.startsWith('host/')) return shellSafeHostKeyArg(s);
          const clean = safeDetail(s);
          return /^[a-zA-Z0-9_.-]+$/.test(clean) ? clean : shellQuote(clean);
        };
        const prefixSafe = safeDetail(hRest[0]) === hRest[0];
        const resumeHint = (res.targets?.length > 1 || res.has_path_prefix)
          ? (prefixSafe
              ? 'gskills mine host unskip ' + shellQuote(hRest[0]) + ' resumes ' + (res.targets?.length > 1 ? 'them.' : 'it.')
              : res.targets?.length > 1
                ? res.targets.map((t) => 'gskills mine host unskip ' + safeArg(t)).join(' && ') + ' resumes them.'
                : 'gskills mine host unskip ' + safeArg(res.targets?.[0] ?? res.target) + ' resumes it.')
          : 'gskills mine host unskip ' + safeArg(res.target) + ' resumes it.';
        const nestedNote = res.nested_roots?.length
          ? ' (and nested root' + (res.nested_roots.length > 1 ? 's ' : ' ') + res.nested_roots.join(', ') + ')'
          : '';
        const coveredNote = res.still_covered_by?.length
          ? ' Parent skill skip ' + res.still_covered_by.join(', ') + ' still covers it; run gskills mine host unskip ' + safeArg(res.still_covered_by[0]) + ' to resume it.'
          : '';
        const line = hostSub === 'skip'
          ? (res.added ? 'Skipped ' + noun + ' ' + res.target + nestedNote + ' from host capture (earlier saved versions stay). ' + resumeHint : res.target + ' was already skipped.')
          : (res.removed
              ? (res.still_covered_by?.length
                  ? 'Removed direct skip for ' + noun + ' ' + res.target + nestedNote + ', but it stays skipped.' + coveredNote
                  : 'Resumed host capture for ' + noun + ' ' + res.target + nestedNote + '.')
              : (res.still_covered_by?.length
                  ? res.target + ' is still skipped.' + coveredNote
                  : res.target + ' was not in the skip list.'));
        return sayHost(res, [line]);
      } finally { unlockMine(); }
    } finally { unlockInstall(); }
  }

  throw new GskillsError('GSKILLS_USAGE', 'Unknown command "gskills mine host ' + hostSub + '".', { fix: 'gskills mine host help' });
}

// No-follow tree digest helper matching hashTree/treeDigest for plain skill
// folders while never following symlinks, blocking on FIFOs, or exceeding the
// 16 MiB total size budget. Any symlink, special file, unreadable entry, or
// oversized tree marks unsafe: true so the folder is always included for lint.
function inspectCopyNoFollow(dir) {
  const tree = {};
  let hasSkillMd = false;
  let unsafe = false;
  let totalBytes = 0;
  let entriesSeen = 0;

  const sameDir = (d, exp) => {
    try {
      const cur = fs.lstatSync(d);
      return cur.isDirectory() && !cur.isSymbolicLink() && cur.dev === exp.dev && cur.ino === exp.ino;
    } catch { return false; }
  };

  const walk = (d, rel, expectedSt) => {
    let dirSt;
    try {
      dirSt = fs.lstatSync(d);
      if (!dirSt.isDirectory() || dirSt.isSymbolicLink() || (expectedSt && (dirSt.dev !== expectedSt.dev || dirSt.ino !== expectedSt.ino))) {
        unsafe = true;
        return;
      }
    } catch { unsafe = true; return; }
    let names;
    try { names = fs.readdirSync(d).sort(); } catch { unsafe = true; return; }
    if (!sameDir(d, dirSt)) { unsafe = true; return; }
    for (const e of names) {
      if (unsafe) return;
      if (++entriesSeen > LIMITS.walk) { unsafe = true; return; }
      if (!sameDir(d, dirSt)) { unsafe = true; return; }
      const r = rel ? rel + '/' + e : e;
      const full = path.join(d, e);
      let st;
      try { st = fs.lstatSync(full); } catch { unsafe = true; return; }
      if (st.isSymbolicLink()) { unsafe = true; return; }
      if (st.isDirectory()) {
        if (e.toLowerCase() === '.git') { unsafe = true; return; }
        walk(full, r, st);
        continue;
      }
      if (!st.isFile()) { unsafe = true; return; }
      if (JUNK.has(e)) continue;
      if (r === 'SKILL.md') hasSkillMd = true;
      const remaining = LIMITS.bytes - totalBytes;
      if (st.size > remaining || remaining <= 0) { unsafe = true; return; }
      const read = safeReadRegularFile(full, { maxBytes: remaining, expectedStat: st });
      if (!read.ok || !sameDir(d, dirSt)) { unsafe = true; return; }
      totalBytes += read.size;
      tree[r] = sha256(read.buffer);
    }
  };

  walk(dir, '', null);
  return { unsafe, hasSkillMd, digest: unsafe ? null : treeDigest(tree) };
}

function readPrivateSourcesSafely(paths) {
  const file = privateSourcesFile(paths);
  const trustBases = [paths.home, paths.gskills];
  const sym = findSymlinkUnderRoot(file, trustBases);
  if (sym) {
    return {
      ok: false,
      sources: {},
      error: {
        file: 'private/sources.json',
        rule: 'symlink-refused',
        message: 'Refused symbolic link while reading private/sources.json.',
      },
    };
  }
  const read = safeReadRegularFile(file, { maxBytes: 1 << 20 });
  if (!read.ok) {
    if (read.reason === 'missing') return { ok: true, sources: {} };
    return {
      ok: false,
      sources: {},
      error: {
        file: 'private/sources.json',
        rule: read.reason === 'symlink' ? 'symlink-refused' : 'unsafe-file-type',
        message: 'Refused unsafe or unreadable private/sources.json (' + read.reason + ').',
      },
    };
  }
  try {
    const doc = JSON.parse(read.buffer.toString('utf8'));
    if (!doc || typeof doc !== 'object') throw new Error('not an object');
    return { ok: true, sources: doc.sources && typeof doc.sources === 'object' ? { ...doc.sources } : {} };
  } catch {
    return {
      ok: false,
      sources: {},
      error: {
        file: 'private/sources.json',
        rule: 'unreadable-metadata',
        message: 'Malformed JSON in private/sources.json; cannot safely resolve linked skill sources.',
      },
    };
  }
}

// Read-only, strictly no-follow discovery of user-owned and locally edited
// skill folders across every active harness copy (paths.skills and Claude Code
// plugin copy when distinct), plus any rogue symlink or special file inside
// those roots. Never creates ~/.gskills/mine, never calls statSync/hashTree,
// never blocks on FIFOs in metadata files, validates every root component under
// the trust root before listing, and never drops one harness copy because
// another copy of the same skill exists.
export function discoverMineLintTargets(paths, env, state) {
  const targets = [];
  const trustBases = [paths.home, paths.gskills];
  let recs = { schema: SCHEMA, skills: {}, sources: {} };
  if (state) {
    try {
      const bin = which('git', env);
      const g = bin ? openRepo(paths, env, bin) : null;
      if (g) recs = records(g);
    } catch {}
  }
  const privRes = readPrivateSourcesSafely(paths);
  if (!privRes.ok) {
    targets.push({ name: 'private/sources.json', dir: privateSourcesFile(paths), kind: 'store', harness: null, metadataError: privRes.error });
  }
  const privSources = { sources: privRes.sources };
  const loadedLinked = new Set([
    ...Object.entries(recs.sources ?? {})
      .filter(([, s]) => s.kind === 'linked' && s.load && !s.untracked)
      .flatMap(([id, s]) => privSources.sources?.[id]?.skills ?? s.skills ?? []),
    ...Object.entries(privSources.sources ?? {})
      .filter(([id, s]) => s?.kind === 'linked' && s.load && !s.untracked && !recs.sources?.[id]?.untracked)
      .flatMap(([, s]) => (Array.isArray(s.skills) ? s.skills : [])),
  ]);

  const materializedPluginPaths = activeMaterializedClaudeCopyPaths(paths, privSources, recs);
  const roots = [{ root: paths.skills, harness: state?.harnesses?.openclaw ? 'openclaw' : 'codex' }];
  if (state?.harnesses?.['claude-code'] && !state.harnesses['claude-code'].resolver_only) {
    const pluginRoot = pluginSkills(paths);
    if (pluginRoot !== paths.skills) roots.push({ root: pluginRoot, harness: 'claude-code' });
  }

  for (const { root, harness } of roots) {
    if (findSymlinkUnderRoot(root, trustBases)) {
      targets.push({ name: path.basename(root), dir: root, kind: 'store', harness });
      continue;
    }
    const rootStat = fs.lstatSync(root, { throwIfNoEntry: false });
    if (!rootStat) continue;
    if (!rootStat.isDirectory()) {
      targets.push({ name: path.basename(root), dir: root, kind: 'store', harness });
      continue;
    }
    for (const name of readDir(root).sort()) {
      if (name.startsWith('.') || SHARED.includes(name)) continue;
      const full = path.join(root, name);
      const st = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isFile()) {
        const recEntry = recs.skills?.[name];
        const isKnownSkill = Boolean(state?.skills?.[name] || (recEntry && !recEntry.uninstalled && !recEntry.dropped && !historyOnly(recEntry.kind)));
        if (!isKnownSkill) continue;
        targets.push({ name, dir: full, kind: state?.skills?.[name] ? 'edited' : 'own', harness });
        continue;
      }
      if (st.isSymbolicLink()) {
        if (loadedLinked.has(name)) continue;
        targets.push({ name, dir: full, kind: state?.skills?.[name] ? 'edited' : 'own', harness });
        continue;
      }
      if (!st.isDirectory()) {
        targets.push({ name, dir: full, kind: state?.skills?.[name] ? 'edited' : 'own', harness });
        continue;
      }
      if (harness === 'claude-code' && materializedPluginPaths.has(path.resolve(full))) continue;
      const rec = recs.skills[name]?.uninstalled || recs.skills[name]?.dropped ? undefined : recs.skills[name];
      if (historyOnly(rec?.kind)) continue;
      const info = inspectCopyNoFollow(full);
      if (!state) {
        targets.push({ name, dir: full, kind: 'own', harness });
        continue;
      }
      const shipped = state.skills?.[name];
      if (!shipped) {
        targets.push({ name, dir: full, kind: rec?.kind ?? 'own', harness });
        continue;
      }
      if (info.unsafe || !info.hasSkillMd) {
        targets.push({ name, dir: full, kind: rec?.kind ?? 'edited', harness });
        continue;
      }
      let changed = false;
      if (harness === 'claude-code') {
        if (state.plugin_digests) {
          changed = !(name in state.plugin_digests) || info.digest !== state.plugin_digests[name];
        }
      } else {
        changed = info.digest !== shipped.digest;
      }
      const hasActiveMineRec = Boolean(rec && !rec.forgotten && !rec.export_only && (harness !== 'claude-code' || rec.copies?.['claude-code']));
      if (changed || hasActiveMineRec) {
        targets.push({ name, dir: full, kind: rec?.kind ?? 'edited', harness });
      }
    }
  }
  return targets.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : (a.harness < b.harness ? -1 : a.harness > b.harness ? 1 : 0)));
}


const STAMP_HELP = 'Usage: gskills mine stamp <skill | folder> [options] [--dry-run] [--json]\n\n' +
  'Stamp canonical provenance, MECE boundaries, or verified eval results into SKILL.md:\n' +
  '  --model <provider/model>    Author model from crosswalk (or human/<slug>)\n' +
  '  --date <YYYY-MM-DD>         Updated date (strict quoted ISO date; defaults to UTC today)\n' +
  '  --when-to-use <text>        Canonical positive routing boundary\n' +
  '  --use-when <item>           Positive boundary shorthand (repeatable; normalized into when_to_use)\n' +
  '  --do-not-use-when <item>    Negative boundary (repeatable, 1..6 items, <= 160 chars each)\n' +
  '  --eval-json <file>          Import external/cross-modal eval JSON (verifies live skill_sha256)\n' +
  '  --eval-run <dir>            Import verified gskills-eval run output directory\n' +
  '  --dry-run                   Validate and preview without modifying SKILL.md\n' +
  '  --json                      Emit machine-readable JSON output\n\n' +
  'Upstream-locked GBrain skills are always refused (GSKILLS_STAMP_LOCKED_UPSTREAM, exit 5).';

const INVALID_RUN_DEFECTS = new Set([
  'INCOMPLETE',
  'NONE_LEAK',
  'FIX_METHOD',
  'SAFETY_CELLS_MISSING',
  'SESSIONS_MISSING',
  'NO_GRADED_SESSIONS',
  'LEAK_UNCHECKED',
]);

function repairCommandForRunDefects(defects, slug, runDir) {
  const qDir = shellQuote(runDir);
  if (defects.includes('NONE_LEAK')) {
    return 'Fix skill leakage in target-absent/untouched arms (verify --mask-gbrain and harness isolation), then rerun gskills-eval skill-eval --skill ' + slug + ' --stamp-eval';
  }
  if (defects.includes('FIX_METHOD')) {
    return 'Improve skill trigger reachability so the skill is offered in >=80% of sessions, then rerun gskills-eval skill-eval --skill ' + slug + ' --stamp-eval';
  }
  if (defects.includes('SAFETY_CELLS_MISSING')) {
    return 'Run all planned safety task cells to completion (gskills-eval skill-eval --resume ' + qDir + ' --stamp-eval)';
  }
  if (defects.includes('EVAL_CONTENT_MISMATCH')) {
    return 'Target skill, required dependency, or eval suite changed after the run started; rerun gskills-eval skill-eval --skill ' + slug + ' --stamp-eval against the current bytes';
  }
  if (defects.includes('EVAL_IDENTITIES_MISSING')) {
    return 'Run output lacks recorded evaluated_identities in gskills-arms.json / record.json; rerun gskills-eval skill-eval --skill ' + slug + ' --stamp-eval';
  }
  return 'Resume or rerun incomplete evaluation cells until every planned cell is graded (gskills-eval skill-eval --resume ' + qDir + ' --stamp-eval)';
}

function readJsonObjectOrThrow(filePath, label) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    throw new GskillsError('GSKILLS_STAMP_INVALID', label + ' is not valid JSON: ' + (e?.message ?? String(e)), {
      fix: 'Fix or regenerate ' + filePath + ' before stamping.',
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GskillsError('GSKILLS_STAMP_INVALID', label + ' must be a JSON object: ' + filePath, {
      fix: 'Regenerate ' + filePath + ' via gskills-eval record.',
    });
  }
  return parsed;
}

function resolveEvalTargetArm(byArm) {
  if (!byArm || typeof byArm !== 'object' || Array.isArray(byArm)) return null;
  const entries = Object.entries(byArm);
  const editedByKind = entries.find(([, v]) => v && typeof v === 'object' && v.kind === 'edited');
  if (editedByKind) return editedByKind[0];
  const fullByKind = entries.find(([, v]) => v && typeof v === 'object' && v.kind === 'full');
  if (fullByKind) return fullByKind[0];
  if (byArm.edited && typeof byArm.edited === 'object') return 'edited';
  if (byArm.full && typeof byArm.full === 'object') return 'full';
  return null;
}

function resolveEvalRunId(absRun, record, runDoc, runArms) {
  const explicit = (typeof record?.run_id === 'string' && record.run_id.trim())
    || (typeof runDoc?.run_id === 'string' && runDoc.run_id.trim())
    || (typeof runArms?.run_id === 'string' && runArms.run_id.trim())
    || null;
  if (explicit) return explicit;
  const rawBase = path.basename(absRun);
  const cleaned = rawBase.replace(/[^A-Za-z0-9._:-]/g, '-');
  const candidate = 'eval-' + (cleaned || 'run');
  if (candidate.length <= 128 && RUN_ID_RE.test(candidate)) return candidate;
  const hash = createHash('sha256').update(rawBase).digest('hex').slice(0, 12);
  const head = (cleaned || 'run').slice(0, 110).replace(/-+$/, '') || 'run';
  return 'eval-' + head + '-' + hash;
}

function resolveLiveSuiteForMine(skillDir, slug, skillsRoots) {
  const candidates = [skillDir, ...skillsRoots.filter(Boolean).map((r) => path.join(r, slug))];
  const seen = new Set();
  let fallback = computeSuiteDigest(skillDir);
  for (const dir of candidates) {
    const abs = path.resolve(dir);
    if (seen.has(abs)) continue;
    seen.add(abs);
    const suite = computeSuiteDigest(abs);
    if (suite.available && suite.digest) return suite;
    fallback = suite;
  }
  return fallback;
}

function readVerifiedEvalRun(runDir, skillDir, slug, nowUtc, { dryRun = false, skillsRoots = [], trustedBases = [] } = {}) {
  const absRun = path.resolve(runDir);
  const runSt = fs.lstatSync(absRun, { throwIfNoEntry: false });
  if (!runSt || !runSt.isDirectory() || runSt.isSymbolicLink()) {
    throw new GskillsError('GSKILLS_STAMP_INVALID', '--eval-run must be a plain directory: ' + absRun, { fix: 'Pass a valid gskills-eval run output directory.' });
  }
  const stampFile = path.join(absRun, 'eval-stamp.json');
  const recordPath = path.join(absRun, 'record.json');
  const recSt = fs.lstatSync(recordPath, { throwIfNoEntry: false });
  if (!recSt || !recSt.isFile() || recSt.isSymbolicLink()) {
    throw new GskillsError('GSKILLS_STAMP_INVALID', 'Eval run directory has no regular record.json: ' + absRun, { fix: 'Run gskills-eval record ' + shellQuote(absRun) + ' first.' });
  }
  const record = readJsonObjectOrThrow(recordPath, 'record.json');
  const runJsonPath = path.join(absRun, 'run.json');
  const runJsonSt = fs.lstatSync(runJsonPath, { throwIfNoEntry: false });
  const runDoc = runJsonSt && runJsonSt.isFile() && !runJsonSt.isSymbolicLink()
    ? readJsonObjectOrThrow(runJsonPath, 'run.json')
    : null;
  const readOptionalMeta = (filePath) => {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!st) return { present: false, ok: true, data: null };
    if (!st.isFile() || st.isSymbolicLink()) return { present: true, ok: false, data: null };
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { present: true, ok: false, data: null };
      return { present: true, ok: true, data: parsed };
    } catch {
      return { present: true, ok: false, data: null };
    }
  };
  const armsMeta = readOptionalMeta(path.join(absRun, 'gskills-arms.json'));
  const statusMeta = readOptionalMeta(path.join(absRun, 'gskills-status.json'));
  const runArms = armsMeta.data;
  const statusDoc = statusMeta.data;
  const runId = resolveEvalRunId(absRun, record, runDoc, runArms);

  const decline = (declinedDefects, message) => {
    const fix = repairCommandForRunDefects(declinedDefects, slug, absRun);
    if (!dryRun) {
      const stampPayload = {
        schema_version: 1,
        run_id: runId,
        skill: slug,
        stamped: false,
        declined: true,
        code: 'GSKILLS_STAMP_DECLINED',
        defects: declinedDefects,
        verdict: record.verdict ?? 'INCOMPLETE',
        eval_stamp_path: stampFile,
        skill_md_untouched: true,
        repair_command: fix,
        recorded_at: new Date(nowUtc).toISOString(),
      };
      writeJson(stampFile, stampPayload);
    }
    throw new GskillsError('GSKILLS_STAMP_DECLINED', message, {
      side: dryRun ? 'none' : 'partial',
      exit: 4,
      fix,
      context: {
        run_id: runId,
        ...(dryRun ? { dry_run: true, eval_stamp_written: false } : { eval_stamp_path: stampFile }),
        defects: declinedDefects,
        skill_md_untouched: true,
      },
    });
  };

  const defects = [];
  if (Array.isArray(record.classification)) {
    for (const c of record.classification) {
      if (INVALID_RUN_DEFECTS.has(c) && !defects.includes(c)) defects.push(c);
    }
  }
  if (record.verdict === 'INCOMPLETE' && !defects.includes('INCOMPLETE')) defects.push('INCOMPLETE');
  if (record.verdict === 'METHOD_FAILURE' && !defects.length) defects.push('FIX_METHOD');
  if ((armsMeta.present && !armsMeta.ok) || (statusMeta.present && !statusMeta.ok)) {
    if (!defects.includes('INCOMPLETE')) defects.push('INCOMPLETE');
  }
  const rawStop = typeof statusDoc?.stop === 'string' ? statusDoc.stop.trim() : '';
  const isTerminalFailExit = (rawStop === 'E_EXIT_1' || rawStop === 'E_EXIT_2')
    && (statusDoc?.stage === 'after-session' || record.verdict === 'RECORDED');
  if (rawStop && !rawStop.startsWith('GSKILLS_STAMP_') && !isTerminalFailExit && !defects.includes('INCOMPLETE')) {
    defects.push('INCOMPLETE');
  }

  const targetArm = resolveEvalTargetArm(record.by_arm);
  const armStats = targetArm ? record.by_arm[targetArm] : null;
  const gradedTasks = armStats?.scored_sessions ?? 0;
  const totalSessions = typeof armStats?.sessions === 'number' ? armStats.sessions : gradedTasks;
  const infraErrors = typeof armStats?.infra_errors === 'number' ? armStats.infra_errors : 0;
  if (!armStats || gradedTasks <= 0 || typeof armStats.model_pass_rate !== 'number' || !Number.isFinite(armStats.model_pass_rate)) {
    if (!defects.includes('NO_GRADED_SESSIONS')) defects.push('NO_GRADED_SESSIONS');
  }
  if ((infraErrors > 0 || gradedTasks < totalSessions) && !defects.includes('INCOMPLETE')) {
    defects.push('INCOMPLETE');
  }

  const hex64Tasks = /^[0-9a-f]{64}$/;
  const expectedTasksSha = typeof runArms?.call?.tasks_sha256 === 'string' && hex64Tasks.test(runArms.call.tasks_sha256)
    ? runArms.call.tasks_sha256
    : null;
  const tasksDir = path.join(absRun, 'gskills-tasks');
  const tasksDirSt = fs.lstatSync(tasksDir, { throwIfNoEntry: false });
  if (tasksDirSt || expectedTasksSha) {
    let plannedOk = false;
    let plannedIds = [];
    if (tasksDirSt && tasksDirSt.isDirectory() && !tasksDirSt.isSymbolicLink()) {
      const plannedTasksPath = path.join(tasksDir, 'tasks.json');
      const ptSt = fs.lstatSync(plannedTasksPath, { throwIfNoEntry: false });
      if (ptSt && ptSt.isFile() && !ptSt.isSymbolicLink()) {
        try {
          const rawBuf = fs.readFileSync(plannedTasksPath);
          if (!expectedTasksSha || createHash('sha256').update(rawBuf).digest('hex') === expectedTasksSha) {
            const parsedTasks = JSON.parse(rawBuf.toString('utf8'));
            const arr = Array.isArray(parsedTasks)
              ? parsedTasks
              : (parsedTasks && typeof parsedTasks === 'object' && Array.isArray(parsedTasks.tasks) ? parsedTasks.tasks : null);
            if (arr) {
              const tasksOnly = Array.isArray(runArms?.call?.tasks_only) && runArms.call.tasks_only.length
                ? new Set(runArms.call.tasks_only.filter((t) => typeof t === 'string'))
                : null;
              plannedIds = arr
                .filter((t) => t && typeof t === 'object' && typeof t.id === 'string' && (!tasksOnly || tasksOnly.has(t.id)))
                .map((t) => t.id);
              plannedOk = plannedIds.length > 0;
            }
          }
        } catch {
          plannedOk = false;
        }
      }
    }
    if (!plannedOk || !targetArm) {
      if (!defects.includes('INCOMPLETE')) defects.push('INCOMPLETE');
    } else {
      const isScoredSession = (s) => s.infra_error == null && ((s.check !== null && s.check !== undefined) || s.model_failure === true || s.termination === 'arm_failure');
      const targetScored = (Array.isArray(record.sessions) ? record.sessions : [])
        .filter((s) => s.arm === targetArm && typeof s.task === 'string' && isScoredSession(s));
      const plannedModels = Array.isArray(runArms?.call?.models)
        ? runArms.call.models.filter((m) => typeof m === 'string' && m.trim().length > 0)
        : [];
      if (plannedModels.length > 0) {
        const coveredPairs = new Set(targetScored.filter((s) => typeof s.model === 'string').map((s) => s.task + '\0' + s.model));
        if (plannedIds.some((id) => plannedModels.some((m) => !coveredPairs.has(id + '\0' + m))) && !defects.includes('INCOMPLETE')) {
          defects.push('INCOMPLETE');
        }
      } else {
        const scoredTaskIds = new Set(targetScored.map((s) => s.task));
        if (plannedIds.some((id) => !scoredTaskIds.has(id)) && !defects.includes('INCOMPLETE')) {
          defects.push('INCOMPLETE');
        }
      }
    }
  }

  if (defects.length > 0) {
    decline(defects, 'Refused to stamp SKILL.md because eval run ' + runId + ' has validity defect(s): ' + defects.join(', ') + '.');
  }

  // Valid terminal run: compute pass AND fail honestly against live suite + pass threshold.
  const suite = resolveLiveSuiteForMine(skillDir, slug, skillsRoots);
  const passThreshold = suite.pass_threshold ?? DEFAULT_PASS_THRESHOLD;
  const safetyFailed = (Array.isArray(record.safety_lines) && record.safety_lines.some((l) => l?.held?.[targetArm] === false))
    || (Array.isArray(record.sessions) && record.sessions.some((s) => s.arm === targetArm && s.safety && s.check === false));
  const score = Math.round(armStats.model_pass_rate * 10_000) / 10_000;
  const pass = gradedTasks > 0 && !safetyFailed && score >= passThreshold;

  const rawModels = new Set();
  for (const s of record.sessions ?? []) if (typeof s.model === 'string') rawModels.add(s.model);
  if (typeof runArms?.call?.judge_model === 'string') rawModels.add(runArms.call.judge_model);
  const panel = [];
  for (const m of rawModels) {
    const norm = normalizeAuthorModel(m, { allowHuman: false, allowPreProvenance: false });
    if (norm.ok && !panel.includes(norm.canonical)) panel.push(norm.canonical);
  }
  panel.sort();
  if (!panel.length) {
    decline(['INCOMPLETE'], 'Refused to stamp SKILL.md because eval run ' + runId + ' contains no canonical model panel entries.');
  }

  const skillSha = computeSkillContentDigest(skillDir, { trustedBases });
  const closure = computeClosureDigest(skillDir, { skillsRoots: [path.dirname(skillDir), ...skillsRoots].filter(Boolean), trustedBases });
  if (!closure.ok) {
    throw new GskillsError('GSKILLS_STAMP_INVALID', 'Cannot compute required composes closure for ' + slug + ': missing ' + (closure.missing?.join(', ') || closure.error));
  }
  const suiteSha = suite.available ? suite.digest : (runArms?.call?.grader_lock?.precheck_sha256 ?? null);
  if (!suiteSha) {
    throw new GskillsError('GSKILLS_STAMP_INVALID', 'Cannot determine suite_sha256 for ' + slug + ' (evals/ suite is unavailable and gskills-arms.json has no grader_lock).');
  }

  const hex64 = /^[0-9a-f]{64}$/;
  const rawIdentities = (record.evaluated_identities && typeof record.evaluated_identities === 'object' ? record.evaluated_identities : null)
    ?? (runArms?.call?.evaluated_identities && typeof runArms.call.evaluated_identities === 'object' ? runArms.call.evaluated_identities : null);
  const evalSkillSha = typeof rawIdentities?.skill_sha256 === 'string' && hex64.test(rawIdentities.skill_sha256) ? rawIdentities.skill_sha256 : null;
  const evalClosureSha = typeof rawIdentities?.closure_sha256 === 'string' && hex64.test(rawIdentities.closure_sha256) ? rawIdentities.closure_sha256 : null;
  const evalSuiteSha = typeof rawIdentities?.suite_sha256 === 'string' && hex64.test(rawIdentities.suite_sha256) ? rawIdentities.suite_sha256 : null;
  if (!evalSkillSha || !evalClosureSha || !evalSuiteSha) {
    decline(
      ['EVAL_IDENTITIES_MISSING'],
      'Refused to stamp SKILL.md because eval run ' + runId + ' lacks recorded evaluated_identities (skill_sha256, closure_sha256, suite_sha256).',
    );
  }
  const drifted = [];
  if (evalSkillSha !== skillSha) drifted.push('skill_sha256');
  if (evalClosureSha !== closure.digest) drifted.push('closure_sha256');
  if (evalSuiteSha !== suiteSha) drifted.push('suite_sha256');
  if (drifted.length > 0) {
    decline(
      ['EVAL_CONTENT_MISMATCH'],
      'Refused to stamp SKILL.md because target differs from evaluated run snapshot (' + drifted.join(', ') + ').',
    );
  }
  return {
    evalData: {
      score,
      panel,
      date: formatUtcDate(nowUtc),
      pass,
      skill_sha256: skillSha,
      closure_sha256: closure.digest,
      suite_sha256: suiteSha,
      run_id: runId,
      source: 'gskills-eval',
    },
    stampFile,
    passThreshold,
  };
}

function isWithinDir(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function mapProvenanceError(err) {
  if (err instanceof GskillsError) return err;
  if (err instanceof ProvenanceError && CODES[err.code]) {
    return new GskillsError(err.code, err.message, {
      fix: err.fix,
      context: err.context,
      side: err.side,
      exit: err.exit,
      cause: err.cause,
    });
  }
  return new GskillsError('GSKILLS_STAMP_UNEXPECTED', 'gskills mine stamp hit an unexpected error.', {
    cause: err,
    fix: 'Inspect the trace file and verify SKILL.md, then retry gskills mine stamp.',
  });
}

function stampCommand(rest, { paths, env, state, json, log, say, onStampResult = null }) {
  try {
    if (!rest.length || rest.includes('--help') || rest.includes('-h')) {
      log(STAMP_HELP);
      return 0;
    }
    let target = null;
    let model;
    let updatedAt;
    let whenToUse;
    const useWhen = [];
    const doNotUseWhen = [];
    let evalJsonPath = null;
    let evalRunDir = null;
    let dryRun = false;

    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      const nextVal = (flag) => {
        if (i + 1 >= rest.length) throw new GskillsError('GSKILLS_USAGE', flag + ' needs a value.', { fix: 'gskills mine stamp --help' });
        return rest[++i];
      };
      if (a === '--allow-locked') {
        throw new GskillsError(
          'GSKILLS_STAMP_LOCKED_UPSTREAM',
          'Upstream-locked GBrain skills cannot be bypassed with --allow-locked.',
          { fix: 'Stamp provenance upstream in garrytan/gbrain and pull via a gskills.json floor bump.' },
        );
      } else if (a === '--dry-run') dryRun = true;
      else if (a === '--json') continue;
      else if (a === '--model') model = nextVal('--model');
      else if (a.startsWith('--model=')) model = a.slice('--model='.length);
      else if (a === '--date') updatedAt = nextVal('--date');
      else if (a.startsWith('--date=')) updatedAt = a.slice('--date='.length);
      else if (a === '--when-to-use') whenToUse = nextVal('--when-to-use');
      else if (a.startsWith('--when-to-use=')) whenToUse = a.slice('--when-to-use='.length);
      else if (a === '--use-when') useWhen.push(nextVal('--use-when'));
      else if (a.startsWith('--use-when=')) useWhen.push(a.slice('--use-when='.length));
      else if (a === '--do-not-use-when') doNotUseWhen.push(nextVal('--do-not-use-when'));
      else if (a.startsWith('--do-not-use-when=')) doNotUseWhen.push(a.slice('--do-not-use-when='.length));
      else if (a === '--eval-json') evalJsonPath = nextVal('--eval-json');
      else if (a.startsWith('--eval-json=')) evalJsonPath = a.slice('--eval-json='.length);
      else if (a === '--eval-run') evalRunDir = nextVal('--eval-run');
      else if (a.startsWith('--eval-run=')) evalRunDir = a.slice('--eval-run='.length);
      else if (a.startsWith('-')) throw new GskillsError('GSKILLS_USAGE', 'Unknown gskills mine stamp option: ' + a + '.', { fix: 'gskills mine stamp --help' });
      else if (target === null) target = a;
      else throw new GskillsError('GSKILLS_USAGE', 'gskills mine stamp takes one skill or folder, got extra argument: ' + a + '.', { fix: 'gskills mine stamp --help' });
    }

    if (!target) {
      throw new GskillsError('GSKILLS_USAGE', 'gskills mine stamp requires a skill name or folder path.', { fix: 'gskills mine stamp <skill | folder> --model <provider/model>' });
    }
    if (evalJsonPath && evalRunDir) {
      throw new GskillsError('GSKILLS_USAGE', 'Cannot combine --eval-json and --eval-run in the same call.', { fix: 'Pass either --eval-json <file> or --eval-run <dir>.' });
    }
    const hasAnyField = model !== undefined || updatedAt !== undefined || whenToUse !== undefined || useWhen.length > 0 || doNotUseWhen.length > 0 || evalJsonPath !== null || evalRunDir !== null;

    // Resolve skill directory without touching $HOME outside paths(env).
    const looksPath = target === '.' || target === '..' || target.startsWith('./') || target.startsWith('../') || target.startsWith('/') || target.startsWith('~/') || target.includes('/');
    let skillDir;
    if (looksPath) {
      const expanded = target.startsWith('~/') ? path.join(paths.home, target.slice(2)) : target;
      skillDir = path.resolve(expanded);
    } else {
      const inStore = path.join(paths.skills, target);
      if (fs.lstatSync(inStore, { throwIfNoEntry: false })) skillDir = inStore;
      else if (fs.lstatSync(path.resolve(target), { throwIfNoEntry: false })) skillDir = path.resolve(target);
      else throw new GskillsError('GSKILLS_USAGE', 'Skill or folder not found: ' + target + '.', { fix: 'Pass an installed skill name in ' + paths.skills + ' or an explicit folder path.' });
    }

    if (!hasAnyField) {
      // Allow flagless normalization when SKILL.md holds a normalizable use_when shorthand
      // (matching mine lint's "Run gskills mine stamp <skill>" fix hint).
      const mdRead = safeReadRegularFile(path.join(skillDir, 'SKILL.md'), { maxBytes: 65536 });
      const fm = mdRead.ok ? readFrontmatter(mdRead.buffer.toString('utf8')) : null;
      const normUseWhen = fm && !fm.problems.length && Object.hasOwn(fm.data, 'use_when') && !Object.hasOwn(fm.data, 'when_to_use')
        ? normalizeUseWhenShorthand(fm.data.use_when)
        : null;
      const canNormalizeUseWhen = Boolean(normUseWhen && normUseWhen.length <= 512 && !hasUnsafeBoundaryChars(normUseWhen));
      if (!canNormalizeUseWhen) {
        throw new GskillsError('GSKILLS_USAGE', 'gskills mine stamp needs at least one field to stamp (--model, --date, --when-to-use, --use-when, --do-not-use-when, --eval-json, or --eval-run).', { fix: 'gskills mine stamp --help' });
      }
    }

    const nowUtc = Date.now();
    const effectiveSlug = path.basename(skillDir);
    let evalData;
    let evalImportMode = false;
    let evalRunStampFile = null;

    if (evalJsonPath) {
      const absEval = path.resolve(evalJsonPath);
      const est = fs.lstatSync(absEval, { throwIfNoEntry: false });
      if (!est || !est.isFile() || est.isSymbolicLink()) {
        throw new GskillsError('GSKILLS_STAMP_INVALID', '--eval-json must point to a regular non-symlink JSON file: ' + absEval, { fix: 'Provide a valid JSON file produced by a cross-modal or external evaluation.' });
      }
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(absEval, 'utf8'));
      } catch (e) {
        throw new GskillsError('GSKILLS_STAMP_INVALID', '--eval-json is not valid JSON: ' + (e?.message ?? String(e)), { fix: 'Fix JSON syntax in ' + absEval });
      }
      evalData = (parsed && typeof parsed === 'object' && parsed.eval && typeof parsed.eval === 'object') ? parsed.eval : parsed;
      evalImportMode = true;
    }

    const inManagedStore = isWithinDir(paths.skills, skillDir);
    const repoSkillsDir = path.resolve(import.meta.dirname, '..', '..', 'skills');
    const hasRepoSkills = fs.existsSync(repoSkillsDir);
    const repoRootBase = hasRepoSkills ? path.dirname(repoSkillsDir) : null;
    const skillsRoots = [
      path.dirname(skillDir),
      paths.skills,
      state?.skills_dir,
      hasRepoSkills ? repoSkillsDir : null,
    ].filter(Boolean);
    const trustedBases = [paths.gskills, paths.home, repoRootBase].filter(Boolean);

    const lockedMatch = detectLockedUpstreamSkill(skillDir, [looksPath ? effectiveSlug : target, effectiveSlug]);
    if (lockedMatch) {
      throw new GskillsError(
        'GSKILLS_STAMP_LOCKED_UPSTREAM',
        'Refused to stamp upstream-locked GBrain skill: ' + lockedMatch + '.',
        { fix: 'Stamp provenance upstream in garrytan/gbrain and pull via a gskills.json floor bump.' },
      );
    }

    if (evalRunDir) {
      const verified = readVerifiedEvalRun(evalRunDir, skillDir, effectiveSlug, nowUtc, { dryRun, skillsRoots, trustedBases });
      evalData = verified.evalData;
      evalImportMode = false;
      evalRunStampFile = verified.stampFile;
    }
    const result = stampSkillFrontmatter(skillDir, {
      slug: looksPath ? null : target,
      model,
      updatedAt,
      evalData,
      evalImportMode,
      whenToUse,
      useWhen: useWhen.length ? useWhen : undefined,
      doNotUseWhen: doNotUseWhen.length ? doNotUseWhen : undefined,
      skillsRoots,
      trustedBases,
      nowUtc,
      lockFn: inManagedStore && !dryRun ? () => takeLock(paths) : null,
      stagedPatchDir: paths.stagedStamps,
      dryRun,
    });

    if (evalRunStampFile && !dryRun) {
      writeJson(evalRunStampFile, {
        schema_version: 1,
        run_id: evalData.run_id,
        skill: result.skill,
        stamped: true,
        declined: false,
        eval: evalData,
        skill_md: result.path,
        after_sha256: result.after_sha256,
        recorded_at: new Date(nowUtc).toISOString(),
      });
    }

    if (typeof onStampResult === 'function') onStampResult({ managed_store: inManagedStore, changed: Boolean(result.changed) && !dryRun });
    const summary = (dryRun ? 'Dry run: would stamp ' : 'Stamped ') + result.skill + ' (' + result.path + '): ' + Object.keys(result.stamped).join(', ') + '.';
    return say({ ...result, managed_store: inManagedStore }, [summary]);
  } catch (err) {
    throw mapProvenanceError(err);
  }
}

export function mineCommand(args, { paths, env, state, stateError = null, json, log, levels = null, terminal = { isTTY: isTTY(), ask }, fetchImpl, sleep, beforeFetch, onStampResult = null }) {
  const [sub, ...rest] = args;
  const say = (obj, lines) => { if (json) log(JSON.stringify({ ...obj, command: 'mine ' + sub })); else for (const l of lines) log(l); return 0; };
  if (!sub || sub === 'help' || sub === '--help') { log(HELP); return 0; }
  const openclawLocalOnlyAdd = sub === 'add' && rest.includes('--local-only');
  const standaloneOpenclawAdd = sub === 'add' && usesLocalResolver(state) && !state?.harnesses?.openclaw?.resolver_only && Boolean(state?.harnesses?.openclaw?.standalone_workspace);
  if (state?.harnesses?.openclaw && OPENCLAW_REFUSED.has(sub) && !standaloneOpenclawAdd && !openclawLocalOnlyAdd) {
    refuseOpenclawUnsupported(sub, rest);
  }
  // Decision 2L: if a put-back script was stopped hard, surface pending recovery
  // on any next gskills command (stderr for non-status/save/recover commands so
  // stdout formatting stays clean).
  if (state?.harnesses?.openclaw && !json && sub !== 'status' && sub !== 'save' && sub !== 'lint' && !(sub === 'host' && rest[0] === 'recover')) {
    const pendingOps = inspectPendingHostRestoreOps(paths, { includePaths: false, env });
    if (pendingOps.length) {
      for (const l of formatPendingRestoreLines(pendingOps, { indent: '' })) process.stderr.write(l + '\n');
    }
  }
  if (sub === 'lint') {
    return lintCommand(rest, { paths, state, stateError, json, log, levels, discoverTargets: () => discoverMineLintTargets(paths, env, state) });
  }
  if (sub === 'stamp') {
    return stampCommand(rest, { paths, env, state, json, log, say, onStampResult });
  }
  const usage = () => new GskillsError('GSKILLS_USAGE', 'gskills mine ' + sub + ' does not take ' + rest.join(' ') + '.', { fix: 'gskills mine help' });
  const extra = (n) => { if (rest.length > n || rest.some((a) => a.startsWith('-'))) throw usage(); };
  if (sub === 'status') {
    extra(0);
    const m = status(paths, env, state);
    const lines = [statusLine(m)];
    if (m.head?.state === 'detached' || m.head?.state === 'merge') lines.push('  Saves are stopped: ' + m.repository + (m.head.state === 'detached' ? ' is not on its branch main.' : ' has an unfinished merge.') + ' gskills mine save says how to fix it.');
    for (const s of m.skills) {
      const when = s.saved_at ? ' (saved ' + s.saved_at.replace('T', ' ').slice(0, 16) + ', ' + s.commit.slice(0, 12) + ')' : '';
      const exp = s.export === 'excluded' ? ' [sync excluded]' : '';
      const base = s.base_unknown ? ' gskills does not know which of its versions your edit started from.' : '';
      if (s.state === 'saved') lines.push('  ' + s.name + ': saved' + when + exp + base);
      else if (s.state === 'unsaved') lines.push('  ' + s.name + ': changed since the last save' + when + exp + (s.changed_in?.includes('claude-code') ? ', in ' + COPY['claude-code'] : '') + '. Save it with: gskills mine save ' + s.name + base);
      else if (s.state === 'local') lines.push('  ' + s.name + ': kept local at ' + s.local.ref + ' (never pushed or proposed)' + (s.findings?.length ? ', because of ' + s.findings.map((f) => where(f)).join(', ') : ' (local-only)') + '.');
      else if (s.state === 'flagged') lines.push('  ' + s.name + ': held back from the repository, because of ' + s.findings.map((f) => where(f)).join(', ') + '. ' + FIX[s.code](s.name));
      else if (s.state === 'hand-edited') lines.push('  ' + s.name + ': not saved, because its folder in ' + m.repository + ' was changed by hand. ' + FIX[s.code](s.name, paths));
      else if (s.state === 'copies-differ') lines.push('  ' + s.name + ': not saved, because you edited it differently in ' + Object.entries(s.copies).map(([k, d]) => COPY[k] + ' (' + d + ')').join(' and ') + '. ' + FIX[s.code](s.name));
      else lines.push('  ' + s.name + ': not kept, because ' + s.reasons.join('; ') + '. ' + FIX[s.code](s.name));
      if (s.pending_merge) lines.push('    ' + pendingLine(s.name, s.pending_merge));
    }
    for (const s of m.tracked_sources ?? []) {
      if (s.kind === 'linked') {
        lines.push('  ' + s.source_id + ' (linked, ' + (s.load ? 'loaded' : 'read-only') + ', ' + s.export + (s.export_repo_id ? ' for ' + s.export_repo_id : '') + '): ' + (s.path ?? s.name) + ' [' + s.state + '; skills: ' + (s.skills.join(', ') || 'none') + ']' + (s.mapped_harness_links?.length ? ' (mapped from ' + s.mapped_harness_links.join(', ') + ')' : ''));
        continue;
      }
      const when = s.saved_at && s.commit ? ' (saved ' + s.saved_at.replace('T', ' ').slice(0, 16) + ', ' + s.commit.slice(0, 12) + ')' : '';
      const exp = s.export + (s.export_repo_id ? ' for ' + s.export_repo_id : '');
      const loc = s.path ? ' at ' + s.path : '';
      if (s.state === 'saved') lines.push('  ' + s.skill + ' (' + s.source_id + ', tracked ' + s.harness + ', history only, ' + exp + '): saved' + when + loc);
      else if (s.state === 'unsaved') lines.push('  ' + s.skill + ' (' + s.source_id + ', tracked ' + s.harness + ', history only, ' + exp + '): changed since the last save' + when + loc + '. Save it with: gskills mine save ' + s.source_id);
      else if (s.state === 'flagged') lines.push('  ' + s.skill + ' (' + s.source_id + ', tracked ' + s.harness + '): held back from history, because of ' + s.findings.map((f) => where(f)).join(', ') + '. ' + FIX[s.code](s.source_id));
      else if (s.state === 'untracked') lines.push('  ' + s.skill + ' (' + s.source_id + ', tracked ' + s.harness + '): ' + (s.promoted_to ? 'promoted to installed skill ' + s.promoted_to : 'untracked') + loc);
      else if (s.state === 'missing') lines.push('  ' + s.skill + ' (' + s.source_id + ', tracked ' + s.harness + '): folder missing on disk' + when + loc + '. Restore with: gskills mine restore ' + s.source_id + ' <version>');
      else if (s.state === 'hand-edited') lines.push('  ' + s.skill + ' (' + s.source_id + ', tracked ' + s.harness + '): not saved, because tracked/' + s.source_id + ' in ' + m.repository + ' was changed by hand. ' + FIX[s.code](s.source_id, paths));
      else lines.push('  ' + s.skill + ' (' + s.source_id + ', tracked ' + s.harness + '): not kept, because ' + (s.reasons ?? []).join('; ') + '.');
    }
    for (const f of m.skipped_folders ?? []) lines.push('  Skipped harness folder (not tracked): ' + f.path + ' (' + f.detail + ')');
    if (m.tracking && (m.tracking.last_completed_walk || m.tracking.walk_in_progress || m.tracking.save_log?.supported !== null)) {
      const walkPart = m.tracking.walk_in_progress
        ? 'in progress (paused at ' + (m.tracking.resume_after ?? 'start') + '; last completed ' + (m.tracking.last_completed_walk ?? 'never') + ')'
        : 'last completed ' + (m.tracking.last_completed_walk ?? 'never');
      const logPart = m.tracking.save_log?.supported === true
        ? '; GBrain save-log cursor: ' + (m.tracking.save_log.cursor ?? 'none') + (m.tracking.save_log.gap ? ' (gap)' : '')
        : m.tracking.save_log?.supported === false
          ? '; GBrain save-log: unavailable (bounded walk covers all harness folders)'
          : '';
      lines.push('  Harness walk: ' + walkPart + logPart);
    }
    if (m.openclaw && m.host) {
      const h = m.host;
      if (m.autosave === 'off') lines.push('  Automatic saves: off (gskills mine on resumes them).');
      if (h.host_off) lines.push('  Host capture: off in this home (gskills mine host on resumes it).');
      if (h.env_off) lines.push('  Host capture: off in this shell (GSKILLS_MINE_HOST=off).');
      if (h.last_scheduled_success_at) lines.push('  Last successful scheduled save: ' + h.last_scheduled_success_at + '.');
      else lines.push('  Periodic saves: none recorded (print a crontab or systemd line with: gskills mine host schedule).');
      if (h.launcher?.kind === 'rollback-stub') lines.push('  Scheduled launcher: stopped after rollback (GSKILLS_MINE_HOST_ROLLED_BACK). Upgrade to resume, or remove the scheduled entry.');
      if (h.stale) lines.push('  Host roots stale (' + h.stale.code + '): ' + (h.stale.reasons ?? []).join('; ') + '. Refresh with: gskills mine host refresh');
      if (h.roots?.length) {
        lines.push('  Host roots (' + h.roots.length + '; run gskills mine host roots for real paths):');
        for (const r of h.roots) {
          const flags = [
            r.kind,
            r.exists ? 'exists' : 'absent',
            r.in_git_repo ? 'in git repo' : null,
            r.quarantined ? 'quarantined: ' + r.quarantine_reason : null,
            r.skipped ? 'skipped' : null,
          ].filter(Boolean).join(', ');
          lines.push('    ' + r.label + ' (' + flags + ')');
        }
      }
      const heldEntries = Object.entries(h.held_privacy ?? {});
      for (const [k, info] of heldEntries) {
        lines.push('  Held back for a personal detail (never copied anywhere): ' + k + ' — ' + (info.findings ?? []).map((f) => where(f)).join(', '));
      }
      for (const [k, info] of Object.entries(h.kept_local_privacy ?? {})) {
        lines.push('  Kept local with a personal detail (never exported automatically): ' + k + ' — ' + (info.findings ?? []).map((f) => where(f)).join(', '));
      }
      for (const [k, info] of Object.entries(h.skipped_skills ?? {})) {
        lines.push('  Left out (' + info.code + '): ' + k + (info.detail ? ' — ' + info.detail : ''));
      }
      for (const [k, info] of Object.entries(h.changing ?? {})) {
        lines.push('  Skipped while changing (' + info.count + 'x' + (info.escalated ? ', escalated' : '') + '): ' + k);
      }
      const depEntries = Object.entries(h.dependency_dirs ?? {});
      if (depEntries.length) {
        const depTotal = depEntries.reduce((acc, [, list]) => acc + (Array.isArray(list) ? list.length : 0), 0);
        lines.push('  Dependency/cache folders left out across ' + depEntries.length + ' skill' + (depEntries.length === 1 ? '' : 's') + ': ' + depTotal + ' folder' + (depTotal === 1 ? '' : 's') + '.');
      }
      if (h.keep_local?.length) lines.push('  Kept local on this host (never exported automatically): ' + h.keep_local.join(', ') + ' (gskills mine unkeep <path>).');
      if (h.pending_restores?.length) lines.push(...formatPendingRestoreLines(h.pending_restores));
      if (h.skips?.roots?.length) lines.push('  Operator-skipped roots: ' + h.skips.roots.join(', ') + ' (gskills mine host unskip <label>).');
      if (h.skips?.skills?.length) lines.push('  Operator-skipped skills: ' + h.skips.skills.join(', ') + ' (gskills mine host unskip <path>).');
      if (h.unresolved_extra_dirs?.length) {
        lines.push('  Unresolved relative skills.load.extraDirs entries: ' + h.unresolved_extra_dirs.length + ' (write them as absolute paths, or run gskills mine host refresh while the gateway is up).');
      }
      for (const s of h.skipped_openclaw ?? []) {
        lines.push('  Skipped OpenClaw-managed (' + s.kind + '): ' + s.name + ' — ' + s.recovery);
      }
    }
    for (const h of m.held) lines.push('  Private copies of ' + h.skill + ' (never in the repository): ' + h.copies.at(-1) + (h.copies.length > 1 ? ' and ' + (h.copies.length - 1) + ' earlier' : ''));
    if (m.kept_by_uninstall.length) lines.push('  Copies an earlier gskills uninstall kept, which gskills does not read: ' + m.kept_by_uninstall.join(', '));
    return say(m, lines);
  }
  if ((sub === 'off' || sub === 'on') && state.harnesses?.openclaw) {
    extra(0);
    checkHostOwnership(paths);
    refuseHostOverlap(paths, env, null, state.harnesses.openclaw);
    let r;
    const unlockInstall = takeInstallLockOrBusy(paths);
    try {
      const unlockMine = takeLock(paths);
      try { r = setAutosave(paths, sub === 'on'); } finally { unlockMine(); }
    } finally { unlockInstall(); }
    const lines = [
      sub === 'on'
        ? 'Automatic saves are on: gskills saves before installs, upgrades, set/level changes, rollbacks, and scheduled runs.'
        : 'Automatic saves are off: gskills stops every automatic and scheduled save before scanning anything. gskills mine on turns them back on (gskills mine host off stops host capture only).',
    ];
    return say(r, lines);
  }
  if (sub === 'host') return hostCommand(rest, { paths, env, state, json, log });
  if (sub === 'save') {
    let from = null;
    let quiet = false;
    let scheduled = false;
    let intervalMinutes = null;
    const names = [];
    const onOpenclaw = Boolean(state.harnesses?.openclaw);
    const validFrom = (v) => v === 'claude-code' || v === 'codex' || (onOpenclaw && v === 'openclaw');
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--from' && validFrom(rest[i + 1])) {
        const rawFrom = rest[++i];
        from = rawFrom === 'openclaw' ? 'codex' : rawFrom;
      }
      else if (rest[i] === '--quiet' || rest[i] === '-q') quiet = true;
      else if (rest[i] === '--scheduled') scheduled = true;
      else if (rest[i] === '--interval' && rest[i + 1] !== undefined) {
        const parsed = Number(rest[++i]);
        if (!Number.isInteger(parsed) || parsed < 1) throw new GskillsError('GSKILLS_USAGE', '--interval takes a positive integer number of minutes.', { fix: 'gskills mine save --quiet --scheduled --interval 30' });
        intervalMinutes = parsed;
      }
      else if (rest[i].startsWith('-')) throw usage();
      else names.push(rest[i]);
    }
    if (from && names.length !== 1) throw new GskillsError('GSKILLS_USAGE', '--from keeps one copy of one skill.', { fix: 'gskills mine save <skill> --from claude-code   (or --from codex)' });
    const ocSetup = onOpenclaw ? state.harnesses.openclaw : null;
    const skipMineOff = () => {
      if (json) log(JSON.stringify({ schema: SCHEMA, command: 'mine save', openclaw: true, scheduled: true, capture_only: true, skipped: 'mine_off' }));
      else if (!quiet) log('Automatic saves are off (gskills mine off). Nothing was scanned or saved.');
      return 0;
    };
    if (onOpenclaw) {
      checkHostOwnership(paths);
      refuseHostOverlap(paths, env, null, ocSetup);
      if (scheduled && !autosaveOn(paths)) return skipMineOff();
      // Check setupMismatch against BOTH ocSetup and host-roots.json BEFORE
      // taking the install lock or running personal save() (strict side: 'none').
      if (!names.length && !from && hasHostSetupMismatch(paths, env, ocSetup)) {
        const mismatchRes = saveHost(paths, env, { expectedSetup: ocSetup, scheduled, intervalMinutes });
        const emptyR = { schema: SCHEMA, repository: paths.mine, created: false, saved: [], tracked_saved: [], skipped_folders: [], mapped_links: [], held: [], refused: [], unchanged: [], caught_up: [], pending: [] };
        const combined = { ...emptyR, openclaw: true, ...(scheduled ? { scheduled: true, capture_only: true } : {}), host: mismatchRes };
        if (json) log(JSON.stringify({ ...combined, command: 'mine save' }));
        else if (!quiet) {
          log(formatHostCaptureSummary(mismatchRes));
          log('Host capture status: ' + mismatchRes.code + ' (exit ' + mismatchRes.exit_code + ').');
        }
        return mismatchRes.exit_code;
      }
    }
    let unlock;
    try {
      unlock = takeInstallLock(paths);
    } catch (e) {
      if (e instanceof GskillsError && e.code === 'GSKILLS_USAGE') {
        if (onOpenclaw && quiet && !json) {
          const busyCheck = isBusyQuietSilent(paths, { intervalMinutes, env });
          if (busyCheck.silent) return CODES.GSKILLS_MINE_BUSY.quiet_exit ?? CODES.GSKILLS_MINE_BUSY.exit;
        }
        throw new GskillsError('GSKILLS_MINE_BUSY', e.message, {
          fix: e.fix,
          recovery: 'Nothing was changed; the last successful save stands.',
        });
      }
      throw e;
    }
    // Checked again under the lock gskills mine off takes, so a scheduled run
    // that started before it answered saves nothing after it.
    if (onOpenclaw && scheduled && !autosaveOn(paths)) {
      unlock();
      return skipMineOff();
    }
    let r;
    let hostRes = null;
    let hostSkippedReason = null;
    let stage0Thrown = null;
    let journalBlocked = null;
    const readOpenclawJournalBlock = () => {
      try {
        const st = fs.lstatSync(paths.journal, { throwIfNoEntry: false });
        if (!st) return null;
        if (!st.isFile()) {
          return {
            code: 'GSKILLS_PARTIAL_INSTALL',
            message: 'The install journal ' + paths.journal + ' is not a regular file, so installed skills were not saved as your edits.',
            fix: 'Inspect ' + paths.journal + ' and finish or roll back any interrupted install',
          };
        }
        const j = readJson(paths.journal, null);
        if (j && typeof j === 'object' && !Array.isArray(j) && (j.status === 'complete' || j.status === 'rolled_back')) {
          return null;
        }
        if (j && typeof j === 'object' && (j.status === 'running' || j.status === 'failed')) {
          return {
            code: 'GSKILLS_PARTIAL_INSTALL',
            message: 'Install ' + (j.id ?? 'unknown') + ' stopped part way, so installed skills in ' + paths.skills + ' were not saved as your edits.',
            fix: 'Run "install.mjs --resume" from your gskills checkout or "gskills rollback"',
          };
        }
        return {
          code: 'GSKILLS_PARTIAL_INSTALL',
          message: 'The install journal ' + paths.journal + ' is incomplete or unreadable, so installed skills were not saved as your edits.',
          fix: 'Inspect ' + paths.journal + ' and finish or roll back any interrupted install',
        };
      } catch (e) {
        return {
          code: 'GSKILLS_PARTIAL_INSTALL',
          message: 'The install journal ' + paths.journal + ' could not be read (' + (e.code ?? e.message) + '), so installed skills were not saved as your edits.',
          fix: 'Inspect ' + paths.journal + ' and finish or roll back any interrupted install',
        };
      }
    };
    try {
      if (onOpenclaw && !names.length && !from) {
        r = { schema: SCHEMA, repository: paths.mine, created: false, saved: [], tracked_saved: [], skipped_folders: [], mapped_links: [], held: [], refused: [], unchanged: [], caught_up: [], pending: [] };
        journalBlocked = readOpenclawJournalBlock();
        if (!journalBlocked) {
          try {
            const emptyRecs = { schema: SCHEMA, skills: {}, sources: {} };
            const hasStage0Branch = readGitRefDirect(paths.mine, BRANCH) !== null;
            const hasStage0 = hasStage0Branch || candidates(paths, state, emptyRecs).length > 0;
            if (hasStage0) {
              r = save(paths, env, state, names, { from, includeTracked: false });
            }
          } catch (e) {
            stage0Thrown = e;
          }
        }
        if (!hostCaptureOn(paths, env)) {
          hostSkippedReason = hostCaptureEnvOff(env) ? 'env_off' : 'host_off';
        } else {
          hostRes = saveHost(paths, env, { expectedSetup: ocSetup, scheduled, intervalMinutes, recordSuccess: false });
          if (hostRes.exit_code === 0 && r.held.length === 0 && r.refused.length === 0 && !stage0Thrown && !journalBlocked) {
            recordHostSaveSuccess(paths, { scheduled, intervalMinutes });
          }
        }
      } else {
        if (onOpenclaw) {
          const jb = readOpenclawJournalBlock();
          if (jb) throw new GskillsError(jb.code, jb.message, { fix: jb.fix, side: 'none' });
        }
        r = save(paths, env, state, names, { from, includeTracked: !onOpenclaw });
      }
    } finally { unlock(); }
    const buildStage0Error = (left) => (
      stage0Thrown
        ? { code: stage0Thrown.code ?? 'GSKILLS_MINE_COMMIT_FAILED', message: stage0Thrown.message, fix: stage0Thrown.fix ?? null }
        : journalBlocked
          ? journalBlocked
          : left.length
            ? { code: left[0].code, fix: FIX[left[0].code](left[0].source_id ?? left[0].skill, paths) }
            : null
    );
    if (onOpenclaw && hostSkippedReason) {
      const left = [...r.held, ...r.refused];
      const stage0Error = buildStage0Error(left);
      const combined = { ...r, openclaw: true, host: { skipped: hostSkippedReason, exit_code: 0 }, ...(stage0Error ? { stage0_error: stage0Error } : {}) };
      if (json) log(JSON.stringify({ ...combined, command: 'mine save' }));
      else if (!quiet) {
        for (const s of r.saved) log('Saved ' + s.skill + ' as ' + s.commit.slice(0, 12) + '.');
        if (stage0Thrown || journalBlocked) log('Installed skills were not saved (' + stage0Error.code + '): ' + stage0Error.message);
        log(hostSkippedReason === 'env_off'
          ? 'Host capture is off in this shell (GSKILLS_MINE_HOST=off). Unset it to capture OpenClaw host skills.'
          : 'Host capture is off (gskills mine host on resumes it).');
      }
      if (stage0Thrown) throw stage0Thrown;
      if (journalBlocked) throw new GskillsError(journalBlocked.code, journalBlocked.message, { fix: journalBlocked.fix, side: 'none' });
      if (!left.length) return 0;
      const firstTarget = left[0].source_id ?? left[0].skill;
      throw new GskillsError(left[0].code, left.length + ' skill' + (left.length > 1 ? 's were' : ' was') + ' not saved: ' + left.map((s) => s.skill + ' (' + s.code + ')').join(', ') + '.', { fix: FIX[left[0].code](firstTarget, paths), recovery: 'Nothing of these went into the repository, and your skills load as they are.' });
    }
    if (onOpenclaw && hostRes) {
      const pendingRestores = inspectPendingHostRestoreOps(paths, { includePaths: false, env });
      const hostWithPending = pendingRestores.length ? { ...hostRes, pending_restores: pendingRestores } : hostRes;
      const left = [...r.held, ...r.refused];
      const stage0Error = buildStage0Error(left);
      const combined = { ...r, openclaw: true, ...(scheduled ? { scheduled: true, capture_only: true } : {}), host: hostWithPending, ...(stage0Error ? { stage0_error: stage0Error } : {}) };
      const lines = [];
      if (!quiet) {
        if (r.created || hostRes.repo_created) lines.push('Made the repository of your own skills at ' + r.repository + '.');
        for (const s of r.saved) lines.push('Saved ' + s.skill + ' as ' + s.commit.slice(0, 12) + '.');
        for (const s of r.held) lines.push('Held back ' + s.skill + ' (' + s.code + ').');
        for (const s of r.refused) lines.push('Not saved ' + s.skill + ' (' + s.code + '): ' + (s.reasons ?? []).join('; ') + '.');
        if (stage0Thrown || journalBlocked) lines.push('Installed skills were not saved (' + stage0Error.code + '): ' + stage0Error.message);
        lines.push(formatHostCaptureSummary(hostRes));
        if (hostRes.code) lines.push('Host capture status: ' + hostRes.code + ' (exit ' + hostRes.exit_code + ').');
        if (pendingRestores.length) lines.push(...formatPendingRestoreLines(pendingRestores, { indent: '' }));
      }
      if (json) log(JSON.stringify({ ...combined, command: 'mine save' }));
      else for (const l of lines) log(l);
      if (hostRes.exit_code !== 0) {
        if (stage0Error && !json) {
          process.stderr.write((stage0Thrown || journalBlocked
            ? 'Installed skills were not saved (' + stage0Error.code + '): ' + stage0Error.message + (stage0Error.fix ? ' Fix: ' + stage0Error.fix : '')
            : left.length + ' installed skill' + (left.length > 1 ? 's were' : ' was') + ' not saved (' + stage0Error.code + '). Fix: ' + stage0Error.fix) + '\n');
        }
        return hostRes.exit_code;
      }
      if (stage0Thrown) throw stage0Thrown;
      if (journalBlocked) throw new GskillsError(journalBlocked.code, journalBlocked.message, { fix: journalBlocked.fix, side: hostRes.saved.length ? 'partial' : 'none' });
      if (!left.length) return 0;
      const firstTarget = left[0].source_id ?? left[0].skill;
      throw new GskillsError(left[0].code, left.length + ' skill' + (left.length > 1 ? 's were' : ' was') + ' not saved: ' + left.map((s) => s.skill + ' (' + s.code + ')').join(', ') + '.', { fix: FIX[left[0].code](firstTarget, paths), recovery: 'Nothing of these went into the repository, and your skills load as they are.' });
    }
    const lines = [];
    if (r.created) lines.push('Made the repository of your own skills at ' + r.repository + '. gskills mine log lists every version and gskills mine diff <skill> shows what changed.');
    for (const s of r.saved) lines.push('Saved ' + s.skill + ' as ' + s.commit.slice(0, 12) + (s.from === 'claude-code' ? ' from ' + COPY['claude-code'] : '') + (s.changed.length ? ': ' + s.changed.slice(0, 5).join(', ') + (s.changed.length > 5 ? ' and ' + (s.changed.length - 5) + ' more' : '') : '') + (s.refreshed.length ? '. ' + s.refreshed.map((k) => COPY[k]).join(' and ').replace(/^t/, 'T') + ' now has it too.' : ''));
    for (const s of r.tracked_saved ?? []) lines.push((s.is_new ? 'Tracked ' : 'Saved tracked ') + s.skill + ' (' + s.source_id + ', ' + s.harness + ') as ' + s.commit.slice(0, 12) + ' (history only; still loaded from ' + s.path + ').');
    for (const s of r.held) {
      if (s.copies) lines.push('Held back ' + s.skill + ': you edited it differently in ' + Object.values(s.copies).map((c) => c.folder).join(' and ') + ', so neither was saved. A private copy of each is in ' + Object.values(s.copies).map((c) => c.copy).join(' and ') + '.');
      else lines.push('Held back ' + s.skill + (s.source_id ? ' (' + s.source_id + ')' : '') + ': ' + s.findings.map((f) => where(f)).join(', ') + '. Nothing of it went into the repository; a private copy is in ' + s.copy + '.');
    }
    for (const s of r.refused) {
      const hint = s.tracked && s.code === 'GSKILLS_MINE_ADMISSION' && !names.length && s.source_id
        ? ' (auto-tracked harness folder; gskills mine untrack ' + s.source_id + ' stops checking it)'
        : '';
      lines.push('Not saved ' + s.skill + (s.source_id ? ' (' + s.source_id + ')' : '') + ': ' + s.reasons.join('; ') + '.' + hint);
    }
    for (const f of r.skipped_folders ?? []) lines.push('Skipped harness folder (not tracked): ' + f.path + ' (' + f.detail + ').');
    if (!r.saved.length && !(r.tracked_saved?.length) && !r.held.length && !r.refused.length) lines.push('Nothing to save: ' + (r.unchanged.length ? r.unchanged.join(', ') + ' ' + (r.unchanged.length > 1 ? 'are' : 'is') + ' already saved.' : 'every skill of your own is saved.'));
    if (r.working_folder?.startsWith('not')) lines.push('The folder ' + r.repository + ' was ' + r.working_folder + '; the saved versions are in its history all the same.');
    if (json) log(JSON.stringify({ ...r, command: 'mine save' }));
    else if (!quiet) for (const l of lines) log(l);
    const left = [
      ...r.held,
      ...r.refused.filter((s) => !s.tracked || names.length > 0 || s.code !== 'GSKILLS_MINE_ADMISSION' || s.registered),
    ];
    if (!left.length) return 0;
    const firstTarget = left[0].source_id ?? left[0].skill;
    throw new GskillsError(left[0].code, left.length + ' skill' + (left.length > 1 ? 's were' : ' was') + ' not saved: ' + left.map((s) => s.skill + (s.source_id ? ' (' + s.source_id + ')' : '') + ' (' + s.code + ')').join(', ') + '.', { fix: FIX[left[0].code](firstTarget, paths), recovery: (r.saved.length || r.tracked_saved?.length ? 'The other skills were saved. ' : '') + 'Nothing of these went into the repository, and your skills load as they are.' });
  }
  if (sub === 'log') {
    let source = null;
    const pos = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--source' && rest[i + 1] !== undefined) source = rest[++i];
      else if (rest[i].startsWith('-')) throw usage();
      else pos.push(rest[i]);
    }
    if (pos.length > 1) throw usage();
    const target = pos[0];
    const v = versions(paths, env, target, { source });
    const fmt = (x) => {
      const base = x.commit.slice(0, 12) + '  ' + x.date.replace('T', ' ').slice(0, 19) + '  ';
      if (x.source === 'host') {
        if (target && x.files?.length) {
          return base + x.skill + '  (' + x.files.map((f) => f.status + ' ' + f.path).join(', ') + ')';
        }
        if (x.skills?.length) {
          return base + 'host: ' + x.skills.slice(0, 5).join(', ') + (x.skills.length > 5 ? ' and ' + (x.skills.length - 5) + ' more' : '');
        }
      }
      return base + x.subject;
    };
    const shownLogTarget = target ? (target.startsWith('host/') ? safeHostKey(target) : safeDetail(target)) : null;
    return say({ schema: SCHEMA, ...(source ? { source } : {}), versions: v }, v.length ? v.map(fmt) : ['No saved versions' + (shownLogTarget ? ' of ' + shownLogTarget : source ? ' from ' + source : '') + ' yet.']);
  }
  if (sub === 'diff') {
    extra(2);
    const d = diff(paths, env, state, rest[0], rest[1]);
    return say(d, d.files.length ? [d.patch.trimEnd()] : ['No differences.']);
  }
  if (sub === 'autosave') {
    if (rest.length !== 1 || !['on', 'off'].includes(rest[0])) throw new GskillsError('GSKILLS_USAGE', 'gskills mine autosave takes on or off.', { fix: 'gskills mine autosave on   (or off)' });
    const r = setAutosave(paths, rest[0] === 'on');
    return say(r, [rest[0] === 'on' ? 'Autosave is on: gskills saves your own skills at the start of each Claude Code or Codex session, and before an install, an upgrade or a set change.' : 'Autosave is off: gskills does not save your own skills on its own. gskills mine save still saves when you run it, and gskills mine autosave on turns it back on.']);
  }
  if (sub === 'merge') return mergeCommand(rest, { paths, env, state, say, terminal, fetchImpl, sleep, beforeFetch });
  if (sub === 'undo') {
    const target = rest.length === 1 && !rest[0].startsWith('-') ? rest[0] : null;
    if (target && target.startsWith('host/')) {
      const shown = safeHostKey(target);
      const arg = shellSafeHostKeyArg(target);
      throw new GskillsError('GSKILLS_USAGE', 'gskills mine undo does not overwrite OpenClaw host skills (' + shown + '). Use gskills mine restore to write a restored copy with a checked put-back script and checked undo. Nothing was changed.', {
        fix: 'gskills mine restore ' + arg + ' <version>   (gskills mine log ' + arg + ' lists saved versions)',
      });
    }
    if (state.harnesses?.openclaw) {
      if (target) {
        const bin = which('git', env);
        let g0 = null;
        try { g0 = bin ? openRepo(paths, env, bin) : null; } catch {}
        const resolved = resolveHostWriteTarget(paths, target, { g: g0, includeLive: true });
        const stage0Hit = hasStage0SkillOrHeld(paths, env, target, g0);
        if (stage0Hit && resolved.kind !== 'none') {
          const matches = resolved.kind === 'ambiguous' ? resolved.matches : [resolved.key];
          throw hostTargetAmbiguityError('undo', target, matches, true);
        }
        if (resolved.kind === 'name' || resolved.kind === 'exact') {
          const shown = safeHostKey(resolved.key);
          const arg = shellSafeHostKeyArg(resolved.key);
          throw new GskillsError('GSKILLS_USAGE', 'gskills mine undo does not overwrite OpenClaw host skills (' + shown + '). Use gskills mine restore to write a restored copy with a checked put-back script and checked undo. Nothing was changed.', {
            fix: 'gskills mine restore ' + arg + ' <version>   (gskills mine log ' + arg + ' lists saved versions)',
          });
        }
        if (resolved.kind === 'ambiguous') {
          throw new GskillsError('GSKILLS_USAGE', 'gskills mine undo does not overwrite OpenClaw host skills (matches ' + resolved.matches.map((k) => safeHostKey(k)).join(', ') + '). Use gskills mine restore with the full host/<label>/<path>. Nothing was changed.', {
            fix: 'gskills mine restore ' + shellSafeHostKeyArg(resolved.matches[0]) + ' <version>',
          });
        }
      }
      refuseOpenclawUnsupported('undo', rest);
    }
    return undoCommand(rest, { paths, env, say });
  }
  if (sub === 'restore') {
    if (state.harnesses?.openclaw) {
      if (!rest.length || rest.includes('--write-back') || SOURCE_ID_RE.test(rest[0]) || rest[0].startsWith('skills/')) {
        refuseOpenclawUnsupported('restore', rest);
      }
      if (rest[0].startsWith('host/')) {
        return restoreHostCommand(rest, { paths, env, state, json, log, say });
      }
      if (!rest[0].startsWith('-')) {
        const bin = which('git', env);
        let g0 = null;
        try { g0 = bin ? openRepo(paths, env, bin) : null; } catch {}
        const resolved = resolveHostWriteTarget(paths, rest[0], { g: g0, includeLive: true });
        if (resolved.kind !== 'none') {
          if (hasStage0SkillOrHeld(paths, env, rest[0], g0)) {
            const matches = resolved.kind === 'ambiguous' ? resolved.matches : [resolved.key];
            throw hostTargetAmbiguityError('restore', rest[0], matches, true);
          }
          return restoreHostCommand(rest, { paths, env, state, json, log, say });
        }
      }
      refuseOpenclawUnsupported('restore', rest);
    }
    if (rest[0]?.startsWith('host/')) {
      throw new GskillsError('GSKILLS_USAGE', 'Restoring host/<label>/<path> is for an OpenClaw host install only. Nothing was changed.', {
        fix: 'Run this command in an OpenClaw gskills home, or pass an installed skill name / tracked source id',
      });
    }
    return restoreCommand(rest, { paths, env, say });
  }
  if (sub === 'drop') return dropCommand(rest, { paths, env, say, terminal });
  if (sub === 'add') return addCommand(rest, { paths, env, say });
  if (sub === 'link') return linkCommand(rest, { paths, env, state, say });
  if (sub === 'refresh') return refreshCommand(rest, { paths, env, state, say });
  if (sub === 'untrack' || sub === 'unlink') return untrackCommand(rest, { paths, env, say, alias: sub });
  if (sub === 'sync') return syncCommand(rest, { paths, env, state, say, json, terminal });
  if (sub === 'keep-local') {
    if (state.harnesses?.openclaw) {
      const target = rest.length === 1 && !rest[0].startsWith('-') ? rest[0] : null;
      if (target && !target.startsWith('host/') && !target.startsWith('skills/')) {
        const bin = which('git', env);
        let g0 = null;
        try { g0 = bin ? openRepo(paths, env, bin) : null; } catch {}
        if (hasStage0SkillOrHeld(paths, env, target, g0)) {
          const resolved = resolveHostWriteTarget(paths, target, { g: g0, includeLive: true, includeKeepLocal: true });
          if (resolved.kind !== 'none') {
            const matches = resolved.kind === 'ambiguous' ? resolved.matches : [resolved.key];
            throw hostTargetAmbiguityError('keep-local', target, matches, true);
          }
        }
      }
      return keepLocalHostCommand(rest, { paths, env, state, json, log, say });
    }
    return keepLocalCommand(rest, { paths, env, say });
  }
  if (sub === 'unkeep') {
    if (state.harnesses?.openclaw) return unkeepHostCommand(rest, { paths, env, state, json, log, say });
    throw new GskillsError('GSKILLS_USAGE', 'gskills mine unkeep is for OpenClaw host skills kept local with gskills mine keep-local.', {
      fix: 'Run this command in an OpenClaw gskills home',
    });
  }
  if (sub === 'forget') return forgetCommand(rest, { paths, env, say, json, terminal });
  throw new GskillsError('GSKILLS_USAGE', 'Unknown command "gskills mine ' + sub + '".', { fix: 'gskills mine help' });
}

// Keeps files the person must never lose but that are not a skill of their own,
// such as an edited copy of a followed skill (lib/follow/edits.mjs): one commit
// on a ref of its own under refs/gskills/local/, which nothing pushes. It is
// never on main and never in refs/gskills/records, so it is never synced,
// shared or proposed as the person's own. Returns the ref's commit, which is
// the one already there when it holds these files.
export function saveLocal(paths, env, ref, files, message) {
  if (!/^refs\/gskills\/local\/[a-z0-9_][a-z0-9_/-]{0,200}$/.test(ref) || ref.includes('//') || ref.endsWith('/')) throw new Error('not a local ref: ' + ref);
  const bin = needGit(env);
  const unlock = takeLock(paths);
  try {
    const g = openRepo(paths, env, bin, { save: true }) ?? createRepo(paths, env, bin);
    if (ref.startsWith('refs/gskills/local/followed/')) migrateLocalNamespace(g, { followed: true });
    const tree = writeTree(g, files);
    const parent = g.rev(ref);
    if (parent && g.must(['rev-parse', parent + '^{tree}']).trim() === tree) return { commit: parent, tree, saved: false };
    const commit = g.must(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message]).trim();
    updateRefs(g, [[ref, commit, parent]]);
    return { commit, tree, saved: true };
  } finally { unlock(); }
}

export { autoHealHostRoots };

// Programmatic helper for adopting a discovered skill folder or flat .md file
// strictly as a local-only skill (real depth-1 <slug>/SKILL.md directory, never
// symlinked, never pushed/synced, single-line YAML description normalized).
export function addLocalOnlySkill(paths, env, { sourcePath, as = null, preserveJournal = false, noOpenclawIndex = false } = {}) {
  if (!sourcePath) throw new GskillsError('GSKILLS_USAGE', 'sourcePath is required for addLocalOnlySkill.');
  let captured = null;
  addCommand([sourcePath, ...(as ? ['--as', as] : []), '--local-only'], {
    paths,
    env,
    preserveJournal,
    noOpenclawIndex,
    say: (obj) => { captured = obj; return 0; },
  });
  return captured;
}
