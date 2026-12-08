import fs from 'node:fs';
import path from 'node:path';
import { EnvCredentialProvider, parseCredentialRequirements } from '../core/credentials.js';
import { MAX_YAML_FRONTMATTER_BYTES, extractFrontmatter } from '../core/yaml.js';

const READ_PREFIX_CAP_BYTES = MAX_YAML_FRONTMATTER_BYTES + 1024;

function readBoundedSkillPrefix(mdPath) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = fs.openSync(mdPath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const cap = Math.min(st.size, READ_PREFIX_CAP_BYTES);
    const buf = Buffer.allocUnsafe(cap);
    let offset = 0;
    while (offset < cap) {
      const n = fs.readSync(fd, buf, offset, cap - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Inspect credential readiness for installed skills using the standalone
 * EnvCredentialProvider. Secret-free: reports only readiness states, env var
 * names, and active backend — never secret values or shell-history traps.
 */
export async function credentialStatus(paths, state, env = process.env) {
  const provider = new EnvCredentialProvider({ env });
  const installed = Object.keys(state?.skills ?? {}).sort();
  const skills = [];
  const summary = {
    total_installed: installed.length,
    with_credentials: 0,
    ready: 0,
    missing: 0,
    not_checked: 0,
    unreadable: 0,
    not_required: 0,
  };

  for (const name of installed) {
    const mdPath = path.join(paths.skills, name, 'SKILL.md');
    const text = readBoundedSkillPrefix(mdPath);
    if (text === null) {
      summary.not_checked++;
      summary.unreadable++;
      skills.push({
        skill: name,
        readiness: 'not_checked',
        cause: 'SKILL.md could not be read',
        items: [],
      });
      continue;
    }
    const stripped = text.replace(/^\uFEFF/, '');
    const startsWithFence = /^---[ \t]*(?:\r?\n|$)/.test(stripped);
    const emptyFrontmatter = /^---[ \t]*\r?\n---[ \t]*(?:\r?\n|$)/.test(stripped);
    if (emptyFrontmatter) {
      summary.not_required++;
      continue;
    }
    const fm = extractFrontmatter(text);
    if (fm.error || (startsWithFence && !fm.present) || (fm.present && !fm.data)) {
      summary.not_checked++;
      summary.unreadable++;
      skills.push({
        skill: name,
        readiness: 'not_checked',
        cause: 'invalid YAML frontmatter',
        items: [],
      });
      continue;
    }
    const data = fm.data;
    if (!data || data.credentials === undefined || data.credentials === null) {
      summary.not_required++;
      continue;
    }
    if (Array.isArray(data.credentials) && data.credentials.length === 0) {
      summary.not_required++;
      continue;
    }
    const skillEnv = Array.isArray(data.env) ? data.env.filter((v) => typeof v === 'string') : [];
    const { credentials, problems } = parseCredentialRequirements(data.credentials, { skillEnv });
    if (problems.length > 0 || credentials.length === 0) {
      summary.with_credentials++;
      summary.not_checked++;
      skills.push({
        skill: name,
        readiness: 'not_checked',
        cause: 'invalid credentials frontmatter',
        items: [],
      });
      continue;
    }
    summary.with_credentials++;
    let report;
    try {
      report = await provider.checkReadiness(credentials, { skill: name, skillEnv });
    } catch {
      summary.not_checked++;
      skills.push({
        skill: name,
        readiness: 'not_checked',
        cause: 'credential check failed for skill',
        items: [],
      });
      continue;
    }
    if (report.readiness === 'ready') summary.ready++;
    else if (report.readiness === 'missing') summary.missing++;
    else if (report.readiness === 'not_checked' || report.readiness === 'backend_unavailable') summary.not_checked++;
    else summary.not_required++;

    skills.push({
      skill: name,
      readiness: report.readiness,
      items: report.items.map((item) => ({
        provider: item.provider,
        kind: item.kind,
        via: item.via,
        optional: item.optional,
        ...(item.any_of_group ? { any_of_group: item.any_of_group } : {}),
        ...(item.any_of_min !== undefined ? { any_of_min: item.any_of_min } : {}),
        readiness: item.readiness,
        location: item.location,
        ...(item.env_vars ? { env_vars: item.env_vars } : {}),
        ...(item.fix ? { fix: item.fix } : {}),
      })),
    });
  }

  return {
    backend: provider.name,
    summary,
    skills,
  };
}

export function credentialStatusLines(cred) {
  if (!cred) return [];
  if (cred.error) return ['credentials (backend: ' + cred.backend + '): not checked (' + cred.error + ').'];
  const s = cred.summary;
  const unreadable = s.unreadable ?? 0;
  const credNotChecked = Math.max(0, s.not_checked - unreadable);
  if (s.with_credentials === 0 && s.not_checked === 0) return [];
  const parts = [];
  if (s.ready) parts.push(s.ready + ' ready');
  if (s.missing) parts.push(s.missing + ' missing');
  if (credNotChecked) parts.push(credNotChecked + ' not checked');
  const optionalOnly = cred.skills.filter((r) => r.readiness === 'not_required').length;
  if (optionalOnly > 0) {
    parts.push(optionalOnly + ' optional only');
  }
  const unreadableNote =
    unreadable > 0
      ? ' (' + unreadable + ' unreadable/invalid skill' + (unreadable === 1 ? '' : 's') + ' not checked)'
      : '';
  const summaryBody =
    s.with_credentials > 0
      ? (parts.join(', ') || 'none required') +
        ' across ' +
        s.with_credentials +
        ' credential-aware skill' +
        (s.with_credentials === 1 ? '' : 's') +
        unreadableNote
      : unreadable + ' unreadable/invalid skill' + (unreadable === 1 ? '' : 's') + ' not checked';
  const lines = ['credentials (backend: ' + cred.backend + '): ' + summaryBody + '.'];
  for (const row of cred.skills) {
    if (row.readiness !== 'missing') continue;
    const requiredItems = row.items.filter((i) => !i.optional);
    const clauses = [];
    const groups = new Map();
    for (const item of requiredItems) {
      if (item.any_of_group) {
        const list = groups.get(item.any_of_group) ?? [];
        list.push(item);
        groups.set(item.any_of_group, list);
      } else if (item.readiness === 'missing') {
        const vars = [...new Set(item.env_vars ?? [item.provider])];
        clauses.push(vars.join(' or '));
      }
    }
    for (const groupItems of groups.values()) {
      const min = Math.max(1, ...groupItems.map((i) => i.any_of_min ?? 1));
      const readyCount = new Set(groupItems.filter((i) => i.readiness === 'ready').map((i) => i.provider)).size;
      if (readyCount >= min) continue;
      const deficit = min - readyCount;
      const missingPerProvider = [];
      const seenMissingProviders = new Set();
      for (const item of groupItems) {
        if (item.readiness === 'ready' || seenMissingProviders.has(item.provider)) continue;
        seenMissingProviders.add(item.provider);
        const vars = [...new Set(item.env_vars ?? [item.provider])];
        missingPerProvider.push(vars.length > 1 ? '(' + vars.join(' or ') + ')' : vars[0]);
      }
      if (deficit > 1) {
        clauses.push('at least ' + deficit + ' of (' + missingPerProvider.join(', ') + ')');
      } else if (readyCount > 0) {
        clauses.push('1 more of (' + missingPerProvider.join(' or ') + ')');
      } else {
        clauses.push(missingPerProvider.join(' or '));
      }
    }
    lines.push('  ' + row.skill + ': missing ' + clauses.join(' and ') + ' (backend: ' + cred.backend + ')');
  }
  return lines;
}

export function credentialDoctorSummary(cred) {
  if (!cred) return null;
  const missingSkills = cred.skills.filter((s) => s.readiness === 'missing').map((s) => s.skill);
  return {
    backend: cred.backend,
    summary: cred.summary,
    missing_skills: missingSkills,
    ...(missingSkills.length ? { hint: 'Run gskills status --json to see required environment variable names and active credential backend.' } : {}),
  };
}
