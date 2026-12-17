import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { readGrokConfig } from './grok.mjs';
import { inspectHermesConfig } from '../core/hooks.js';
import { makeRollbackIncompleteError, readJournalTrusted, restoreJournalSnapshot, rollback as rollbackJournal, snapshotJournalFile } from './journal.mjs';
import { openclawConfigPath, openclawStateDir, readExtraDirs } from './openclaw.mjs';
import { hashTree, readJson, sha256, treeDigest, writeFileAtomic, writeJson } from './util.mjs';

export const MIGRATION_SCHEMA = 1;

function safeLstat(p) {
  try { return fs.lstatSync(p); } catch { return null; }
}

function safeStat(p) {
  try { return fs.statSync(p); } catch { return null; }
}

function safeRealpath(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

function isInside(p, dir) {
  return Boolean(p && dir && (p === dir || p.startsWith(dir + path.sep)));
}

function expandHome(p, home) {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

function devInoKey(st) {
  if (!st) return null;
  return String(st.dev) + ':' + String(st.ino);
}

function fileSha256(p) {
  try {
    const lst = safeLstat(p);
    if (!lst || !lst.isFile()) return null;
    return sha256(fs.readFileSync(p));
  } catch {
    return null;
  }
}

function skillDirDigest(dir) {
  try {
    const st = safeStat(dir);
    if (!st || !st.isDirectory()) return null;
    return treeDigest(hashTree(dir, { markLinks: true }));
  } catch {
    return null;
  }
}

function skillMdDigest(dir) {
  try {
    const p = path.join(dir, 'SKILL.md');
    const st = safeStat(p);
    if (!st || !st.isFile()) return null;
    return sha256(fs.readFileSync(p));
  } catch {
    return null;
  }
}

// Discover all non-Codex harness skill directories (plus ~/.agents/skills,
// which is shared across multiple harnesses) and index every entry's resolved
// realpath and (dev, ino) so shared targets are reliably detected.
export function scanOtherHarnessTargets(paths, env = process.env, { state = null, extraHarnessDirs = [], hermesTarget = null } = {}) {
  const roots = [];
  const addRoot = (dir, harness, baseHome = paths.home) => {
    if (!dir) return;
    const expanded = expandHome(String(dir), baseHome);
    roots.push({ dir: expanded, harness });
  };

  addRoot(path.join(paths.claude, 'skills'), 'claude-code');
  addRoot(path.join(paths.home, '.agents', 'skills'), 'agents-shared');

  // Hermes roots: default home, selected profile/target, state home, profiles/*,
  // and every configured skills.external_dirs entry from each Hermes config.yaml.
  const hermesHomes = [];
  const seenHermesHome = new Set();
  const addHermesHome = (homeDir, cfgFile = null) => {
    if (!homeDir) return;
    const expanded = expandHome(String(homeDir), paths.home);
    const key = path.resolve(expanded) + '\0' + (cfgFile ? path.resolve(expandHome(String(cfgFile), paths.home)) : '');
    if (seenHermesHome.has(key)) return;
    seenHermesHome.add(key);
    hermesHomes.push({ home: expanded, configFile: cfgFile ? expandHome(String(cfgFile), paths.home) : path.join(expanded, 'config.yaml') });
  };
  if (hermesTarget?.home) addHermesHome(hermesTarget.home, hermesTarget.configFile ?? null);
  if (state?.harnesses?.hermes?.home) addHermesHome(state.harnesses.hermes.home, state.harnesses.hermes.config_file ?? null);
  if (env.HERMES_HOME?.trim()) addHermesHome(env.HERMES_HOME.trim());
  if (paths.hermes) addHermesHome(paths.hermes);
  if (paths.hermesSkills) addRoot(paths.hermesSkills, 'hermes');
  for (const baseH of [...hermesHomes]) {
    const profilesDir = path.join(baseH.home, 'profiles');
    if (!fs.existsSync(profilesDir)) continue;
    try {
      for (const p of fs.readdirSync(profilesDir, { withFileTypes: true })) {
        if (!p.isDirectory()) continue;
        addHermesHome(path.join(profilesDir, p.name));
      }
    } catch {}
  }
  for (const h of hermesHomes) {
    addRoot(path.join(h.home, 'skills'), 'hermes');
    try {
      const inspected = inspectHermesConfig(h.configFile, { hermesHome: h.home, env });
      if (inspected?.valid) {
        for (const ext of inspected.externalDirs ?? []) {
          if (ext?.resolved) addRoot(ext.resolved, 'hermes');
        }
      }
    } catch {}
  }

  if (paths.grokSkills) addRoot(paths.grokSkills, 'grok');
  if (paths.museSkills) addRoot(paths.museSkills, 'muse');

  if (paths.grokConfig) {
    try {
      const gcfg = readGrokConfig(paths);
      if (gcfg?.ok) {
        for (const raw of gcfg.skillsPaths ?? []) addRoot(raw, 'grok');
      }
    } catch {}
  }

  // OpenClaw roots: configured state dir (OPENCLAW_STATE_DIR / OPENCLAW_PROFILE / OPENCLAW_HOME),
  // default ~/.openclaw, standalone workspace, and configured skills.load.extraDirs.
  const ocUserHome = env.OPENCLAW_HOME?.trim() ? expandHome(env.OPENCLAW_HOME.trim(), paths.home) : paths.home;
  const ocHomes = [openclawStateDir(env)];
  const defaultOcHome = path.join(paths.home, '.openclaw');
  if (path.resolve(defaultOcHome) !== path.resolve(ocHomes[0])) ocHomes.push(defaultOcHome);
  for (const ocHome of ocHomes) {
    addRoot(path.join(ocHome, 'skills'), 'openclaw', ocUserHome);
    addRoot(path.join(ocHome, 'workspace', 'skills'), 'openclaw', ocUserHome);
    const ocAgentsDir = path.join(ocHome, 'agents');
    if (fs.existsSync(ocAgentsDir)) {
      try {
        for (const a of fs.readdirSync(ocAgentsDir, { withFileTypes: true })) {
          if (!a.isDirectory()) continue;
          addRoot(path.join(ocAgentsDir, a.name, 'skills'), 'openclaw', ocUserHome);
          addRoot(path.join(ocAgentsDir, a.name, 'workspace', 'skills'), 'openclaw', ocUserHome);
        }
      } catch {}
    }
    const ocCfgPath = openclawConfigPath(env, ocHome);
    try {
      const ocCfg = readJson(ocCfgPath, null);
      const extra = ocCfg?.skills?.load?.extraDirs;
      if (Array.isArray(extra)) {
        for (const raw of extra) {
          if (typeof raw === 'string' && raw.trim()) {
            const trimmed = raw.trim();
            const expanded = expandHome(trimmed, ocUserHome);
            if (path.isAbsolute(expanded)) addRoot(expanded, 'openclaw', ocUserHome);
          }
        }
      }
    } catch {}
  }
  try {
    const cliExtra = readExtraDirs(env);
    if (Array.isArray(cliExtra)) {
      for (const raw of cliExtra) {
        if (typeof raw === 'string' && raw.trim()) {
          const expanded = expandHome(raw.trim(), ocUserHome);
          if (path.isAbsolute(expanded)) addRoot(expanded, 'openclaw', ocUserHome);
        }
      }
    }
  } catch {}
  const ocWs = state?.harnesses?.openclaw?.standalone_workspace;
  if (ocWs) addRoot(path.join(ocWs, 'skills'), 'openclaw', ocUserHome);

  // Optional extra harness roots for tests or custom harness installations.
  if (env.GSKILLS_EXTRA_HARNESS_SKILL_DIRS) {
    for (const raw of String(env.GSKILLS_EXTRA_HARNESS_SKILL_DIRS).split(path.delimiter).filter(Boolean)) {
      addRoot(raw, 'other-harness');
    }
  }
  for (const item of extraHarnessDirs) {
    if (typeof item === 'string') addRoot(item, 'other-harness');
    else if (item?.dir) addRoot(item.dir, item.harness ?? 'other-harness');
  }

  const codexSkillsReal = safeRealpath(path.join(paths.codex, 'skills'));
  const ownSkillsReal = safeRealpath(paths.skills);
  const byRealpath = new Map();
  const byDevIno = new Map();
  const aliasedHarnesses = [];
  const seenRootKey = new Set();

  for (const { dir, harness } of roots) {
    const key = harness + '\0' + path.resolve(dir);
    if (seenRootKey.has(key)) continue;
    seenRootKey.add(key);

    const dirReal = safeRealpath(dir);
    if (dirReal && codexSkillsReal && dirReal === codexSkillsReal) {
      aliasedHarnesses.push({ harness, path: dir, realpath: dirReal, entry_name: null });
      continue;
    }
    if (dirReal && ownSkillsReal && isInside(dirReal, ownSkillsReal)) continue;

    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!(e.isDirectory() || e.isSymbolicLink())) continue;
      const full = path.join(dir, e.name);
      const real = safeRealpath(full);
      const st = safeStat(full);
      if (!real || !st || !st.isDirectory()) continue;
      if (ownSkillsReal && isInside(real, ownSkillsReal)) continue;
      const ref = { harness, path: full, realpath: real, entry_name: e.name };
      if (!byRealpath.has(real)) byRealpath.set(real, []);
      byRealpath.get(real).push(ref);
      const di = devInoKey(st);
      if (di) {
        if (!byDevIno.has(di)) byDevIno.set(di, []);
        byDevIno.get(di).push(ref);
      }
    }
  }

  return { byRealpath, byDevIno, aliasedHarnesses };
}

