import fs from 'node:fs';
import path from 'node:path';
import { composeSettings } from '../core/resolver.js';
import { loadSkillsFromDirs, parseSkillComposeMeta, validateComposeGraph } from '../compose-check.mjs';
import { GskillsError } from './errors.mjs';
import { isRemoteProfile, isSkillEligibleForProfile, isStandaloneProfile } from './profile.mjs';
import { resolverRuntime } from './resolver.mjs';
import { checkoutInstallCommand, homeCommand, readJson } from './util.mjs';

// sets.json names the default set every install gets and the optional sets a
// user adds on purpose. A checkout without it, or a skill it does not list,
// counts as the default set.
export function loadSets(srcDir, profile) {
  const file = path.join(srcDir, 'sets.json');
  if (!fs.existsSync(file)) return { default: { description: 'The skills every install gets.', skills: [] } };
  return setsFor(readJson(file).sets, profile);
}

// A set's without_gbrain names skills that belong to that set instead of their
// own when an install has no GBrain.
export function setsFor(sets, profile) {
  if (!profile || !isStandaloneProfile(profile)) return sets;
  const moved = new Set(Object.values(sets).flatMap((s) => s.without_gbrain ?? []));
  return Object.fromEntries(Object.entries(sets).map(([name, s]) => [name, {
    ...s,
    skills: [...s.skills.filter((k) => !moved.has(k)), ...(s.without_gbrain ?? [])],
  }]));
}

export function setOf(sets, name) {
  for (const [set, s] of Object.entries(sets)) if (set !== 'default' && s.skills.includes(name)) return set;
  return 'default';
}

export function selectedSets(sets, state) {
  if (!sets || typeof sets !== 'object') return new Set(['default']);
  if (!state || typeof state !== 'object') return new Set(['default']);
  if (state.all_sets === true) {
    const explicit = new Set(Array.isArray(state.sets) ? state.sets : []);
    return new Set(Object.keys(sets).filter((n) => !sets[n]?.opt_in_only || explicit.has(n)));
  }
  return new Set(['default', ...(Array.isArray(state.sets) ? state.sets : [])]);
}

// Default-set skills an install without GBrain goes without. Up to 1.7.0 such an
// install had every set unless its owner removed or never chose one, so a skill
// that has since joined the default set from a set it lacks stays out until its
// owner adds that set or skill.
export function defaultLeftOut(srcDir, appDir, prior, { sets: add = [], skills = [], all = false } = {}) {
  if (!prior || !isStandaloneProfile(prior) || all || prior.all_sets) return [];
  const now = loadSets(srcDir);
  const homes = [now];
  try { homes.push(loadSets(appDir, prior)); } catch {}
  const optional = (n) => homes.map((s) => setOf(s, n)).filter((s) => s !== 'default');
  const has = (n) => prior.skills?.[n] || (prior.disabled_skills ?? []).includes(n);
  const before = prior.default_left_out ?? setsFor(now, prior).default.skills.filter((n) => {
    const from = optional(n);
    return from.length && !has(n) && !from.some((s) => (prior.sets ?? []).includes(s));
  });
  return before.filter((n) => !skills.includes(n) && !optional(n).some((s) => add.includes(s)));
}

// The lines the installer and gskills updates print for skills an install keeps
// after the release moved them to a set the install has not chosen: one line for
// each skill, or one for each set when several went to the same one.
export function keptLines(kept, when) {
  const groups = new Map();
  for (const k of kept) {
    const key = JSON.stringify([k.from, k.to, k.release, k.gbrain_linked]);
    groups.set(key, [...(groups.get(key) ?? []), k]);
  }
  return [...groups.values()].flatMap((g) => g.length < 3
    ? g.map((k) => keptLine(k.name, k, when))
    : [keptLine(g.map((k) => k.name), g[0], when)]);
}

export function keptLine(name, { from, to, release, gbrain_linked }, when = 'in this release') {
  const many = Array.isArray(name);
  const was = from === null ? '' : ' from ' + (from === 'default' ? 'the default set' : 'the "' + from + '" set');
  const why = gbrain_linked
    ? 'with GBrain ' + (many ? 'they are' : 'it is') + ' in the "' + to + '" set'
    : (many ? 'they' : 'it') + ' moved' + was + ' to the "' + to + '" set ' + (when ?? (!release ? 'in an earlier release' : /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(release) ? 'in commit ' + release.slice(0, 12) : 'in release ' + release));
  const stays = many ? 'They stay installed and keep getting updates. To remove them' : 'It stays installed and keeps getting updates. To remove it';
  return 'Kept ' + (many ? name.join(', ') : '"' + name + '"') + ': ' + why + '. ' + stays + ': gskills remove ' + to + '. To adopt the set: gskills add ' + to + '.';
}

