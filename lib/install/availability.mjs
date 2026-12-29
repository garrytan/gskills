import fs from 'node:fs';
import path from 'node:path';
import { readEnv } from '../env.mjs';
import { GskillsError } from './errors.mjs';
import { hasLocalGbrain, isRemoteProfile, isSkillEligibleForProfile, isStandaloneProfile, normalizeInstallProfile, VALID_INSTALL_PROFILES } from './profile.mjs';
import { selectedSets, setOf, setsFor } from './sets.mjs';
import { assertNoSymlinkSegments, checkoutInstallCommand, homeCommand, readRegularFileBounded, shellQuote, which } from './util.mjs';

export const PDF_ENGINES = Object.freeze(['typst', 'weasyprint', 'wkhtmltopdf', 'xelatex', 'lualatex', 'pdflatex', 'tectonic']);

const PDF_ENGINE_SET = new Set(PDF_ENGINES);
const PDF_SKILLS = new Set(['render-pdf', 'compendium-export', 'book-mirror', 'book-mirror-synthesis']);
const READ_ONLY_RECOVERY = 'Nothing was changed; this command only reads.';
const METADATA_MAX_BYTES = 4 << 20;
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const REMOTE_REASON_MAP = Object.freeze({
  host_only: { kind: 'remote_host_only', reason: 'remote_host_only' },
  missing_ops: { kind: 'remote_missing_ops', reason: 'remote_missing_ops' },
  write_not_granted: { kind: 'remote_write_not_granted', reason: 'remote_write_not_granted' },
  write_prefix_fenced: { kind: 'remote_write_prefix_fenced', reason: 'remote_write_prefix_fenced' },
  capabilities_unknown: { kind: 'remote_capabilities_unknown', reason: 'remote_capabilities_unknown' },
  remote_metadata_missing: { kind: 'remote_metadata_missing', reason: 'remote_metadata_missing' },
});

function metadataError(file, kind, cause, { paths = null, env = process.env } = {}) {
  const reinstallExplicit = checkoutInstallCommand(paths, env, '--harness <list> --yes');
  const reinstallClean = checkoutInstallCommand(paths, env, '--yes');
  const fix = kind === 'state'
    ? 'Inspect and repair ' + file + ', or reinstall from a clean gskills checkout with your explicit install flags (for example: ' + reinstallExplicit + ').'
    : 'Restore ' + file + ' from a clean gskills checkout (or reinstall from a clean checkout with: ' + reinstallClean + ').';
  return new GskillsError('GSKILLS_METADATA_UNREADABLE', 'Metadata file ' + file + ' (' + kind + ') is unreadable or malformed (' + cause + ').', {
    side: 'none',
    retries: 0,
    exit: 1,
    recovery: READ_ONLY_RECOVERY,
    fix,
    context: { metadata_kind: kind, file, cause },
  });
}