function findSharedTargets(targetReal, targetStat, index) {
  const hits = [];
  const seen = new Set();
  const add = (ref) => {
    const k = ref.harness + '\0' + ref.path;
    if (seen.has(k)) return;
    seen.add(k);
    hits.push({ harness: ref.harness, path: ref.path, realpath: ref.realpath });
  };
  if (targetReal) {
    for (const ref of index.byRealpath.get(targetReal) ?? []) add(ref);
    for (const [otherReal, refs] of index.byRealpath.entries()) {
      if (otherReal === targetReal) continue;
      if (isInside(targetReal, otherReal) || isInside(otherReal, targetReal)) {
        for (const ref of refs) add(ref);
      }
    }
  }
  const di = devInoKey(targetStat);
  if (di) {
    for (const ref of index.byDevIno.get(di) ?? []) add(ref);
  }
  return hits.sort((a, b) => (a.harness + '\0' + a.path).localeCompare(b.harness + '\0' + b.path));
}

function normalizeBaselineEntry(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') return { digest: raw, skill_md_sha256: null, source: 'baseline' };
  if (typeof raw === 'object') {
    const digest = raw.digest ?? raw.tree_digest ?? raw.distribution_digest ?? null;
    const skillMd = raw.skill_md_sha256 ?? raw.sha256 ?? null;
    if (digest || skillMd) return { digest, skill_md_sha256: skillMd, source: 'baseline' };
  }
  return null;
}

export function loadKnownBaselines({ state = null, baselineFile = null } = {}) {
  const baselines = new Map();
  const fromState = state?.codex_migration_baselines;
  if (fromState && typeof fromState === 'object') {
    for (const [name, raw] of Object.entries(fromState)) {
      const norm = normalizeBaselineEntry(raw);
      if (norm) baselines.set(name, { ...norm, source: 'state_baseline' });
    }
  }
  if (baselineFile) {
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
    } catch (e) {
      throw new GskillsError('GSKILLS_USAGE', 'Cannot read migration baseline file ' + baselineFile + ': ' + e.message, {
        cause: e,
        fix: 'Pass a valid JSON baseline file to --migrate-baseline <path>.',
      });
    }
    const map = doc && typeof doc === 'object' && doc.skills && typeof doc.skills === 'object' ? doc.skills : doc;
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      throw new GskillsError('GSKILLS_USAGE', 'Migration baseline file ' + baselineFile + ' must be a JSON object mapping skill names to digests.', {
        fix: 'Provide { "skills": { "<name>": { "digest": "..." } } } or { "<name>": "<digest>" }.',
      });
    }
    for (const [name, raw] of Object.entries(map)) {
      const norm = normalizeBaselineEntry(raw);
      if (norm) baselines.set(name, { ...norm, source: 'baseline_file' });
    }
  }
  return baselines;
}

function matchesKnownBase(base, targetDigest, targetSkillMd) {
  if (!base) return null;
  if (base.digest && targetDigest) return targetDigest === base.digest;
  if (base.skill_md_sha256 && targetSkillMd) return targetSkillMd === base.skill_md_sha256;
  return null;
}