// The sets this install ends with: the default set, the sets installed before,
// and the ones asked for now, less the ones asked to be removed. Sets marked
// opt_in_only: true stay unselected on an install that has every set unless
// explicitly requested (--set / gskills add / --all).
export function chooseSets(sets, prior, { sets: add = [], removeSets = [], all = false } = {}) {
  const known = Object.keys(sets);
  const unknown = [...add, ...removeSets].filter((n) => !known.includes(n));
  if (unknown.length) {
    throw new GskillsError('GSKILLS_USAGE', 'There is no set named ' + unknown.map((n) => '"' + n + '"').join(', ') + '. The sets are: ' + known.join(', ') + '.', { fix: 'gskills sets   (lists every set and what it holds)' });
  }
  if (removeSets.includes('default')) throw new GskillsError('GSKILLS_USAGE', 'The default set cannot be removed.', { fix: 'gskills uninstall   (removes gskills whole)' });
  const explicitAll = all === true;
  const priorAll = prior?.all_sets === true && !removeSets.length;
  const names = known.filter((n) => {
    if (removeSets.includes(n)) return false;
    if (explicitAll) return true;
    if (n === 'default' || add.includes(n) || (prior?.sets ?? []).includes(n)) return true;
    return priorAll && !sets[n]?.opt_in_only;
  });
  return { names, all: explicitAll || priorAll };
}

function readSkillComposeMetaSafe(skillDir, slug) {
  if (!skillDir) return null;
  const md = path.join(skillDir, 'SKILL.md');
  const st = fs.lstatSync(md, { throwIfNoEntry: false });
  if (!st?.isFile() || st.isSymbolicLink()) return null;
  try {
    return parseSkillComposeMeta(fs.readFileSync(md, 'utf8'), { filePath: md, slug });
  } catch {
    return null;
  }
}

const stripGskPrefix = (ref) => (typeof ref === 'string' && ref.startsWith('gsk:') ? ref.slice(4) : ref);