function validateSchema(doc, kind) {
  if (!isObj(doc)) return 'expected a JSON object';
  if (kind === 'state') {
    if (doc.harnesses !== undefined) {
      if (!isObj(doc.harnesses)) return 'invalid harnesses field';
      for (const rec of Object.values(doc.harnesses)) {
        if (!isObj(rec)) return 'invalid harness record';
        if (rec.selected_sets != null && (!Array.isArray(rec.selected_sets) || !rec.selected_sets.every((s) => typeof s === 'string'))) return 'invalid harness selected_sets field';
        if (rec.installed != null && !isObj(rec.installed)) return 'invalid harness installed field';
        if (rec.skipped != null && !isObj(rec.skipped)) return 'invalid harness skipped field';
        if (rec.workflows_dir != null && typeof rec.workflows_dir !== 'string') return 'invalid harness workflows_dir field';
      }
    }
    if (doc.skills !== undefined && !isObj(doc.skills)) return 'invalid skills field';
    if (doc.sets !== undefined && !Array.isArray(doc.sets)) return 'invalid sets field';
    if (doc.disabled_skills !== undefined && !Array.isArray(doc.disabled_skills)) return 'invalid disabled_skills field';
    if (doc.resolver_state_root != null && typeof doc.resolver_state_root !== 'string') return 'invalid resolver_state_root field';
    if (doc.gbrain_bin != null && typeof doc.gbrain_bin !== 'string') return 'invalid gbrain_bin field';
    if (doc.explicit_skills != null && (!Array.isArray(doc.explicit_skills) || !doc.explicit_skills.every((s) => typeof s === 'string'))) return 'invalid explicit_skills field';
    if (doc.remote_skipped != null && (!Array.isArray(doc.remote_skipped) || !doc.remote_skipped.every((s) => isObj(s) && (s.name == null || typeof s.name === 'string') && (s.reason == null || typeof s.reason === 'string') && (s.missing_ops == null || (Array.isArray(s.missing_ops) && s.missing_ops.every((op) => typeof op === 'string')))))) return 'invalid remote_skipped field';
    if (doc.install_profile != null && !VALID_INSTALL_PROFILES.has(doc.install_profile)) return 'invalid install_profile field';
    return null;
  }
  if (kind === 'sets') {
    if (!isObj(doc.sets)) return 'missing or invalid sets map';
    for (const v of Object.values(doc.sets)) {
      if (!isObj(v) || !Array.isArray(v.skills) || !v.skills.every((s) => typeof s === 'string')) return 'invalid set entry';
    }
    return null;
  }
  if (kind === 'brain-modes') {
    if (!isObj(doc.skills)) return 'missing or invalid skills map';
    for (const v of Object.values(doc.skills)) {
      if (!isObj(v)) return 'invalid brain-modes entry';
    }
  }
  return null;
}

function readFailureCause(res) {
  if (res.reason === 'symlink') return 'symbolic link refused';
  if (res.reason === 'permission_denied') return 'permission denied';
  if (res.reason === 'too_large') return 'file too large';
  if (res.reason === 'fifo' || res.reason === 'directory' || res.reason === 'not_regular_file') return 'expected regular file';
  if (res.reason === 'missing') return 'missing file';
  const c = typeof res.code === 'string' ? res.code.replace(/[^A-Z0-9_]/gi, '') : '';
  return c ? 'I/O error (' + c + ')' : 'unreadable file';
}

export function readMetadataFile(file, kind, { optional = false, paths = null, env = process.env, rootDir = null } = {}) {
  if (rootDir) {
    try {
      assertNoSymlinkSegments(rootDir, file);
    } catch (e) {
      const cause = e?.code === 'ERR_SYMLINK_SEGMENT'
        ? 'symbolic link refused'
        : e?.code === 'ERR_PATH_ESCAPE'
          ? 'path outside expected root'
          : (e?.code === 'EACCES' || e?.code === 'EPERM')
            ? 'permission denied'
            : readFailureCause({ reason: 'io_error', code: e?.code });
      throw metadataError(file, kind, cause, { paths, env });
    }
  }
  const res = readRegularFileBounded(file, { maxBytes: METADATA_MAX_BYTES, encoding: 'utf8' });
  if (!res.ok) {
    if (res.reason === 'missing' && optional) return null;
    throw metadataError(file, kind, readFailureCause(res), { paths, env });
  }
  let doc;
  try { doc = JSON.parse(res.text); } catch {
    throw metadataError(file, kind, 'invalid JSON syntax', { paths, env });
  }
  const bad = validateSchema(doc, kind);
  if (bad) throw metadataError(file, kind, bad, { paths, env });
  return doc;
}

export function loadInstallMetadata(paths, srcDir, { requireState = false, env = process.env } = {}) {
  const state = readMetadataFile(paths.state, 'state', { optional: true, paths, env, rootDir: paths?.gskills ?? null });
  if (!state && requireState) {
    throw new GskillsError('GSKILLS_NOT_INSTALLED', 'gskills is not installed for this user (' + paths.state + ' is missing).', {
      side: 'none',
      recovery: READ_ONLY_RECOVERY,
      fix: 'Run ' + checkoutInstallCommand(paths, env) + ' from a gskills checkout.',
    });
  }
  let sets = null;
  let brainModes = null;
  let catalogSkillNames = null;
  if (srcDir) {
    const setsDoc = readMetadataFile(path.join(srcDir, 'sets.json'), 'sets', { optional: true, paths, env });
    sets = setsDoc ? setsFor(setsDoc.sets, state) : { default: { description: 'The skills every install gets.', skills: [] } };
    const modesDoc = readMetadataFile(path.join(srcDir, 'brain-modes.json'), 'brain-modes', { optional: true, paths, env });
    brainModes = modesDoc ? modesDoc.skills : null;
    const skillsRoot = path.join(srcDir, 'skills');
    if (fs.existsSync(skillsRoot)) {
      try {
        catalogSkillNames = new Set(fs.readdirSync(skillsRoot, { withFileTypes: true }).filter((e) => e.isDirectory() && fs.existsSync(path.join(skillsRoot, e.name, 'SKILL.md'))).map((e) => e.name));
      } catch {}
    }
  }
  return { state, sets, brainModes, catalogSkillNames };
}