export function parseMigrationSelect(raw) {
  if (!raw || raw === 'safe' || raw === 'all-safe') return { mode: 'safe', names: null };
  if (raw === 'identical') return { mode: 'identical', names: null };
  const names = [...new Set(String(raw).split(',').map((s) => s.trim()).filter(Boolean))];
  if (!names.length) {
    throw new GskillsError('GSKILLS_USAGE', '--migrate-select needs "safe", "identical", or a comma-separated list of skill names.', {
      fix: 'Pass --migrate-select safe, --migrate-select identical, or --migrate-select <skill1,skill2>.',
    });
  }
  return { mode: 'explicit', names };
}

// 100% read-only preview & TOCTOU snapshot builder for Codex migration.
export function planCodexMigration({
  paths,
  env = process.env,
  state = null,
  scopeSkills = [],
  select = 'safe',
  baselineFile = null,
  extraHarnessDirs = [],
  hermesTarget = null,
} = {}) {
  const selection = typeof select === 'string' ? parseMigrationSelect(select) : select;
  const baselines = loadKnownBaselines({ state, baselineFile });
  const otherTargets = scanOtherHarnessTargets(paths, env, { state, extraHarnessDirs, hermesTarget });

  const codexSkillsDir = path.join(paths.codex, 'skills');
  const agentsSkillsDir = path.join(paths.home, '.agents', 'skills');
  const ownSkillsReal = safeRealpath(paths.skills);
  const stateFileSha = fileSha256(paths.state);

  const sortedScope = [...scopeSkills].sort((a, b) => a.name.localeCompare(b.name));
  const entries = [];

  for (const s of sortedScope) {
    const name = s.name;
    const codexPath = path.join(codexSkillsDir, name);
    const agentsPath = path.join(agentsSkillsDir, name);
    const managedPath = path.join(paths.skills, name);

    const codexLstat = safeLstat(codexPath);
    const agentsLstat = safeLstat(agentsPath);
    const managedLstat = safeLstat(managedPath);

    const stateRec = state?.skills?.[name] ?? null;
    const managedDigest = managedLstat && !managedLstat.isSymbolicLink() && managedLstat.isDirectory()
      ? skillDirDigest(managedPath)
      : null;

    const entry = {
      name,
      upstream_digest: s.digest,
      codex_path: codexPath,
      codex_exists: Boolean(codexLstat),
      codex_kind: !codexLstat ? 'missing' : codexLstat.isSymbolicLink() ? 'symlink' : codexLstat.isDirectory() ? 'directory' : 'file',
      codex_lstat: codexLstat ? { dev: Number(codexLstat.dev), ino: Number(codexLstat.ino), mtime_ms: Math.trunc(codexLstat.mtimeMs) } : null,
      readlink: null,
      realpath: null,
      target_digest: null,
      target_skill_md_sha256: null,
      agents_exists: Boolean(agentsLstat),
      agents_kind: !agentsLstat ? 'missing' : agentsLstat.isSymbolicLink() ? 'symlink' : agentsLstat.isDirectory() ? 'directory' : 'file',
      agents_readlink: agentsLstat?.isSymbolicLink() ? fs.readlinkSync(agentsPath) : null,
      managed_exists: Boolean(managedDigest),
      managed_digest: managedDigest,
      recorded_base_digest: stateRec?.digest ?? null,
      known_base: null,
      shared_with: [],
      classification: null,
      reasons: [],
      multiply_sourced: false,
      action: null,
    };

    const hasManaged = Boolean(stateRec && managedDigest);
    const managedLocallyEdited = Boolean(
      hasManaged &&
      stateRec.digest &&
      managedDigest !== stateRec.digest &&
      managedDigest !== s.digest,
    );

    if (!codexLstat && !agentsLstat) {
      if (hasManaged) {
        if (managedLocallyEdited) {
          entry.classification = 'locally_modified';
          entry.known_base = { digest: stateRec.digest, source: 'state' };
          entry.reasons.push('managed_local_edit_against_recorded_base');
          entry.action = 'keep_locally_modified';
        } else {
          entry.classification = 'already_managed';
          entry.action = 'keep_managed';
        }
      } else if (managedLstat) {
        entry.classification = 'ambiguous';
        entry.reasons.push('unrecorded_managed_dir');
        entry.action = 'skip_ambiguous';
      } else {
        entry.classification = 'new';
        entry.action = 'install';
      }
      entries.push(entry);
      continue;
    }

    // Entry exists only in ~/.agents/skills (shared multi-harness folder, not a Codex-only symlink).
    if (!codexLstat && agentsLstat) {
      entry.classification = 'ambiguous';
      entry.multiply_sourced = true;
      entry.reasons.push('agents_shared_dir', 'multiply_sourced');
      entry.action = 'skip_ambiguous';
      entries.push(entry);
      continue;
    }

    // Entry exists in ~/.codex/skills/<name>.
    if (!codexLstat.isSymbolicLink()) {
      entry.classification = 'ambiguous';
      entry.reasons.push(codexLstat.isDirectory() ? 'real_directory' : 'non_symlink_file');
      if (agentsLstat) {
        entry.multiply_sourced = true;
        entry.reasons.push('multiple_sources', 'multiply_sourced');
      }
      entry.action = 'skip_ambiguous';
      entries.push(entry);
      continue;
    }

    // Symlink in ~/.codex/skills/<name>: inspect safely without mutating target.
    const rawTarget = fs.readlinkSync(codexPath);
    entry.readlink = rawTarget;
    const firstHop = path.resolve(path.dirname(codexPath), rawTarget);
    const firstHopLstat = safeLstat(firstHop);
    const targetStat = safeStat(codexPath);
    const targetReal = safeRealpath(codexPath);
    entry.realpath = targetReal;

    if (!firstHopLstat || !targetStat || !targetReal) {
      entry.classification = 'ambiguous';
      entry.reasons.push('broken_symlink');
      entry.action = 'skip_ambiguous';
      entries.push(entry);
      continue;
    }

    if (firstHopLstat.isSymbolicLink()) {
      entry.classification = 'ambiguous';
      entry.reasons.push('chained_symlink');
      entry.action = 'skip_ambiguous';
      entries.push(entry);
      continue;
    }

    if (!targetStat.isDirectory() || !fs.existsSync(path.join(targetReal, 'SKILL.md'))) {
      entry.classification = 'ambiguous';
      entry.reasons.push('invalid_target');
      entry.action = 'skip_ambiguous';
      entries.push(entry);
      continue;
    }

    // If this symlink already points inside gskills' own skills directory and is managed.
    if (ownSkillsReal && isInside(targetReal, ownSkillsReal) && hasManaged) {
      if (managedLocallyEdited) {
        entry.classification = 'locally_modified';
        entry.known_base = { digest: stateRec.digest, source: 'state' };
        entry.reasons.push('managed_local_edit_against_recorded_base');
        entry.action = 'keep_locally_modified';
      } else {
        entry.classification = 'already_managed';
        entry.action = 'keep_managed';
      }
      entries.push(entry);
      continue;
    }

    // Detect targets shared with other harnesses (including aliased skill roots
    // where another harness's skills dir resolves to ~/.codex/skills) or multiple sources.
    const aliasedShared = (otherTargets.aliasedHarnesses ?? []).map((a) => ({
      harness: a.harness,
      path: path.join(a.path, name),
      entry_name: name,
    }));
    const shared = [...aliasedShared, ...findSharedTargets(targetReal, targetStat, otherTargets)];
    entry.shared_with = shared;
    const reasons = [];
    if (shared.length) reasons.push('shared_target_other_harness', 'multiply_sourced');
    if (agentsLstat) reasons.push('multiple_sources', 'multiply_sourced');

    if (reasons.length) {
      entry.classification = 'ambiguous';
      entry.multiply_sourced = true;
      entry.reasons = [...new Set(reasons)];
      entry.action = 'skip_ambiguous';
      entries.push(entry);
      continue;
    }

    // Pure Codex-only symlink to a valid external skill directory.
    const targetDigest = skillDirDigest(targetReal);
    const targetSkillMd = skillMdDigest(targetReal);
    entry.target_digest = targetDigest;
    entry.target_skill_md_sha256 = targetSkillMd;

    if (!targetDigest) {
      entry.classification = 'ambiguous';
      entry.reasons.push('unreadable_target');
      entry.action = 'skip_ambiguous';
      entries.push(entry);
      continue;
    }

    if (targetDigest === s.digest) {
      entry.classification = 'identical';
      entry.action = 'adopt';
      entries.push(entry);
      continue;
    }

    // Only classify an external symlink as locally_modified when an explicit baseline
    // proves the external target diverged from a known base (stateRec.digest tracks
    // ~/.gskills/skills/<name>, not an unrelated external symlink target).
    const knownBase = baselines.get(name) ?? null;
    if (knownBase) {
      entry.known_base = knownBase;
      const equalsBase = matchesKnownBase(knownBase, targetDigest, targetSkillMd);
      if (equalsBase === false) {
        entry.classification = 'locally_modified';
        entry.reasons.push('modified_against_known_base');
        entry.action = 'skip_locally_modified';
        entries.push(entry);
        continue;
      }
    }

    entry.classification = 'different';
    entry.action = 'adopt';
    entries.push(entry);
  }

  // Apply selection filter to adoptable entries.
  const byName = new Map(entries.map((e) => [e.name, e]));
  if (selection.mode === 'explicit') {
    for (const wanted of selection.names) {
      const e = byName.get(wanted);
      if (!e) {
        throw new GskillsError('GSKILLS_USAGE', 'Migration skill "' + wanted + '" is not in scope for this Codex install.', {
          fix: 'Run preview first to see the skills in scope.',
        });
      }
      if (e.classification === 'locally_modified' || e.classification === 'ambiguous') {
        throw new GskillsError('GSKILLS_USAGE', 'Refusing to migrate "' + wanted + '" (' + e.classification + ': ' + e.reasons.join(', ') + ').', {
          fix: 'Resolve that conflict manually; migration only adopts unshared Codex-only symlinks without local edits.',
        });
      }
    }
  }

  const selectedAdopt = [];
  for (const e of entries) {
    if (e.action !== 'adopt') continue;
    let keep = false;
    if (selection.mode === 'safe') keep = e.classification === 'identical' || e.classification === 'different';
    else if (selection.mode === 'identical') keep = e.classification === 'identical';
    else if (selection.mode === 'explicit') keep = selection.names.includes(e.name);
    if (keep) selectedAdopt.push(e);
    else e.action = 'skip_unselected';
  }

  const counts = {
    total: entries.length,
    already_managed: entries.filter((e) => e.classification === 'already_managed').length,
    new: entries.filter((e) => e.classification === 'new').length,
    identical: entries.filter((e) => e.classification === 'identical').length,
    different: entries.filter((e) => e.classification === 'different').length,
    locally_modified: entries.filter((e) => e.classification === 'locally_modified').length,
    ambiguous: entries.filter((e) => e.classification === 'ambiguous').length,
    multiply_sourced: entries.filter((e) => e.multiply_sourced).length,
    selected_adopt: selectedAdopt.length,
  };

  // Canonical TOCTOU snapshot fingerprint.
  const tokenInput = {
    schema: MIGRATION_SCHEMA,
    codex_skills_dir: codexSkillsDir,
    gskills_skills_dir: paths.skills,
    state_sha256: stateFileSha,
    selection,
    entries: entries.map((e) => ({
      name: e.name,
      upstream_digest: e.upstream_digest,
      codex_kind: e.codex_kind,
      codex_lstat: e.codex_lstat,
      readlink: e.readlink,
      realpath: e.realpath,
      target_digest: e.target_digest,
      agents_kind: e.agents_kind,
      agents_readlink: e.agents_readlink,
      managed_digest: e.managed_digest,
      shared_with: e.shared_with,
      classification: e.classification,
      reasons: e.reasons,
      action: e.action,
    })),
  };
  const plan_token = 'cmig_' + sha256(JSON.stringify(tokenInput)).slice(0, 24);

  return {
    schema_version: MIGRATION_SCHEMA,
    plan_token,
    codex_skills_dir: codexSkillsDir,
    selection,
    counts,
    selected_adopt: selectedAdopt,
    entries,
  };
}

