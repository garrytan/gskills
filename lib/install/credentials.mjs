import fs from 'node:fs';
import path from 'node:path';
import { EnvCredentialProvider, parseCredentialRequirements } from '../core/credentials.js';
import { extractFrontmatter } from '../core/yaml.js';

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
    not_required: 0,
  };

  for (const name of installed) {
    const mdPath = path.join(paths.skills, name, 'SKILL.md');
    let text;
    try {
      text = fs.readFileSync(mdPath, 'utf8');
    } catch {
      summary.not_checked++;
      skills.push({
        skill: name,
        readiness: 'not_checked',
        cause: 'SKILL.md could not be read',
        items: [],
      });
      continue;
    }
    const fm = extractFrontmatter(text);
    if (fm.error) {
      summary.not_checked++;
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
    const report = await provider.checkReadiness(credentials, { skill: name, skillEnv });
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
  if (s.with_credentials === 0 && s.not_checked === 0) return [];
  const parts = [];
  if (s.ready) parts.push(s.ready + ' ready');
  if (s.missing) parts.push(s.missing + ' missing');
  if (s.not_checked) parts.push(s.not_checked + ' not checked');
  const optionalOnly = Math.max(0, s.with_credentials - s.ready - s.missing - cred.skills.filter((r) => r.readiness === 'not_checked' && r.items.length > 0).length);
  if (s.not_required && optionalOnly > 0) {
    parts.push(optionalOnly + ' optional only');
  }
  const lines = [
    'credentials (backend: ' + cred.backend + '): ' + (parts.join(', ') || 'none required') + ' across ' + s.with_credentials + ' credential-aware skill' + (s.with_credentials === 1 ? '' : 's') + '.',
  ];
  for (const row of cred.skills) {
    if (row.readiness !== 'missing') continue;
    const missingItems = row.items.filter((i) => !i.optional && i.readiness === 'missing');
    const minNeeded = Math.max(1, ...missingItems.map((i) => i.any_of_min ?? 1));
    const vars = [...new Set(missingItems.flatMap((i) => i.env_vars ?? [i.provider]))];
    const prefix = minNeeded > 1 ? 'needs at least ' + minNeeded + ' of ' : 'missing ';
    lines.push('  ' + row.skill + ': ' + prefix + vars.join(' or ') + ' (backend: ' + cred.backend + ')');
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