export const stripSkillNamespace = (t) => { const s = String(t ?? '').trim(); return s.startsWith('gsk:') ? s.slice(4) : s; };

export function isGrokBotOnlyState(state) {
  const active = Object.keys(state?.harnesses ?? {}).filter((h) => state.harnesses[h]?.status !== 'failed');
  return active.length > 0 && active.every((h) => h === 'grok-bot');
}

export function grokBotWithBrainFix(modeEntry = null, { paths = null, env = process.env } = {}) {
  const base = checkoutInstallCommand(paths, env, '--harness grok-bot --with-brain --gbrain-bin <launcher>');
  return modeEntry?.remote_mcp?.requires_gbrain_cli === true
    ? base + '   (or --gbrain-root <dir>)'
    : base + '   (or --brain-bridge <path>)';
}

export function inspectSkillReadiness(rawTarget, { env = process.env } = {}) {
  const slug = stripSkillNamespace(rawTarget);
  if (!PDF_SKILLS.has(slug)) return null;
  const rawEngine = readEnv('GSKILLS_PDF_ENGINE', { env });
  const engine = rawEngine || 'typst';
  const engine_source = rawEngine ? 'GSKILLS_PDF_ENGINE' : 'default';
  if (!PDF_ENGINE_SET.has(engine)) {
    return { status: 'misconfigured', ready: false, skill: slug, engine, engine_source, supported_engines: [...PDF_ENGINES], missing: [], message: 'Skill "' + slug + '" routes normally, but GSKILLS_PDF_ENGINE=' + JSON.stringify(engine) + ' is unknown; use one of: ' + PDF_ENGINES.join(', ') + '.', fix: 'Set GSKILLS_PDF_ENGINE to one of: ' + PDF_ENGINES.join(', ') + ' (or unset it to use typst).' };
  }
  const missing = ['pandoc', engine].filter((b) => !which(b, env));
  return missing.length
    ? { status: 'missing_prerequisites', ready: false, skill: slug, engine, engine_source, supported_engines: [...PDF_ENGINES], missing, message: 'Skill "' + slug + '" routes normally, but PDF rendering needs ' + missing.join(' and ') + ' on PATH (engine: ' + engine + ').', fix: 'Install ' + missing.join(' and ') + ' on PATH' + (missing.includes(engine) ? ', or set GSKILLS_PDF_ENGINE to another supported engine (' + PDF_ENGINES.join(', ') + ')' : '') + '.' }
    : { status: 'ready', ready: true, skill: slug, engine, engine_source, supported_engines: [...PDF_ENGINES], missing: [], message: 'PDF prerequisites present on PATH: pandoc and ' + engine + '.', fix: null };
}