function moveSymlinkToBackup(originalPath, backupLinkPath, expectedTarget) {
  fs.mkdirSync(path.dirname(backupLinkPath), { recursive: true, mode: 0o700 });
  try {
    fs.renameSync(originalPath, backupLinkPath);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.symlinkSync(expectedTarget, backupLinkPath);
    if (fs.readlinkSync(backupLinkPath) !== expectedTarget) {
      fs.rmSync(backupLinkPath, { force: true });
      throw new Error('Failed to verify copied symlink backup at ' + backupLinkPath);
    }
    fs.unlinkSync(originalPath);
  }
}

function restoreSymlinkFromBackup(backupLinkPath, originalPath, expectedTarget) {
  fs.mkdirSync(path.dirname(originalPath), { recursive: true });
  const existing = safeLstat(originalPath);
  if (existing) {
    if (existing.isSymbolicLink()) {
      if (fs.readlinkSync(originalPath) === expectedTarget) return;
      fs.unlinkSync(originalPath);
    } else {
      throw new Error('Refusing to overwrite non-symlink entry at ' + originalPath + ' during rollback');
    }
  }
  if (safeLstat(backupLinkPath)?.isSymbolicLink()) {
    try {
      fs.renameSync(backupLinkPath, originalPath);
      return;
    } catch (e) {
      if (e.code !== 'EXDEV') throw e;
    }
  }
  fs.symlinkSync(expectedTarget, originalPath);
  try { fs.unlinkSync(backupLinkPath); } catch {}
}