// Computes transitive required composes: closure during set installation and
// upgrades across all harnesses (including hookless Grok Build and Muse Code).
// Required dependencies present in the checkout (and eligible for the active
// profile, unless their set is explicitly being removed) are pulled into the
// install plan automatically. Optional dependencies are never silently forced;
// uninstalled optional targets emit an advisory warning with an explicit fix.
export function resolveSetClosure(
  catalog,
  selectedSkills,
  { sets = null, modes = null, standalone = false, profile = null, remoteCaps = null, includeHostOnly = false, explicitSkills = null, removeSets = [], disabledSkills = [], kept = [], dryRun = false, installedDir = null } = {},
) {
  const applied = !dryRun;
  const catalogByName = new Map(catalog.map((s) => [s.name, s]));
  const selectedMap = new Map(selectedSkills.map((s) => [s.name, s]));
  const initialNames = new Set(selectedSkills.map((s) => s.name));
  const disabledSet = new Set(disabledSkills ?? []);
  const keptByName = new Map((kept ?? []).filter((k) => k?.name && k?.dir).map((k) => [k.name, k]));
  const metaCache = new Map();

  const metaOf = (name) => {
    if (metaCache.has(name)) return metaCache.get(name);
    const cat = catalogByName.get(name);
    const keptDir = keptByName.get(name)?.dir ?? null;
    const catDir = cat?.dir ?? null;
    const primaryDir = keptDir ?? catDir ?? (installedDir ? path.join(installedDir, name) : null);
    let meta = readSkillComposeMetaSafe(primaryDir, name);
    // When a kept on-disk copy may later be replaced or merged with the new release
    // (via TTY prompt or --mine-merge auto), union both copies' composes entries so
    // required children from either the user's edit or the new release are installed.
    if (keptDir && catDir && path.resolve(keptDir) !== path.resolve(catDir)) {
      const catMeta = readSkillComposeMetaSafe(catDir, name);
      if (catMeta && meta) {
        const byBare = new Map();
        for (const e of [...meta.composes, ...catMeta.composes]) {
          const b = stripGskPrefix(e.skill);
          const prev = byBare.get(b);
          if (!prev || (prev.mode !== 'required' && e.mode === 'required')) {
            byBare.set(b, e);
          }
        }
        meta = {
          ...meta,
          composes: [...byBare.values()],
          schemaProblems: [...meta.schemaProblems],
          duplicateProblems: [...meta.duplicateProblems],
        };
      } else if (catMeta && !meta) {
        meta = catMeta;
      }
    }
    metaCache.set(name, meta);
    return meta;
  };

  const added = [];
  const addedByChild = new Map();
  const warnings = [];
  const seenWarnings = new Set();
  const warn = (w) => {
    const key = [w.code, w.skill, w.child, w.reason ?? ''].join('\0');
    if (seenWarnings.has(key)) return;
    seenWarnings.add(key);
    warnings.push({ ...w, applied });
  };

  const queue = [...selectedMap.keys()].sort();
  const visited = new Set(queue);
  const deferredOptionals = [];

  for (let qi = 0; qi < queue.length; qi++) {
    const parentName = queue[qi];
    const parentMeta = metaOf(parentName);
    if (!parentMeta) continue;

    if (parentMeta.schemaProblems.length || parentMeta.duplicateProblems.length) {
      warn({
        code: 'GSKILLS_COMPOSE_BLOCKED',
        skill: parentName,
        child: parentName,
        mode: 'required',
        reason: 'compose_invalid',
        message: 'Skill "' + parentName + '" has an invalid composes: declaration: ' + [...parentMeta.schemaProblems, ...parentMeta.duplicateProblems].join(' '),
        fix: 'Fix composes: in ' + parentName + '/SKILL.md and re-run the install.',
      });
    }

    for (const entry of parentMeta.composes) {
      const bare = stripGskPrefix(entry.skill);
      const childItem = catalogByName.get(bare) ?? null;
      const childSet = sets && childItem ? setOf(sets, bare) : null;
      const childBrainMode = modes?.[bare]?.brain_mode ?? null;
      const childRemoved = Boolean(childSet && removeSets.includes(childSet));
      const childDisabled = disabledSet.has(bare);
      const installedOnDisk = Boolean(
        !childRemoved &&
        !childDisabled &&
        installedDir &&
        fs.lstatSync(path.join(installedDir, bare, 'SKILL.md'), { throwIfNoEntry: false })?.isFile(),
      );

      if (bare === parentName) {
        warn({
          code: 'GSKILLS_COMPOSE_BLOCKED',
          skill: parentName,
          child: bare,
          mode: entry.mode,
          reason: 'compose_cycle_broken',
          message: 'Skill "' + parentName + '" declares a self-dependency in composes:.',
          fix: 'Remove "' + bare + '" from composes: in ' + parentName + '/SKILL.md.',
        });
        continue;
      }

      if (entry.mode === 'required') {
        if (childDisabled) {
          warn({
            code: 'GSKILLS_COMPOSE_BLOCKED',
            skill: parentName,
            child: bare,
            mode: 'required',
            reason: 'compose_disabled',
            message: 'Required dependency "' + bare + '" of "' + parentName + '" is disabled on this machine.',
            fix: 'ask the user to re-enable "' + bare + '" with: gskills skills on ' + bare,
          });
          continue;
        }
        if (selectedMap.has(bare)) {
          const childMeta = metaOf(bare);
          if (childMeta?.deprecated) {
            warn({
              code: 'GSKILLS_COMPOSE_BLOCKED',
              skill: parentName,
              child: bare,
              mode: 'required',
              reason: 'compose_deprecated',
              message: 'Required dependency "' + bare + '" of "' + parentName + '" is marked deprecated.',
              fix: childMeta.replacedBy ? 'Update composes: in "' + parentName + '" to use "' + childMeta.replacedBy + '" instead.' : 'Remove deprecated dependency "' + bare + '" from composes: in "' + parentName + '".',
            });
          } else if (!parentMeta.ownerOnly && childMeta?.ownerOnly) {
            warn({
              code: 'GSKILLS_COMPOSE_BLOCKED',
              skill: parentName,
              child: bare,
              mode: 'required',
              reason: 'compose_audience_blocked',
              message: 'Required dependency "' + bare + '" of "' + parentName + '" is restricted to audience: owner.',
              fix: 'Add audience: owner to "' + parentName + '" or change "' + bare + '" to mode: optional.',
            });
          }
          if (!visited.has(bare)) { visited.add(bare); queue.push(bare); }
          continue;
        }

        if (childItem) {
          const effProfile = profile ?? (standalone ? 'standalone' : 'gbrain');
          if (isStandaloneProfile(effProfile) && childBrainMode === 'required') {
            warn({
              code: 'GSKILLS_COMPOSE_BRAIN_INCOMPATIBLE',
              skill: parentName,
              child: bare,
              mode: 'required',
              ...(childSet ? { set: childSet } : {}),
              message: 'Skill "' + parentName + '" requires "' + bare + '", which requires a linked GBrain (brain_mode: required) and cannot be installed standalone.',
              fix: 'ask the user to run: gskills link-brain',
            });
            continue;
          }
          if (isRemoteProfile(effProfile) && modes?.[bare]) {
            const remCheck = isSkillEligibleForProfile(bare, modes[bare], { profile: effProfile, remoteCaps, includeHostOnly, explicitSkills });
            if (!remCheck.eligible) {
              if (remCheck.reason === 'host_only') {
                warn({
                  code: 'GSKILLS_REMOTE_HOST_ONLY_DEPENDENCY',
                  skill: parentName,
                  child: bare,
                  mode: 'required',
                  reason: 'host_only',
                  ...(childSet ? { set: childSet } : {}),
                  message: 'Skill "' + parentName + '" requires host-only skill "' + bare + '", which is skipped by default under install_profile: "remote".',
                  fix: 'Re-run with --include-host-only (or gskills add ' + bare + '), or remove "' + parentName + '".',
                });
              } else {
                warn({
                  code: 'GSKILLS_COMPOSE_BRAIN_INCOMPATIBLE',
                  skill: parentName,
                  child: bare,
                  mode: 'required',
                  reason: remCheck.reason,
                  ...(childSet ? { set: childSet } : {}),
                  message: 'Skill "' + parentName + '" requires "' + bare + '", which is not admissible under the active remote GBrain grant (' + remCheck.reason + ').',
                  fix: 'Request a grant covering the required operations or drop "' + parentName + '".',
                });
              }
              continue;
            }
          }
          if (childRemoved) {
            warn({
              code: 'GSKILLS_COMPOSE_MISSING',
              skill: parentName,
              child: bare,
              mode: 'required',
              ...(childSet ? { set: childSet } : {}),
              message: 'Skill "' + parentName + '" requires "' + bare + '", whose set "' + childSet + '" is being removed.',
              fix: 'ask the user to run: gskills add ' + childSet,
            });
            continue;
          }

          selectedMap.set(bare, childItem);
          if (!initialNames.has(bare)) {
            if (!addedByChild.has(bare)) addedByChild.set(bare, new Set());
            addedByChild.get(bare).add(parentName);
            added.push({
              skill: parentName,
              child: bare,
              ...(childSet ? { set: childSet } : {}),
              mode: 'required',
              reason: 'transitive_required_closure',
              applied,
            });
          }
          const childMeta = metaOf(bare);
          if (childMeta?.deprecated) {
            warn({
              code: 'GSKILLS_COMPOSE_BLOCKED',
              skill: parentName,
              child: bare,
              mode: 'required',
              reason: 'compose_deprecated',
              message: 'Required dependency "' + bare + '" of "' + parentName + '" is marked deprecated.',
              fix: childMeta.replacedBy ? 'Update composes: in "' + parentName + '" to use "' + childMeta.replacedBy + '" instead.' : 'Remove deprecated dependency "' + bare + '" from composes: in "' + parentName + '".',
            });
          } else if (!parentMeta.ownerOnly && childMeta?.ownerOnly) {
            warn({
              code: 'GSKILLS_COMPOSE_BLOCKED',
              skill: parentName,
              child: bare,
              mode: 'required',
              reason: 'compose_audience_blocked',
              message: 'Required dependency "' + bare + '" of "' + parentName + '" is restricted to audience: owner.',
              fix: 'Add audience: owner to "' + parentName + '" or change "' + bare + '" to mode: optional.',
            });
          }
          if (!visited.has(bare)) { visited.add(bare); queue.push(bare); }
          continue;
        }

        if (installedOnDisk) {
          if (!visited.has(bare)) { visited.add(bare); queue.push(bare); }
          continue;
        }

        warn({
          code: 'GSKILLS_COMPOSE_MISSING',
          skill: parentName,
          child: bare,
          mode: 'required',
          message: 'Skill "' + parentName + '" requires "' + bare + '", which is not in this release or installed on disk.',
          fix: 'ask the user to install "' + bare + '" (or add it with: gskills mine add <folder>)',
        });
      } else {
        // Optional dependency: never silently force-install an unselected set or skill.
        // Traverse already-selected/on-disk optionals now, and defer missing/uninstalled
        // advisories until required closure completes so later-required shared targets
        // do not emit a stale advisory.
        if (!childDisabled && (selectedMap.has(bare) || installedOnDisk)) {
          if (!visited.has(bare)) { visited.add(bare); queue.push(bare); }
          continue;
        }
        deferredOptionals.push({ parentName, bare, childItem, childSet, childBrainMode, childDisabled, installedOnDisk });
      }
    }
  }

  for (const opt of deferredOptionals) {
    const { parentName, bare, childItem, childSet, childBrainMode, childDisabled, installedOnDisk } = opt;
    if (childDisabled) {
      warn({
        code: 'GSKILLS_COMPOSE_OPTIONAL_UNINSTALLED',
        skill: parentName,
        child: bare,
        mode: 'optional',
        message: 'Optional dependency "' + bare + '" of "' + parentName + '" is disabled and was not re-enabled.',
        fix: 'optional dependency; to enable it later, ask the user to run: gskills skills on ' + bare,
      });
      continue;
    }
    if (selectedMap.has(bare) || installedOnDisk) continue;
    if (childItem && standalone && childBrainMode === 'required') {
      warn({
        code: 'GSKILLS_COMPOSE_BRAIN_INCOMPATIBLE',
        skill: parentName,
        child: bare,
        mode: 'optional',
        ...(childSet ? { set: childSet } : {}),
        message: 'Optional dependency "' + bare + '" of "' + parentName + '" requires a linked GBrain and was not installed.',
        fix: 'optional dependency; to enable it later, ask the user to run: gskills link-brain',
      });
    } else if (childItem && childSet) {
      warn({
        code: 'GSKILLS_COMPOSE_OPTIONAL_UNINSTALLED',
        skill: parentName,
        child: bare,
        mode: 'optional',
        set: childSet,
        message: 'Optional dependency "' + bare + '" of "' + parentName + '" (set "' + childSet + '") is not installed and was not auto-added.',
        fix: 'optional dependency; to install it explicitly, ask the user to run: gskills add ' + childSet,
      });
    } else {
      warn({
        code: 'GSKILLS_COMPOSE_OPTIONAL_UNINSTALLED',
        skill: parentName,
        child: bare,
        mode: 'optional',
        message: 'Optional dependency "' + bare + '" of "' + parentName + '" is not installed.',
        fix: 'optional dependency; install "' + bare + '" separately if you want it available',
      });
    }
  }

  return {
    skills: [...selectedMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    added,
    composedFor: Object.fromEntries([...addedByChild.entries()].map(([k, v]) => [k, [...v].sort()])),
    warnings,
    applied,
  };
}

// Checks post-plan harness skips/collisions and upgrade removals for required composed dependencies.
export function checkBlockedClosureWarnings(
  installingSkills,
  { existing = new Map(), harnesses = {}, skipped = [], removed = [], kept = [], dryRun = false } = {},
) {
  const applied = !dryRun;
  const installingNames = new Set((installingSkills ?? []).map((s) => s.name));
  const skippedNames = new Set((skipped ?? []).map((s) => (typeof s === 'string' ? s : s.name)));
  const removedNames = new Set((removed ?? []).map((s) => (typeof s === 'string' ? s : s.name)));
  const keptByName = new Map((kept ?? []).filter((k) => k?.name && k?.dir).map((k) => [k.name, k]));
  const harnessNames = Object.keys(harnesses ?? {});
  const warnings = [];
  const seen = new Set();

  const parentsToCheck = [];
  const seenParent = new Set();
  for (const s of installingSkills ?? []) {
    if (seenParent.has(s.name)) continue;
    seenParent.add(s.name);
    // When the installer keeps the user's edited copy on disk, inspect the kept SKILL.md rather than the release copy.
    parentsToCheck.push(keptByName.get(s.name) ?? s);
  }
  for (const [name, k] of keptByName) {
    if (seenParent.has(name) || removedNames.has(name)) continue;
    seenParent.add(name);
    parentsToCheck.push(k);
  }

  for (const s of parentsToCheck) {
    const meta = readSkillComposeMetaSafe(s.dir, s.name);
    if (!meta?.composes?.length) continue;
    for (const entry of meta.composes) {
      if (entry.mode !== 'required') continue;
      const bare = stripGskPrefix(entry.skill);
      if (removedNames.has(bare) && !installingNames.has(bare)) {
        const key = s.name + '\0' + bare + '\0removed';
        if (!seen.has(key)) {
          seen.add(key);
          warnings.push({
            code: 'GSKILLS_COMPOSE_MISSING',
            skill: s.name,
            child: bare,
            mode: 'required',
            reason: 'removed_in_upgrade',
            applied,
            message: 'Required dependency "' + bare + '" of "' + s.name + '" is being removed by this upgrade and is not in the new release.',
            fix: 'Reinstall "' + bare + '" (or add it locally with: gskills mine add <folder>) before using "' + s.name + '".',
          });
        }
        continue;
      }
      if (skippedNames.has(bare)) {
        const key = s.name + '\0' + bare + '\0skipped';
        if (!seen.has(key)) {
          seen.add(key);
          warnings.push({
            code: 'GSKILLS_COMPOSE_BLOCKED',
            skill: s.name,
            child: bare,
            mode: 'required',
            reason: 'duplicate_skipped',
            applied,
            message: 'Required dependency "' + bare + '" of "' + s.name + '" was skipped because another copy already exists on every target harness.',
            fix: 'Verify the existing copy of "' + bare + '" satisfies "' + s.name + '", or remove the duplicate copy and re-run the install.',
          });
        }
        continue;
      }
      for (const h of harnessNames) {
        const shadowed = (existing.get(bare) ?? []).some((e) => e.harness === h);
        if (shadowed) {
          const key = s.name + '\0' + bare + '\0' + h;
          if (!seen.has(key)) {
            seen.add(key);
            warnings.push({
              code: 'GSKILLS_COMPOSE_BLOCKED',
              skill: s.name,
              child: bare,
              mode: 'required',
              harness: h,
              reason: 'shadowed_on_harness',
              applied,
              message: 'Required dependency "' + bare + '" of "' + s.name + '" was left out on ' + h + ' because another copy already exists there.',
              fix: 'Verify the existing copy of "' + bare + '" on ' + h + ' is compatible, or remove it and re-run the install.',
            });
          }
        }
      }
    }
  }
  return warnings;
}

// Read-only installed-state composition check for gskills status, doctor and
// sync. It reports only skills gskills installed: a person's own skill in the
// same folder is still read, because a gskills skill may compose it, and
// `gskills mine lint` checks it when they ask.
export function checkInstalledComposeClosure(paths, state, { appDir = null, env = process.env } = {}) {
  const warnings = [];
  let configInvalid = null;

  let customLimits = null;
  const runtime = state ? resolverRuntime(paths, state, env) : null;
  const configFile = runtime?.paths?.configFile ?? path.join(state?.resolver_state_root ?? paths.gskills, 'config.json');
  let section = null;
  if (fs.existsSync(configFile)) {
    try {
      const doc = readJson(configFile, null);
      if (doc?.skills?.resolver && typeof doc.skills.resolver === 'object' && !Array.isArray(doc.skills.resolver)) {
        section = doc.skills.resolver;
      }
    } catch {}
  }
  const harnessKeys = Object.keys(state?.harnesses ?? {});
  if (section || harnessKeys.length > 0) {
    const cfgObj = section ?? {};
    const harnessesToCheck = [undefined, ...harnessKeys];
    let validGlobal = null;
    const enabledHarnessSettings = [];
    for (const h of harnessesToCheck) {
      const cs = composeSettings(cfgObj, h);
      if (cs.invalid) {
        configInvalid = cs.invalid;
        warnings.push({
          code: 'compose_config_invalid',
          skill: null,
          child: null,
          applied: true,
          message: 'Invalid composition setting in ' + configFile + ': ' + cs.invalid + '. Composition is disabled; the rest of the resolver still runs.',
          fix: 'Fix or remove invalid skills.resolver.compose_* keys in ' + configFile + '.',
        });
        break;
      }
      if (h === undefined) validGlobal = cs;
      else if (!cs.disabled) enabledHarnessSettings.push(cs);
    }
    if (!configInvalid) {
      const active = enabledHarnessSettings.length > 0
        ? enabledHarnessSettings
        : validGlobal && !validGlobal.disabled
          ? [validGlobal]
          : [];
      if (active.length > 0) {
        // Apply Math.min for fields explicitly configured under skills.resolver (globally
        // or under per_harness); otherwise take Math.max across active harnesses so real
        // installs with unrelated resolver keys (enabled, session_token_budget, dirs) behave
        // identically to unconfigured installs on mixed hosts while enforcing single-harness defaults.
        const hasExplicitKey = (key) => {
          if (cfgObj[key] !== undefined) return true;
          const per = cfgObj.per_harness;
          if (per && typeof per === 'object' && !Array.isArray(per)) {
            for (const h of harnessKeys) {
              if (per[h] && typeof per[h] === 'object' && !Array.isArray(per[h]) && per[h][key] !== undefined) return true;
            }
          }
          return false;
        };
        const reduceDepth = hasExplicitKey('compose_max_depth') ? Math.min : Math.max;
        const reduceChildren = hasExplicitKey('compose_max_children') ? Math.min : Math.max;
        const reduceBudget = hasExplicitKey('compose_skill_token_budget') ? Math.min : Math.max;
        customLimits = {
          maxDepth: reduceDepth(...active.map((c) => c.maxDepth)),
          maxChildren: reduceChildren(...active.map((c) => c.maxChildren)),
          tokenBudget: reduceBudget(...active.map((c) => c.skillTokenBudget)),
        };
      }
    }
  }

  const activeHarnesses = Object.keys(state?.harnesses ?? {}).filter((h) => state.harnesses[h]?.status !== 'failed');
  const onGrokBotOnly = activeHarnesses.length > 0 && activeHarnesses.every((h) => h === 'grok-bot');
  const gbRec = onGrokBotOnly ? state?.harnesses?.['grok-bot'] : null;
  const gbWf = typeof gbRec?.workflows_dir === 'string' && gbRec.workflows_dir ? gbRec.workflows_dir : null;
  const gbWfSt = gbWf ? fs.lstatSync(gbWf, { throwIfNoEntry: false }) : null;
  const inspectRoot = onGrokBotOnly && gbWfSt && !gbWfSt.isSymbolicLink() && gbWfSt.isDirectory() ? gbWf : paths.skills;
  const installedRecords = loadSkillsFromDirs(inspectRoot, { rootDir: inspectRoot === gbWf ? gbWf : paths.gskills });
  const record = inspectRoot === gbWf ? gbRec.installed : state?.skills;
  const installedNames = record ? new Set(Object.keys(record)) : null;
  const composableParents = installedRecords.filter((r) => {
    if (installedNames && !installedNames.has(r.slug)) return false;
    const m = parseSkillComposeMeta(r.text, { filePath: r.path, slug: r.slug });
    return m.hasComposes || m.hasUses;
  });

  if (composableParents.length === 0) {
    return {
      ok: warnings.length === 0,
      composable_skills: 0,
      config_invalid: configInvalid,
      warnings,
    };
  }

  const srcDir = appDir ?? paths.app;
  let sets = null;
  let modes = null;
  if (srcDir && fs.existsSync(path.join(srcDir, 'sets.json'))) {
    try { sets = loadSets(srcDir, state); } catch {}
  }
  if (srcDir && fs.existsSync(path.join(srcDir, 'brain-modes.json'))) {
    try { modes = readJson(path.join(srcDir, 'brain-modes.json'), null)?.skills ?? null; } catch {}
  }
  const standalone = isStandaloneProfile(state);
  const remote = isRemoteProfile(state);
  const validation = validateComposeGraph(installedRecords, {
    aliasMode: 'warn',
    checkDuplication: false,
    ...(installedNames ? { targetSlugs: installedNames } : {}),
    ...(customLimits ? { limits: customLimits } : {}),
  });

  for (const f of validation.findings) {
    if (f.code === 'composes/dangling') {
      const child = f.child;
      const isOptional = f.mode === 'optional';
      const inBrainOnly = standalone && modes?.[child]?.brain_mode === 'required';
      const inRemoteHostOnly = remote && !isOptional && (modes?.[child]?.remote_status === 'host-only' || modes?.[child]?.remote_mcp?.supported === false);
      const childSet = sets && Object.values(sets).some((s) => s.skills?.includes(child)) ? setOf(sets, child) : null;
      warnings.push({
        code: inRemoteHostOnly
          ? 'GSKILLS_REMOTE_HOST_ONLY_DEPENDENCY'
          : inBrainOnly
            ? 'GSKILLS_COMPOSE_BRAIN_INCOMPATIBLE'
            : isOptional
              ? 'GSKILLS_COMPOSE_OPTIONAL_UNINSTALLED'
              : 'GSKILLS_COMPOSE_MISSING',
        skill: f.skill,
        child,
        mode: isOptional ? 'optional' : 'required',
        ...(isOptional ? { advisory: true } : {}),
        applied: true,
        message: f.message,
        fix: inRemoteHostOnly
          ? 'Re-run with --include-host-only (or ' + homeCommand(paths, env, 'add ' + child) + '), or remove "' + f.skill + '".'
          : inBrainOnly
            ? (onGrokBotOnly
              ? (() => {
                  const childMode = modes?.[child];
                  if (childMode?.remote_mcp?.supported !== true) {
                    const hostHint = 'Use a local host harness with local GBrain in a separate home (GSKILLS_HOME=<other-home> install.mjs --harness codex) or add one alongside Grok Bot (' + checkoutInstallCommand(paths, env, '--harness grok-bot,codex --install-profile gbrain') + ').';
                    return isOptional ? 'optional host-only dependency (unsupported on Grok Bot); ' + hostHint : 'host-only dependency (unsupported on Grok Bot); ' + hostHint;
                  }
                  const cliOnly = childMode?.remote_mcp?.requires_gbrain_cli === true;
                  const gbCmd = checkoutInstallCommand(paths, env, '--harness grok-bot --with-brain --gbrain-bin <launcher>') + (cliOnly ? ' (or --gbrain-root <dir>)' : ' (or --brain-bridge <path>)');
                  if (gbRec?.with_brain) {
                    if (cliOnly && gbRec.brain_adapter === 'mcp-bridge') {
                      return (isOptional ? 'optional dependency requires the gbrain CLI on Grok Bot; ' : 'requires the gbrain CLI on Grok Bot; ') + 'run: ' + gbCmd;
                    }
                    return (isOptional ? 'optional dependency is missing required remote GBrain ops on Grok Bot; ' : 'missing required remote GBrain ops on Grok Bot; ') + 'expand the remote grant and run: ' + checkoutInstallCommand(paths, env, '--harness grok-bot --with-brain');
                  }
                  return isOptional
                    ? 'optional dependency; to enable remote-compatible brain skills on Grok Bot, run: ' + gbCmd
                    : 'run: ' + gbCmd;
                })()
              : (isOptional ? 'optional dependency; to enable it later, ask the user to run: ' + homeCommand(paths, env, 'link-brain') : 'ask the user to run: ' + homeCommand(paths, env, 'link-brain')))
            : childSet
              ? (isOptional ? 'optional dependency; to install it explicitly, ask the user to run: ' + homeCommand(paths, env, 'add ' + childSet) : 'ask the user to run: ' + homeCommand(paths, env, 'add ' + childSet))
              : f.fix,
      });
    } else if (
      f.code === 'composes/cycle' ||
      f.code === 'composes/deprecated' ||
      f.code === 'composes/audience-closure' ||
      f.code === 'composes/trust-boundary' ||
      f.code === 'composes/schema' ||
      f.code === 'composes/duplicate' ||
      f.code === 'composes/section-missing' ||
      f.code === 'composes/depth' ||
      f.code === 'composes/children' ||
      f.code === 'composes/tokens'
    ) {
      // A skill of the person's own, or one they changed, keeps its headings, so
      // a missing section is theirs to know about and no repair waits for it.
      const theirs = f.code === 'composes/section-missing' && record && (!record[f.child] || 'base' in record[f.child]);
      warnings.push({
        code: 'GSKILLS_COMPOSE_BLOCKED',
        skill: f.skill,
        child: f.child ?? f.skill,
        reason: f.code,
        ...(theirs ? { advisory: true } : {}),
        applied: true,
        message: f.message,
        fix: theirs ? 'Nothing to do: your "' + f.child + '" stays as it is.' : f.fix,
      });
    }
  }

  return {
    ok: warnings.every((w) => w.advisory === true),
    composable_skills: composableParents.length,
    config_invalid: configInvalid,
    warnings,
  };
}
