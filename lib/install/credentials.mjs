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
      summary.not_required++;
      continue;
    }
    const fm = extractFrontmatter(text);
    const data = fm.data;
    if (!data || !Array.isArray(data.credentials) || data.credentials.length === 0) {
      summary.not_required++;
      continue;
    }
    const skillEnv = Array.isArray(data.env) ? data.env.filter((v) => typeof v === 'string') : [];
    const { credentials } = parseCredentialRequirements(data.credentials, { skillEnv });
    if (credentials.length === 0) {
      summary.not_required++;
      continue;
    }
    summary.with_credentials++;
    const report = await provider.checkReadiness(credentials, { skill: name, skillEnv });
    if (report.readiness === 'ready') summary.ready++;
    else if (report.readiness === 'missing') summary.missing++;
    else if (report.readiness === 'not_checked') summary.not_checked++;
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
  if (!cred || cred.summary.with_credentials === 0) return [];
  const s = cred.summary;
  const parts = [];
  if (s.ready) parts.push(s.ready + ' ready');
  if (s.missing) parts.push(s.missing + ' missing');
  if (s.not_checked) parts.push(s.not_checked + ' not checked');
  if (s.not_required && s.with_credentials > s.ready + s.missing + s.not_checked) {
    parts.push((s.with_credentials - s.ready - s.missing - s.not_checked) + ' optional only');
  }
  const lines = [
    'credentials (backend: ' + cred.backend + '): ' + (parts.join(', ') || 'none required') + ' across ' + s.with_credentials + ' credential-aware skill' + (s.with_credentials === 1 ? '' : 's') + '.',
  ];
  for (const row of cred.skills) {
    if (row.readiness !== 'missing') continue;
    const vars = [
      ...new Set(
        row.items
          .filter((i) => !i.optional && i.readiness === 'missing')
          .flatMap((i) => i.env_vars ?? [i.provider]),
      ),
    ];
    lines.push('  ' + row.skill + ': missing ' + vars.join(' or ') + ' (backend: ' + cred.backend + ')');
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