function snapshotFile(p) {
  const lst = safeLstat(p);
  if (!lst) return { path: p, existed: false, bytes: null, mode: null, sha256: null };
  if (lst.isSymbolicLink()) return { path: p, existed: true, symlink: true, target: fs.readlinkSync(p), bytes: null, mode: null, sha256: null };
  if (!lst.isFile()) return { path: p, existed: true, non_file: true, bytes: null, mode: null, sha256: null };
  const bytes = fs.readFileSync(p);
  return { path: p, existed: true, bytes, mode: lst.mode & 0o777, sha256: sha256(bytes) };
}

function restoreSnapshotFile(snap) {
  if (!snap.existed) {
    fs.rmSync(snap.path, { recursive: true, force: true });
    return;
  }
  if (snap.symlink) {
    fs.rmSync(snap.path, { recursive: true, force: true });
    fs.symlinkSync(snap.target, snap.path);
    return;
  }
  if (snap.bytes !== null) {
    fs.mkdirSync(path.dirname(snap.path), { recursive: true });
    writeFileAtomic(snap.path, snap.bytes, snap.mode ?? 0o600);
  }
}

export function activeMigrationPath(paths) {
  return path.join(paths.gskills, 'codex-migration-active.json');
}

export function readActiveCodexMigration(paths) {
  const ptrPath = activeMigrationPath(paths);
  const ptr = (() => { try { return readJson(ptrPath, null); } catch { return null; } })();
  if (!ptr || typeof ptr !== 'object' || !ptr.manifest_path) return null;
  const manifest = (() => { try { return readJson(ptr.manifest_path, null); } catch { return null; } })();
  if (manifest && (manifest.status === 'committed' || manifest.status === 'rolled_back')) {
    try { fs.rmSync(ptrPath, { force: true }); } catch {}
    return null;
  }
  return {
    pointer_path: ptrPath,
    migration_id: ptr.migration_id ?? manifest?.id ?? null,
    backup_dir: ptr.backup_dir ?? (ptr.manifest_path ? path.dirname(ptr.manifest_path) : null),
    manifest_path: ptr.manifest_path,
    status: manifest?.status ?? 'in_progress',
    manifest,
  };
}

export function restoreCodexMigrationLinks(paths, { journal = null, dryRun = false, log = () => {} } = {}) {
  const candidates = [];
  const seen = new Set();
  const addCandidate = (rec) => {
    if (!rec?.manifest_path) return;
    const key = path.resolve(rec.manifest_path);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(rec);
  };
  if (journal?.codex_migration?.manifest_path) {
    addCandidate({
      migration_id: journal.codex_migration.id ?? null,
      backup_dir: journal.codex_migration.backup_dir ?? path.dirname(journal.codex_migration.manifest_path),
      manifest_path: journal.codex_migration.manifest_path,
      is_active: false,
    });
  }
  const active = readActiveCodexMigration(paths);
  if (active?.manifest_path) {
    addCandidate({
      migration_id: active.migration_id,
      backup_dir: active.backup_dir,
      manifest_path: active.manifest_path,
      is_active: true,
    });
  }

  let restored = 0;
  const migrations = [];
  const backupDirs = [];
  const ptrPath = activeMigrationPath(paths);

  for (const cand of candidates) {
    const manifest = (() => { try { return readJson(cand.manifest_path, null); } catch { return null; } })();
    if (!manifest || manifest.status === 'rolled_back') continue;
    const symlinks = Array.isArray(manifest.symlinks) ? manifest.symlinks : [];
    let countForMig = 0;
    for (let i = symlinks.length - 1; i >= 0; i--) {
      const s = symlinks[i];
      if (!s?.original_path || !s?.backup_link_path || !s?.link_target) continue;
      const backupLst = safeLstat(s.backup_link_path);
      if (!backupLst || !backupLst.isSymbolicLink()) continue;
      const origLst = safeLstat(s.original_path);
      if (origLst) continue;
      countForMig++;
      if (!dryRun) {
        restoreSymlinkFromBackup(s.backup_link_path, s.original_path, s.link_target);
      }
    }
    restored += countForMig;
    if (cand.migration_id || manifest.id) migrations.push(cand.migration_id ?? manifest.id);
    if (cand.backup_dir) backupDirs.push(cand.backup_dir);
    if (!dryRun) {
      manifest.status = 'rolled_back';
      manifest.rolled_back_at = new Date().toISOString();
      try { writeJson(cand.manifest_path, manifest, 0o600); } catch {}
      const livePtr = (() => { try { return readJson(ptrPath, null); } catch { return null; } })();
      if (livePtr && (!livePtr.manifest_path || path.resolve(livePtr.manifest_path) === path.resolve(cand.manifest_path))) {
        try { fs.rmSync(ptrPath, { force: true }); } catch {}
      }
      if (countForMig > 0) {
        log('Restored ' + countForMig + ' migrated Codex symlink' + (countForMig === 1 ? '' : 's') + ' from ' + cand.backup_dir + '.');
      }
    } else if (countForMig > 0) {
      log('Would restore ' + countForMig + ' migrated Codex symlink' + (countForMig === 1 ? '' : 's') + ' from ' + cand.backup_dir + '.');
    }
  }

  return { restored, migrations, backup_dirs: backupDirs };
}