export function inspectSkillAvailability(rawTarget, { state = null, sets = null, brainModes = null, catalogSkillNames = null, inspectedView = 'installed', dirs = [], catalog = null, harness = null, presentInView = false, paths = null, env = process.env } = {}) {
  const target = String(rawTarget ?? '').trim();
  const slug = stripSkillNamespace(target);
  const runGskills = (sub) => homeCommand(paths, env, sub);
  const runInstall = (sub = '') => checkoutInstallCommand(paths, env, sub);
  const profile = state ? normalizeInstallProfile(state) : null;
  const activeHarnesses = Object.keys(state?.harnesses ?? {}).filter((h) => state.harnesses[h]?.status !== 'failed');
  const nonGrokActive = activeHarnesses.find((h) => h !== 'grok-bot');
  const effectiveHarness = harness ?? (isGrokBotOnlyState(state) ? 'grok-bot' : (nonGrokActive ?? activeHarnesses[0] ?? null));
  const targetingGrokBot = effectiveHarness === 'grok-bot';
  const gbRec = state?.harnesses?.['grok-bot'] ?? null;
  const readiness = inspectSkillReadiness(slug, { env });
  const scopeParts = [
    inspectedView === 'dir' && dirs.length ? 'dir ' + dirs.join(', ') : null,
    effectiveHarness ? 'harness ' + effectiveHarness : null,
    catalog ? 'catalog ' + catalog : null,
    profile ? 'profile ' + profile : null,
  ].filter(Boolean);
  const scope = scopeParts.length ? ' (' + scopeParts.join(', ') + ')' : '';

  const known = Boolean((sets && Object.values(sets).some((s) => Array.isArray(s?.skills) && s.skills.includes(slug))) || (brainModes && Object.hasOwn(brainModes, slug)) || catalogSkillNames?.has(slug));
  const skillSet = known && sets ? setOf(sets, slug) : null;
  const modeEntry = brainModes?.[slug] ?? null;
  const brainMode = modeEntry?.brain_mode ?? (known ? 'none' : null);
  const selectedSetNames = targetingGrokBot && gbRec
    ? (Array.isArray(gbRec.selected_sets) ? new Set(gbRec.selected_sets) : new Set(Object.keys(sets ?? {})))
    : selectedSets(sets, state);
  const setSelected = skillSet ? selectedSetNames.has(skillSet) : null;
  const isDisabled = Array.isArray(state?.disabled_skills) && state.disabled_skills.includes(slug);
  const skippedEntry = (Array.isArray(state?.skipped) ? state.skipped : []).find((x) => (typeof x === 'string' ? x : x?.name) === slug) ?? null;
  const isLeftOut = Boolean(effectiveHarness && Array.isArray(state?.skills?.[slug]?.left_out) && state.skills[slug].left_out.includes(effectiveHarness));
  const gbSkip = targetingGrokBot && isObj(gbRec?.skipped) && typeof gbRec.skipped[slug] === 'string' ? gbRec.skipped[slug] : null;
  const gbShadow = targetingGrokBot && ['reserved_name', 'preexisting_folder', 'unowned_existing', 'symlink_unsafe'].includes(gbSkip);
  const isGrokBotOnly = isGrokBotOnlyState(state);
  const grokInstaller = runInstall(isGrokBotOnly ? '--harness grok-bot' : '');
  const grokProfileFlag = isGrokBotOnly ? '' : isStandaloneProfile(profile) ? ' --standalone' : isRemoteProfile(profile) ? ' --install-profile remote' : '';
  const otherLocalHarnesses = activeHarnesses.filter((h) => h !== 'grok-bot');
  const reinstallSkillCmd = () => {
    if (targetingGrokBot && gbRec && (!Array.isArray(gbRec.selected_sets) || (skillSet && gbRec.selected_sets.includes(skillSet)))) {
      return grokInstaller + grokProfileFlag + (gbRec.with_brain ? ' --with-brain' : '') + ' --yes';
    }
    return runGskills('add ' + (state?.default_left_out?.includes(slug) ? slug : skillSet || slug) + ' --yes');
  };

  const base = { target, slug, known, view: inspectedView, profile, harness: effectiveHarness, catalog: catalog ?? null, set: skillSet, set_selected: setSelected, brain_mode: brainMode, remote_status: modeEntry?.remote_status ?? null, missing_ops: [], commands: [], preview_commands: [], ...(readiness ? { readiness } : {}) };

  if (inspectedView === 'dir') {
    return presentInView
      ? { ...base, status: 'available', reasons: [], message: 'Skill "' + target + '" is present in the inspected directory' + scope + '.', fix: null }
      : { ...base, status: 'not_in_dir', reasons: ['not_in_dir'], message: 'Skill "' + target + '" was not found in the inspected local directory' + scope + '.', fix: 'Add "' + slug + '/SKILL.md" under ' + (dirs[0] ?? '<skills-folder>') + ', pass the directory holding it via --dir <folder>, or omit --dir to inspect your installed catalog.' };
  }
  if (presentInView && !gbShadow) {
    if (isLeftOut) {
      const cmd = reinstallSkillCmd();
      return { ...base, status: 'host_shadowed', reasons: ['host_shadowed'], message: 'Skill "' + target + '" is installed in gskills, but left out on ' + effectiveHarness + ' because another copy exists there' + scope + '.', fix: 'Keep your existing ' + effectiveHarness + ' copy, or move/remove it outside host discovery and run: ' + cmd, commands: [cmd] };
    }
    return { ...base, status: 'available', reasons: [], message: 'Skill "' + target + '" is installed and available' + scope + '.', fix: null };
  }
  if (!known && !isDisabled && !skippedEntry && !gbSkip) {
    const setsCmd = runGskills('sets --skills');
    return { ...base, status: 'unknown', reasons: ['unknown_skill'], message: 'Skill "' + target + '" is not a known gskills skill' + scope + '.', fix: 'Run ' + setsCmd + ' to list all known sets and skills, or pass --dir <skills-folder> for a local skill.', commands: [setsCmd] };
  }
  if (skippedEntry || isLeftOut || gbShadow) {
    const where = Array.isArray(skippedEntry?.where) ? skippedEntry.where : (gbShadow && gbRec?.workflows_dir ? [path.join(gbRec.workflows_dir, slug)] : []);
    if (gbSkip === 'reserved_name') {
      const cmd = grokInstaller + ' --grok-bot-reserved ""';
      return { ...base, status: 'host_shadowed', reasons: ['host_shadowed'], where, message: 'Skill "' + target + '" is skipped on Grok Bot because "' + slug + '" is reserved' + scope + '.', fix: 'Keep your existing workflow, or clear custom reservations with: ' + cmd, commands: [cmd] };
    }
    const cmd = reinstallSkillCmd();
    const whereText = where.length ? ' at ' + where.join(', ') : '';
    return { ...base, status: 'host_shadowed', reasons: ['host_shadowed'], where, message: 'Skill "' + target + '" was skipped by gskills because another copy already exists on the host' + whereText + scope + '.', fix: 'Keep your host copy, or move/remove the conflicting copy' + whereText + ' and run: ' + cmd, commands: [cmd] };
  }

  const reasons = [];
  const clauses = [];
  const commands = [];
  const previewCommands = [];
  let missingOps = [];
  let brainKind = null;
  let extraFix = null;
  const needsSet = Boolean(skillSet && setSelected === false);
  if (isDisabled) {
    reasons.push('disabled');
    clauses.push('is disabled on this machine');
    commands.push(runGskills('skills on ' + slug));
  }

  if (state) {
    if (targetingGrokBot && brainMode === 'required') {
      if (modeEntry?.remote_mcp?.supported !== true) {
        brainKind = 'grok_bot_host_only_unsupported';
        reasons.push(brainKind);
        clauses.push('requires host-only GBrain commands and is not supported on Grok Bot');
        if (otherLocalHarnesses.length > 0) {
          extraFix = hasLocalGbrain(profile)
            ? 'Run "' + slug + '" on an active local GBrain harness (' + otherLocalHarnesses.join(', ') + ') instead of Grok Bot.'
            : 'Use a local host harness with local GBrain (link local GBrain on ' + otherLocalHarnesses.join(', ') + ', or install into a separate home with: GSKILLS_HOME=<other-home> install.mjs --harness codex) to run "' + slug + '".';
        } else {
          extraFix = 'Use a local host harness with local GBrain in a separate home (GSKILLS_HOME=<other-home> install.mjs --harness codex) or add one alongside Grok Bot (' + runInstall('--harness grok-bot,codex --install-profile gbrain') + ') to run "' + slug + '".';
        }
      } else if (!gbRec?.with_brain) {
        brainKind = 'grok_bot_with_brain_required';
        reasons.push(brainKind);
        clauses.push('requires remote GBrain access on Grok Bot (--with-brain is off)');
      } else if (gbSkip === 'requires_gbrain_cli_for_scripts' || (gbRec.brain_adapter === 'mcp-bridge' && modeEntry?.remote_mcp?.requires_gbrain_cli === true)) {
        brainKind = 'grok_bot_requires_gbrain_cli';
        reasons.push(brainKind);
        clauses.push('runs the gbrain CLI and requires --gbrain-bin instead of --brain-bridge');
      } else if (gbSkip === 'missing_brain_ops') {
        brainKind = 'remote_missing_ops';
        reasons.push(brainKind);
        const avail = new Set(Array.isArray(gbRec.brain_ops) ? gbRec.brain_ops : []);
        missingOps = (modeEntry?.remote_mcp?.required_ops ?? []).filter((op) => !avail.has(op));
        clauses.push('is missing required remote GBrain operations' + (missingOps.length ? ' (' + missingOps.join(', ') + ')' : ''));
        extraFix = 'Expand the remote GBrain grant' + (missingOps.length ? ' to include ' + missingOps.join(', ') : '') + ', then run: ' + grokInstaller + grokProfileFlag + ' --with-brain';
      }
    } else if (isStandaloneProfile(profile)) {
      const elig = isSkillEligibleForProfile(slug, modeEntry, { profile: 'standalone' });
      if (!elig.eligible && elig.reason === 'brain_required') {
        if (activeHarnesses.includes('openclaw')) {
          const isHostOnly = modeEntry?.remote_status === 'host-only' || modeEntry?.remote_mcp?.supported === false;
          const missingRemoteMeta = !modeEntry?.remote_mcp || typeof modeEntry.remote_mcp.supported !== 'boolean';
          if (missingRemoteMeta) {
            brainKind = 'openclaw_remote_metadata_missing';
            reasons.push('brain_required', 'remote_metadata_missing');
            clauses.push('requires a linked GBrain (brain_mode: required) and lacks audited remote metadata in brain-modes.json');
            extraFix = 'Upgrade to a gskills release with remote metadata in brain-modes.json, or use a local GBrain gateway install.';
          } else if (isHostOnly) {
            brainKind = 'openclaw_remote_host_only';
            reasons.push('brain_required', 'remote_host_only');
            clauses.push('requires a linked GBrain (brain_mode: required) and is host-only under install_profile: remote (skipped by default unless explicitly opted in)');
          } else {
            brainKind = 'brain_required';
            reasons.push('brain_required');
            clauses.push('requires a linked GBrain (brain_mode: required)');
            const linkSub = 'link-brain --install-profile remote --gbrain-bin <launcher>';
            commands.push(runGskills(linkSub + ' --yes'));
            previewCommands.push(runGskills(linkSub + ' --dry-run'));
          }
        } else {
          brainKind = 'brain_required';
          reasons.push('brain_required');
          clauses.push('requires a linked GBrain (brain_mode: required)');
          commands.push(runGskills('link-brain --yes'));
          previewCommands.push(runGskills('link-brain --dry-run'));
        }
      }
    } else if (isRemoteProfile(profile)) {
      const remoteSkip = (Array.isArray(state.remote_skipped) ? state.remote_skipped : []).find((x) => x?.name === slug) ?? null;
      const elig = isSkillEligibleForProfile(slug, modeEntry, { profile: 'remote', remoteCaps: state.remote_capabilities ?? null, includeHostOnly: Boolean(state.include_host_only), explicitSkills: state.explicit_skills ?? null });
      const remReason = !elig.eligible ? (elig.reason === 'capabilities_unknown' && remoteSkip?.reason ? remoteSkip.reason : elig.reason) : (remoteSkip?.reason ?? null);
      missingOps = [...new Set([...(elig.missing_ops ?? []), ...(remoteSkip?.missing_ops ?? [])])];
      if (remReason === 'host_only') {
        brainKind = REMOTE_REASON_MAP.host_only.kind;
        reasons.push(REMOTE_REASON_MAP.host_only.reason);
        clauses.push('is host-only and skipped by default under install_profile: remote');
      } else if (remReason) {
        const mapped = Object.hasOwn(REMOTE_REASON_MAP, remReason) ? REMOTE_REASON_MAP[remReason] : {
          kind: remReason.startsWith('remote_') ? remReason : 'remote_' + remReason,
          reason: remReason.startsWith('remote_') ? remReason : 'remote_' + remReason,
        };
        brainKind = mapped.kind;
        reasons.push(mapped.reason);
        const desc = {
          missing_ops: 'requires remote GBrain operations not in the current grant' + (missingOps.length ? ' (' + missingOps.join(', ') + ')' : ''),
          write_not_granted: 'requires write scope and write_source on the remote GBrain grant',
          write_prefix_fenced: 'requires unconstrained writes outside fenced remote prefixes',
          capabilities_unknown: 'cannot be admitted until remote GBrain capabilities are verified',
          remote_metadata_missing: 'lacks audited remote metadata in brain-modes.json',
        };
        clauses.push((Object.hasOwn(desc, remReason) ? desc[remReason] : null) ?? 'is not eligible under install_profile: remote (' + remReason + ')');
        const linkRemoteYes = runGskills('link-brain --install-profile remote --yes');
        extraFix = remReason === 'capabilities_unknown'
          ? (state.gbrain_bin ? shellQuote(state.gbrain_bin) + ' whoami --json && ' : '') + linkRemoteYes
          : remReason === 'remote_metadata_missing'
            ? 'Upgrade to a gskills release with remote metadata in brain-modes.json, or use a local GBrain install.'
            : 'Update the remote GBrain grant, then run: ' + linkRemoteYes;
      }
    }
  }

  if (needsSet) {
    reasons.push('set_not_selected');
    clauses.push('belongs to the unselected "' + skillSet + '" set');
    const skipDeadEndSetAdd =
      brainKind === 'grok_bot_with_brain_required'
      || brainKind === 'grok_bot_requires_gbrain_cli'
      || brainKind === 'remote_host_only'
      || brainKind === 'openclaw_remote_host_only'
      || brainKind === 'openclaw_remote_metadata_missing'
      || brainKind === 'remote_metadata_missing'
      || (brainKind === 'grok_bot_host_only_unsupported' && (isGrokBotOnly || !hasLocalGbrain(profile)));
    if (!skipDeadEndSetAdd) {
      commands.push(runGskills('add ' + skillSet + ' --yes'));
      previewCommands.push(runGskills('add ' + skillSet + ' --dry-run'));
    }
  }

  let fix;
  if (brainKind === 'grok_bot_with_brain_required') {
    const setFlag = needsSet ? ' --set ' + skillSet : '';
    const cliOnly = modeEntry?.remote_mcp?.requires_gbrain_cli === true;
    if (!isGrokBotOnly && hasLocalGbrain(profile)) {
      if (cliOnly) {
        const limitNote = 'Grok Bot needs a remote --gbrain-bin launcher for "' + slug + '", which would switch ' + otherLocalHarnesses.join(', ') + ' off local GBrain; run "' + slug + '" on ' + otherLocalHarnesses.join(', ') + ' instead, or configure Grok Bot in a separate home: GSKILLS_HOME=<other-home> install.mjs --harness grok-bot' + setFlag + ' --with-brain --gbrain-bin <launcher>.';
        fix = commands.length ? [...new Set(commands)].join(' && ') + '; ' + limitNote : limitNote;
      } else {
        const cmd = grokInstaller + setFlag + ' --with-brain --brain-bridge <path>';
        commands.push(cmd);
        fix = [...new Set(commands)].join(' && ');
      }
    } else {
      const cmd = grokInstaller + grokProfileFlag + setFlag + ' --with-brain --gbrain-bin <launcher>';
      commands.push(cmd);
      fix = [...new Set(commands)].join(' && ') + (cliOnly ? '   (or --gbrain-root <dir>)' : '   (or --brain-bridge <path>)');
    }
  } else if (brainKind === 'grok_bot_requires_gbrain_cli') {
    const setFlag = needsSet ? ' --set ' + skillSet : '';
    if (!isGrokBotOnly && hasLocalGbrain(profile)) {
      const limitNote = 'Passing --gbrain-bin in this home would switch ' + otherLocalHarnesses.join(', ') + ' off local GBrain; run "' + slug + '" on ' + otherLocalHarnesses.join(', ') + ' instead, or configure Grok Bot in a separate home: GSKILLS_HOME=<other-home> install.mjs --harness grok-bot' + setFlag + ' --with-brain --gbrain-bin <launcher>.';
      fix = commands.length ? [...new Set(commands)].join(' && ') + '; ' + limitNote : limitNote;
    } else {
      const cmd = grokInstaller + grokProfileFlag + setFlag + ' --with-brain --gbrain-bin <launcher>';
      commands.push(cmd);
      fix = [...new Set(commands)].join(' && ') + '   (or --gbrain-root <dir>)';
    }
  } else if (brainKind === 'openclaw_remote_host_only') {
    const linkSub = 'link-brain --install-profile remote --gbrain-bin <launcher>';
    const optIn = runGskills('add ' + slug + ' --yes');
    const alt = needsSet
      ? runGskills(linkSub + ' --include-host-only --yes') + ' && ' + runGskills('add ' + skillSet + ' --include-host-only --yes')
      : runGskills(linkSub + ' --include-host-only --yes');
    commands.push(runGskills(linkSub + ' --yes'), optIn);
    previewCommands.push(runGskills(linkSub + ' --dry-run'), runGskills('add ' + slug + ' --dry-run'));
    const uniq = [...new Set(commands)];
    const prev = [...new Set(previewCommands)];
    fix = uniq.join(' && ') + '   (preview first with: ' + prev.join(' && ') + '; or include all host-only skills with: ' + alt + ', or use a local GBrain gateway install)';
  } else if (brainKind === 'remote_host_only') {
    const optIn = runGskills('add ' + slug + ' --yes');
    const alt = needsSet
      ? runGskills('add ' + skillSet + ' --include-host-only --yes')
      : runGskills('link-brain --install-profile remote --include-host-only --yes');
    commands.push(optIn);
    previewCommands.push(runGskills('add ' + slug + ' --dry-run'));
    fix = [...new Set(commands)].join(' && ') + '   (or include all host-only skills with: ' + alt + ')';
  } else if (extraFix) {
    fix = commands.length ? [...new Set(commands)].join(' && ') + '; ' + extraFix : extraFix;
  } else if (commands.length) {
    const uniq = [...new Set(commands)];
    const prev = [...new Set(previewCommands)];
    fix = uniq.join(' && ') + (prev.length ? '   (preview first with: ' + prev.join(' && ') + ')' : '');
  } else {
    const onDisk = Boolean(paths?.skills && fs.existsSync(path.join(paths.skills, slug, 'SKILL.md')));
    if (onDisk && catalog) {
      const hRec = effectiveHarness ? state?.harnesses?.[effectiveHarness] : null;
      const localCat = !hasLocalGbrain(state) || effectiveHarness === 'gemini' || effectiveHarness === 'pi' || Boolean(hRec?.resolver_only) || (effectiveHarness === 'hermes' && hRec?.gbrain_coexistence === 'gbrain-fallback');
      const cmd = localCat
        ? runGskills('skills index build --catalog ' + shellQuote(catalog))
        : 'gbrain skills index build --catalog ' + shellQuote(catalog);
      return { ...base, status: 'not_indexed', reasons: ['not_indexed'], message: 'Skill "' + target + '" is on disk in ' + paths.skills + ' but missing from catalog "' + catalog + '"' + scope + '.', fix: cmd, commands: [cmd] };
    }
    const cmd = reinstallSkillCmd();
    return { ...base, status: 'not_installed', reasons: ['not_installed'], message: 'Skill "' + target + '" is not installed on disk' + scope + '.', fix: cmd, commands: [cmd] };
  }

  const status = reasons.length > 1 ? 'compound' : reasons[0] === 'disabled' ? 'disabled' : reasons[0] === 'set_not_selected' ? 'set_not_selected' : (reasons[0] === 'brain_required' || reasons[0] === 'grok_bot_with_brain_required') ? 'requires_brain' : 'remote_skipped';
  return { ...base, status, reasons, missing_ops: missingOps, message: 'Skill "' + target + '" is not available' + scope + ': it ' + clauses.join(' and ') + '.', fix, commands: [...new Set(commands)], preview_commands: [...new Set(previewCommands)] };
}
