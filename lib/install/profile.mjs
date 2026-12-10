export const INSTALL_PROFILES = Object.freeze(['standalone', 'gbrain', 'remote']);
export const VALID_INSTALL_PROFILES = new Set(INSTALL_PROFILES);

function rawProfile(profileOrState) {
  if (typeof profileOrState === 'object' && profileOrState !== null) {
    return profileOrState.install_profile;
  }
  return profileOrState;
}

export function normalizeInstallProfile(profileOrState, { defaultProfile = 'gbrain' } = {}) {
  const raw = rawProfile(profileOrState);
  if (typeof raw === 'string' && VALID_INSTALL_PROFILES.has(raw)) return raw;
  return defaultProfile;
}

export function isStandaloneProfile(profileOrState) {
  return rawProfile(profileOrState) === 'standalone';
}

export function isRemoteProfile(profileOrState) {
  return rawProfile(profileOrState) === 'remote';
}

export function hasLocalGbrain(profileOrState) {
  if (profileOrState === null || profileOrState === undefined) return false;
  if (typeof profileOrState === 'object') {
    const p = profileOrState.install_profile;
    return p === undefined || p === null || p === 'gbrain';
  }
  return profileOrState === 'gbrain';
}

export function usesLocalResolver(profileOrState) {
  const p = rawProfile(profileOrState);
  return p === 'standalone' || p === 'remote';
}

export function hasBrainAccess(profileOrState) {
  return hasLocalGbrain(profileOrState) || isRemoteProfile(profileOrState);
}

const VALID_REMOTE_STATUSES = new Set(['pass', 'degraded', 'host-only']);

export function hasCompleteRemoteMetadata(modeEntry) {
  if (!modeEntry || typeof modeEntry !== 'object') return false;
  if (modeEntry.brain_mode === 'none') return true;
  if (!VALID_REMOTE_STATUSES.has(modeEntry.remote_status)) return false;
  if (!Array.isArray(modeEntry.brain_ops) || modeEntry.brain_ops.length === 0) return false;
  const rm = modeEntry.remote_mcp;
  if (!rm || typeof rm !== 'object' || typeof rm.supported !== 'boolean') return false;
  return true;
}

export function evaluateRemoteSkillGrant(modeEntry, remoteCaps = null, { includeHostOnly = false, explicitSkills = null, skillName = null } = {}) {
  if (!modeEntry || modeEntry.brain_mode === 'none') {
    return { remote_admissible: true, reason: null, missing_ops: [] };
  }
  if (!hasCompleteRemoteMetadata(modeEntry)) {
    return { remote_admissible: false, reason: 'remote_metadata_missing', missing_ops: [] };
  }
  const explicit = Boolean(skillName && explicitSkills && (explicitSkills instanceof Set ? explicitSkills.has(skillName) : explicitSkills.includes(skillName)));
  const rm = modeEntry.remote_mcp;
  const ops = modeEntry.brain_ops;
  const isHostOnly = modeEntry.remote_status === 'host-only' || rm.supported === false;

  if (isHostOnly) {
    if (includeHostOnly || explicit) {
      return { remote_admissible: true, reason: null, missing_ops: [], opted_in_host_only: true };
    }
    return { remote_admissible: false, reason: 'host_only', missing_ops: [] };
  }

  const requiredOps = Array.isArray(rm.required_ops) ? rm.required_ops : [];
  if (!remoteCaps || typeof remoteCaps !== 'object') {
    return { remote_admissible: false, reason: 'capabilities_unknown', missing_ops: [...requiredOps] };
  }

  const capStatus = remoteCaps.capabilities_status ?? null;
  if (capStatus === 'unverified') {
    return { remote_admissible: true, reason: null, missing_ops: [], provisional: true };
  }

  if (capStatus === 'verified') {
    const avail = new Set(Array.isArray(remoteCaps.available_operations) ? remoteCaps.available_operations : []);
    const missingOps = requiredOps.filter((op) => !avail.has(op));
    if (missingOps.length > 0) {
      return { remote_admissible: false, reason: 'missing_ops', missing_ops: missingOps };
    }
    if (ops.includes('write')) {
      const scopes = Array.isArray(remoteCaps.scopes) ? remoteCaps.scopes : [];
      const hasWriteScope = scopes.includes('write');
      const hasWriteSource = remoteCaps.write_source !== null && remoteCaps.write_source !== undefined && String(remoteCaps.write_source).trim() !== '';
      if (!hasWriteScope || !hasWriteSource) {
        return { remote_admissible: false, reason: 'write_not_granted', missing_ops: [] };
      }
      const prefixes = remoteCaps.direct_write?.prefixes;
      if (rm.requires_unconstrained_write === true && Array.isArray(prefixes)) {
        return { remote_admissible: false, reason: 'write_prefix_fenced', missing_ops: [] };
      }
    }
    return { remote_admissible: true, reason: null, missing_ops: [] };
  }

  if (capStatus === 'unknown') {
    if (requiredOps.length > 0 || ops.includes('write')) {
      return { remote_admissible: false, reason: 'capabilities_unknown', missing_ops: [...requiredOps] };
    }
    return { remote_admissible: true, reason: null, missing_ops: [] };
  }

  // Fail closed on missing or unrecognized capabilities_status.
  return { remote_admissible: false, reason: 'capabilities_unknown', missing_ops: [...requiredOps] };
}

export function isSkillEligibleForProfile(skillName, modeEntry, { profile = 'gbrain', remoteCaps = null, includeHostOnly = false, explicitSkills = null } = {}) {
  if (hasLocalGbrain(profile)) {
    return { eligible: true, reason: null, missing_ops: [] };
  }
  const brainMode = modeEntry?.brain_mode ?? 'none';
  if (isStandaloneProfile(profile)) {
    return brainMode === 'required'
      ? { eligible: false, reason: 'brain_required', missing_ops: [] }
      : { eligible: true, reason: null, missing_ops: [] };
  }
  if (isRemoteProfile(profile)) {
    if (brainMode === 'none') {
      return { eligible: true, reason: null, missing_ops: [] };
    }
    const grant = evaluateRemoteSkillGrant(modeEntry, remoteCaps, { includeHostOnly, explicitSkills, skillName });
    if (brainMode === 'optional') {
      return {
        eligible: true,
        reason: null,
        missing_ops: grant.missing_ops,
        remote_admissible: grant.remote_admissible,
        remote_reason: grant.reason,
      };
    }
    return {
      eligible: grant.remote_admissible,
      reason: grant.reason,
      missing_ops: grant.missing_ops,
      ...(grant.opted_in_host_only ? { opted_in_host_only: true } : {}),
      ...(grant.provisional ? { provisional: true } : {}),
    };
  }
  return { eligible: true, reason: null, missing_ops: [] };
}