function assertPreMutationSymlinkUnchanged(entry, { paths = null, env = process.env, state = null, extraHarnessDirs = [], hermesTarget = null } = {}) {
  const lst = safeLstat(entry.codex_path);
  if (!lst || !lst.isSymbolicLink()) {
    throw new GskillsError('GSKILLS_MIGRATE_STALE', 'Codex skill entry ' + entry.codex_path + ' changed before migration (no longer a symbolic link).', {
      fix: 'Re-run preview to get a fresh migration plan token.',
      context: { skill: entry.name, path: entry.codex_path },
    });
  }
  const curTarget = fs.readlinkSync(entry.codex_path);
  const curDev = Number(lst.dev);
  const curIno = Number(lst.ino);
  const curMtime = Math.trunc(lst.mtimeMs);
  if (
    curTarget !== entry.readlink ||
    curDev !== entry.codex_lstat.dev ||
    curIno !== entry.codex_lstat.ino ||
    curMtime !== entry.codex_lstat.mtime_ms
  ) {
    throw new GskillsError('GSKILLS_MIGRATE_STALE', 'Codex symlink ' + entry.codex_path + ' changed between preview and apply.', {
      fix: 'Re-run preview to inspect the updated link and obtain a fresh plan token.',
      context: { skill: entry.name, path: entry.codex_path },
    });
  }
  const curReal = safeRealpath(entry.codex_path);
  const curStat = safeStat(entry.codex_path);
  if (curReal !== entry.realpath || !curStat || !curStat.isDirectory()) {
    throw new GskillsError('GSKILLS_MIGRATE_STALE', 'Codex symlink target for ' + entry.codex_path + ' changed before migration.', {
      fix: 'Re-run preview to inspect the updated link target and obtain a fresh plan token.',
      context: { skill: entry.name, path: entry.codex_path },
    });
  }
  if (entry.target_digest !== null) {
    const curDigest = skillDirDigest(curReal);
    if (curDigest !== entry.target_digest) {
      throw new GskillsError('GSKILLS_MIGRATE_STALE', 'Target skill content for ' + entry.codex_path + ' changed before migration.', {
        fix: 'Re-run preview to re-classify the updated skill target and obtain a fresh plan token.',
        context: { skill: entry.name, path: entry.codex_path, expected_digest: entry.target_digest, actual_digest: curDigest },
      });
    }
  }
  if (paths && entry.classification !== 'shared') {
    const liveOther = scanOtherHarnessTargets(paths, env, { state, extraHarnessDirs, hermesTarget });
    const liveShared = findSharedTargets(curReal, curStat, liveOther);
    if (liveShared.length > 0) {
      throw new GskillsError('GSKILLS_MIGRATE_STALE', 'Codex symlink target for ' + entry.codex_path + ' became shared with another harness before migration.', {
        fix: 'Re-run preview so the shared target is classified safely.',
        context: { skill: entry.name, path: entry.codex_path, shared_with: liveShared },
      });
    }
  }
}

export async function applyCodexMigration({
  paths,
  env = process.env,
  state = null,
  scopeSkills = [],
  confirmToken = null,
  select = 'safe',
  baselineFile = null,
  extraHarnessDirs = [],
  hermesTarget = null,
  runInstall,
  rollbackInstall = null,
  log = () => {},
  hooks = null,
} = {}) {
  const livePlan = planCodexMigration({
    paths,
    env,
    state,
    scopeSkills,
    select,
    baselineFile,
    extraHarnessDirs,
    hermesTarget,
  });

  // Idempotent no-op when Codex is already installed, nothing needs adoption or
  // installation, and either the current token or a previously committed token matches.
  const codexAlreadyInstalled = Boolean(state?.harnesses?.codex);
  const alreadyAppliedTokens = new Set((state?.codex_migrations ?? []).map((m) => m.plan_token));
  if (
    codexAlreadyInstalled &&
    livePlan.selected_adopt.length === 0 &&
    livePlan.counts.new === 0 &&
    confirmToken &&
    (confirmToken === livePlan.plan_token || alreadyAppliedTokens.has(confirmToken))
  ) {
    log('Codex migration is already complete (' + livePlan.counts.already_managed + ' managed, 0 symlinks to adopt); nothing changed.');
    return {
      status: 'noop',
      applied: false,
      adopted: [],
      backup_dir: null,
      migration_id: null,
      plan: livePlan,
    };
  }

  if (!confirmToken || confirmToken !== livePlan.plan_token) {
    throw new GskillsError(
      'GSKILLS_MIGRATE_STALE',
      'Codex migration plan token ' + (confirmToken ? '"' + confirmToken + '" does not match the current Codex skills state (live token: ' + livePlan.plan_token + ').' : 'is required for apply.'),
      {
        fix: 'Run preview first (install.mjs --harness codex --migrate-codex preview or gskills migrate codex --preview), inspect the counts, then pass --migrate-confirm ' + livePlan.plan_token + '.',
        context: {
          ...Object.fromEntries([
            ['expected_token', livePlan.plan_token],
            ['provided_token', confirmToken ?? null],
          ]),
          counts: livePlan.counts,
        },
      },
    );
  }

  // Validate ALL preconditions BEFORE mutating anything.
  if (safeLstat(paths.gskills)?.isSymbolicLink()) {
    throw new GskillsError('GSKILLS_USAGE', paths.gskills + ' is a symbolic link; refusing Codex migration.', {
      fix: 'Use a real directory for GSKILLS_HOME.',
    });
  }
  if (safeLstat(paths.skills)?.isSymbolicLink()) {
    throw new GskillsError('GSKILLS_USAGE', paths.skills + ' is a symbolic link; refusing Codex migration.', {
      fix: 'Replace ' + paths.skills + ' with a real directory before migrating.',
    });
  }
  if (livePlan.selected_adopt.length > 0) {
    try {
      fs.accessSync(livePlan.codex_skills_dir, fs.constants.W_OK);
    } catch (e) {
      throw new GskillsError('GSKILLS_USAGE', 'Codex skills directory ' + livePlan.codex_skills_dir + ' is not writable.', {
        cause: e,
        fix: 'Fix permissions on ' + livePlan.codex_skills_dir + ' and retry.',
      });
    }
  }
  const verifyCtx = { paths, env, state, extraHarnessDirs, hermesTarget };
  for (const entry of livePlan.selected_adopt) {
    assertPreMutationSymlinkUnchanged(entry, verifyCtx);
  }

  // Capture complete pre-mutation snapshots for guaranteed rollback.
  const gskillsExistedBefore = fs.existsSync(paths.gskills);
  const migrationsRoot = path.join(paths.gskills, 'migrations');
  const migrationsExistedBefore = fs.existsSync(migrationsRoot);
  const activePtrPath = activeMigrationPath(paths);
  const migId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(4).toString('hex');
  const backupDir = path.join(migrationsRoot, migId);
  const symlinksBackupDir = path.join(backupDir, 'symlinks');
  const priorStateBackupDir = path.join(backupDir, 'prior-state');

  const priorJournalId = readJournalTrusted(paths)?.id ?? null;
  const txCreatedDirs = ['skills', 'lib', 'config', 'bin', 'app-generations', 'journal', 'skill-index']
    .filter((d) => !fs.existsSync(path.join(paths.gskills, d)));
  const snapshots = {
    state: snapshotFile(paths.state),
    receipt: snapshotFile(paths.receipt),
    manifest: snapshotFile(paths.manifest),
    journal: snapshotJournalFile(paths),
    codexHooks: snapshotFile(paths.codexHooks),
    codexConfig: snapshotFile(paths.codexConfig),
  };
  const indexDir = path.join(paths.gskills, 'skill-index', 'codex-user');
  const indexExistedBefore = fs.existsSync(indexDir);
  const indexBackupDir = path.join(priorStateBackupDir, 'codex-user-index');

  const moved = [];
  let installStarted = false;
  const manifestPath = path.join(backupDir, 'manifest.json');
  let manifestDoc = null;

  try {
    fs.mkdirSync(symlinksBackupDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(priorStateBackupDir, { recursive: true, mode: 0o700 });

    // Back up prior gskills install state & manifest files before any mutation.
    const priorMeta = {};
    for (const key of ['state', 'receipt', 'manifest', 'journal']) {
      const snap = snapshots[key];
      const outPath = path.join(priorStateBackupDir, path.basename(snap.path));
      if (snap.existed && snap.bytes !== null) {
        writeFileAtomic(outPath, snap.bytes, 0o600);
        priorMeta[key] = { existed: true, path: snap.path, backup_path: outPath, sha256: snap.sha256 };
      } else {
        priorMeta[key] = { existed: false, path: snap.path, backup_path: null, sha256: null };
      }
    }
    if (indexExistedBefore) {
      fs.cpSync(indexDir, indexBackupDir, { recursive: true, preserveTimestamps: true });
    }

    manifestDoc = {
      schema_version: MIGRATION_SCHEMA,
      id: migId,
      created_at: new Date().toISOString(),
      status: 'in_progress',
      ...Object.fromEntries([['plan_token', livePlan.plan_token]]),
      codex_skills_dir: livePlan.codex_skills_dir,
      prior_state: priorMeta,
      adopted_skills: livePlan.selected_adopt.map((e) => e.name),
      symlinks: livePlan.selected_adopt.map((e) => ({
        skill: e.name,
        classification: e.classification,
        original_path: e.codex_path,
        link_target: e.readlink,
        resolved_target: e.realpath,
        target_digest: e.target_digest,
        backup_link_path: path.join(symlinksBackupDir, e.name),
        lstat: e.codex_lstat,
      })),
    };
    writeJson(manifestPath, manifestDoc, 0o600);
    if (livePlan.selected_adopt.length > 0) {
      writeJson(activePtrPath, {
        schema_version: MIGRATION_SCHEMA,
        migration_id: migId,
        backup_dir: backupDir,
        manifest_path: manifestPath,
        started_at: manifestDoc.created_at,
      }, 0o600);
    }

    // Move chosen Codex-only symlinks into the structured backup dir.
    for (let i = 0; i < livePlan.selected_adopt.length; i++) {
      const entry = livePlan.selected_adopt[i];
      assertPreMutationSymlinkUnchanged(entry, verifyCtx);
      const backupLinkPath = path.join(symlinksBackupDir, entry.name);
      moveSymlinkToBackup(entry.codex_path, backupLinkPath, entry.readlink);
      moved.push({
        skill: entry.name,
        original_path: entry.codex_path,
        backup_link_path: backupLinkPath,
        link_target: entry.readlink,
      });
      await hooks?.afterMoveSymlink?.(entry, i, moved);
    }

    await hooks?.beforeInstall?.({ migId, backupDir, moved, plan: livePlan });

    installStarted = true;
    const adoptedNames = moved.map((m) => m.skill);
    const { plan_token } = livePlan;
    const migrationRecord = adoptedNames.length > 0
      ? {
          id: migId,
          applied_at: new Date().toISOString(),
          plan_token,
          backup_dir: backupDir,
          adopted: adoptedNames,
        }
      : null;
    if (typeof runInstall === 'function') {
      await runInstall({
        adopted: adoptedNames,
        migrationId: adoptedNames.length > 0 ? migId : null,
        backupDir: adoptedNames.length > 0 ? backupDir : null,
        migrationRecord,
      });
    }

    await hooks?.afterInstall?.({ migId, backupDir, moved, plan: livePlan });

    // Only append migration metadata here if a non-installer caller did not already
    // write it inside the journaled state step before journal.finish() stamped state.json.
    if (migrationRecord) {
      const liveState = readJson(paths.state, null);
      const alreadyRecorded = Array.isArray(liveState?.codex_migrations) && liveState.codex_migrations.some((m) => m?.id === migId);
      if (liveState && typeof liveState === 'object' && !alreadyRecorded) {
        liveState.codex_migrations = [...(Array.isArray(liveState.codex_migrations) ? liveState.codex_migrations : []), migrationRecord];
        for (const name of adoptedNames) {
          if (liveState.skills?.[name]) {
            liveState.skills[name].adopted_from_codex_migration = migId;
          }
        }
        writeJson(paths.state, liveState, 0o600);
      }
      manifestDoc.status = 'committed';
      manifestDoc.committed_at = new Date().toISOString();
      writeJson(manifestPath, manifestDoc, 0o600);
      try { fs.rmSync(activePtrPath, { force: true }); } catch {}
      log('Migrated ' + adoptedNames.length + ' Codex symlink' + (adoptedNames.length === 1 ? '' : 's') + ' into gskills management (backup: ' + backupDir + ').');
      return {
        status: 'applied',
        applied: true,
        adopted: adoptedNames,
        backup_dir: backupDir,
        migration_id: migId,
        plan: livePlan,
      };
    }

    // No symlinks moved; remove unused backup dir so zero redundant backups remain.
    try { fs.rmSync(activePtrPath, { force: true }); } catch {}
    fs.rmSync(backupDir, { recursive: true, force: true });
    if (!migrationsExistedBefore) {
      try { fs.rmdirSync(migrationsRoot); } catch {}
    }
    return {
      status: 'noop_symlinks',
      applied: true,
      adopted: [],
      backup_dir: null,
      migration_id: null,
      plan: livePlan,
    };
  } catch (err) {
    // Full atomic rollback: restore install state via the full installer rollback
    // hooks first (removing only journal-tracked paths), then restore exact
    // transaction snapshots and every moved Codex symlink. Never delete unrelated
    // paths created outside this transaction.
    let journalRollbackErr = null;
    let failedJournalId = null;
    try {
      if (installStarted) {
        const curJournal = readJournalTrusted(paths);
        if (curJournal && curJournal.id && curJournal.id !== priorJournalId) {
          failedJournalId = curJournal.id;
          try {
            if (hooks?.beforeRollback) hooks.beforeRollback();
            const rbRes = typeof rollbackInstall === 'function' ? rollbackInstall() : rollbackJournal(paths, { force: true, log: () => {}, env });
            if (rbRes?.incomplete) throw makeRollbackIncompleteError(rbRes, paths, env);
          } catch (rbErr) {
            journalRollbackErr = rbErr;
          }
        }
        if (!journalRollbackErr) {
          if (indexExistedBefore && fs.existsSync(indexBackupDir)) {
            fs.rmSync(indexDir, { recursive: true, force: true });
            fs.mkdirSync(path.dirname(indexDir), { recursive: true });
            fs.cpSync(indexBackupDir, indexDir, { recursive: true, preserveTimestamps: true });
          } else if (!indexExistedBefore) {
            fs.rmSync(indexDir, { recursive: true, force: true });
          }
        }
      }

      if (journalRollbackErr) {
        let restoredLinks = 0;
        for (let i = moved.length - 1; i >= 0; i--) {
          const m = moved[i];
          try {
            restoreSymlinkFromBackup(m.backup_link_path, m.original_path, m.link_target);
            restoredLinks++;
          } catch {}
        }
        try {
          manifestDoc.status = 'rollback_incomplete';
          manifestDoc.rollback_error = journalRollbackErr?.message ?? String(journalRollbackErr);
          writeJson(manifestPath, manifestDoc, 0o600);
        } catch {}
        throw new GskillsError(
          'GSKILLS_MIGRATE_FAILED',
          'Codex migration failed (' + (err?.message ?? err) + ') and install rollback did not complete (' + (journalRollbackErr?.message ?? journalRollbackErr) + '); kept the active install journal for recovery.',
          {
            cause: err,
            side: 'partial',
            retries: 0,
            recovery: 'Install rollback did not complete; kept the active install journal and migration backup for recovery.',
            fix: journalRollbackErr?.fix ?? ('Run gskills rollback (or inspect ' + paths.journal + ' and ' + backupDir + ') before retrying.'),
            context: {
              restored_symlinks: restoredLinks,
              total_moved_symlinks: moved.length,
              rollback_error: journalRollbackErr?.message ?? String(journalRollbackErr),
              ...(Array.isArray(journalRollbackErr?.context?.unhandled_ops) ? { unhandled_ops: journalRollbackErr.context.unhandled_ops } : {}),
              backup_dir: backupDir,
            },
          },
        );
      }

      for (const key of ['state', 'receipt', 'manifest', 'codexHooks', 'codexConfig']) {
        restoreSnapshotFile(snapshots[key]);
      }
      restoreJournalSnapshot(paths, snapshots.journal);

      if (failedJournalId) {
        fs.rmSync(path.join(paths.gskills, 'journal', failedJournalId), { recursive: true, force: true });
      }

      for (let i = moved.length - 1; i >= 0; i--) {
        const m = moved[i];
        restoreSymlinkFromBackup(m.backup_link_path, m.original_path, m.link_target);
      }

      try { fs.rmSync(activePtrPath, { force: true }); } catch {}
      fs.rmSync(backupDir, { recursive: true, force: true });
      if (!migrationsExistedBefore) {
        try { fs.rmdirSync(migrationsRoot); } catch {}
      }
      for (const dirName of txCreatedDirs) {
        try { fs.rmdirSync(path.join(paths.gskills, dirName)); } catch {}
      }
      if (!gskillsExistedBefore) {
        try { fs.rmdirSync(paths.gskills); } catch {}
      }
    } catch (rollbackErr) {
      if (rollbackErr instanceof GskillsError && rollbackErr.code === 'GSKILLS_MIGRATE_FAILED') throw rollbackErr;
      throw new GskillsError('GSKILLS_MIGRATE_FAILED', 'Codex migration failed (' + (err?.message ?? err) + ') and rollback hit an error: ' + (rollbackErr?.message ?? rollbackErr), {
        cause: err,
        side: 'partial',
        retries: 0,
        recovery: 'Migration rollback hit an error; kept backups so you can inspect and recover without data loss.',
        fix: 'Inspect ' + livePlan.codex_skills_dir + ' and ' + backupDir + '.',
      });
    }

    if (err instanceof GskillsError && err.code === 'GSKILLS_MIGRATE_STALE') throw err;
    throw new GskillsError('GSKILLS_MIGRATE_FAILED', 'Codex migration failed and was rolled back cleanly: ' + (err?.message ?? String(err)), {
      cause: err,
      side: 'none',
      fix: 'Fix the underlying error above and re-run preview + apply.',
      context: { rolled_back_symlinks: moved.length },
    });
  }
}

export function formatCodexMigrationPreview(plan, { applyCommand = null } = {}) {
  const c = plan.counts;
  const lines = [
    'Codex skill migration preview (read-only; nothing was changed):',
    '  Scope:             ' + c.total + ' skills in ' + plan.codex_skills_dir,
    '  already_managed:   ' + c.already_managed,
    '  new:               ' + c.new,
    '  identical:         ' + c.identical,
    '  different:         ' + c.different,
    '  locally_modified:  ' + c.locally_modified,
    '  ambiguous:         ' + c.ambiguous + (c.multiply_sourced ? ' (multiply_sourced: ' + c.multiply_sourced + ')' : ''),
    '  Selected to adopt: ' + c.selected_adopt + ' Codex-only symlink' + (c.selected_adopt === 1 ? '' : 's') + ' (targets are never modified or deleted)',
    '  Plan token:        ' + plan.plan_token,
  ];
  const interesting = plan.entries.filter((e) => e.classification === 'locally_modified' || e.classification === 'ambiguous');
  if (interesting.length) {
    lines.push('  Held back / skipped (never auto-displaced):');
    for (const e of interesting.slice(0, 20)) {
      const extra = e.shared_with?.length ? ' [shared with: ' + e.shared_with.map((s) => s.harness + ' (' + s.path + ')').join(', ') + ']' : '';
      lines.push('    - ' + e.name + ': ' + e.classification + ' (' + e.reasons.join(', ') + ')' + extra);
    }
    if (interesting.length > 20) lines.push('    ... and ' + (interesting.length - 20) + ' more (pass --json for full details)');
  }
  if (applyCommand && c.selected_adopt > 0) {
    lines.push('  Apply command:     ' + applyCommand);
  }
  return lines;
}
