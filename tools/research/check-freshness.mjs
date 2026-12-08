#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXITS, ResearchError, formatError } from './errors.mjs';
import { verifyUrlsBatch } from './http.mjs';
import { inferLicenseClassFromUrl, validateSourceLicense, validateSourceUrl } from './hygiene.mjs';
import { TIERS, VALID_CADENCE_DAYS, diffIsoDays, isValidIsoDate, validateResearchDoc } from './schema.mjs';

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

function parseBoundedInt(flagName, raw, min, max) {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    throw new ResearchError('GSKILLS_RESEARCH_USAGE', `${flagName} requires an integer between ${min} and ${max}.`);
  }
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ResearchError('GSKILLS_RESEARCH_USAGE', `${flagName} must be an integer between ${min} and ${max}.`);
  }
  return n;
}

const USAGE = `usage: node tools/research/check-freshness.mjs [options]

Audit skills/*/RESEARCH.md for schema compliance, age freshness, and source URL reachability.

Options:
  --root <dir>             Repository root (default: current working directory)
  --skill <slug>           Audit a single skill instead of all skills/*/RESEARCH.md
  --strict                 Fail closed on unverified_network (E_RESEARCH_AUDIT_INCOMPLETE),
                           expired, dead_link, or invalid docs (used in scheduled CI)
  --offline                Check schema and age only; skip HTTP probes
  --now <YYYY-MM-DD>       Override current UTC date for deterministic checks
  --timeout-ms <ms>        Per-URL HTTP timeout in ms (default: 8000)
  --retries <0..5>         Bounded retry count for network/5xx errors (default: 2)
  --retry-delay-ms <ms>    Base retry delay in ms (default: 250)
  --concurrency <1..16>    Bounded concurrent URL checks (default: 4)
  --json                   Emit machine-readable JSON report
  -h, --help               Show this help text`;

export function parseArgs(argv) {
  const opts = {
    root: process.cwd(),
    skill: null,
    strict: false,
    offline: false,
    now: null,
    timeoutMs: 8000,
    retries: 2,
    retryDelayMs: 250,
    concurrency: 4,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = (flag) => {
      if (i + 1 >= argv.length) {
        throw new ResearchError('GSKILLS_RESEARCH_USAGE', `Missing value for ${flag}`);
      }
      return argv[++i];
    };
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--root') opts.root = next(a);
    else if (a === '--skill') opts.skill = next(a);
    else if (a === '--strict') opts.strict = true;
    else if (a === '--offline') opts.offline = true;
    else if (a === '--now') opts.now = next(a);
    else if (a === '--timeout-ms') opts.timeoutMs = parseBoundedInt('--timeout-ms', next(a), 1, 60000);
    else if (a === '--retries') opts.retries = parseBoundedInt('--retries', next(a), 0, 5);
    else if (a === '--retry-delay-ms') opts.retryDelayMs = parseBoundedInt('--retry-delay-ms', next(a), 0, 5000);
    else if (a === '--concurrency') opts.concurrency = parseBoundedInt('--concurrency', next(a), 1, 16);
    else if (a === '--json') opts.json = true;
    else {
      throw new ResearchError('GSKILLS_RESEARCH_USAGE', `Unknown argument: ${a}`);
    }
  }
  return opts;
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

export function discoverResearchDocs(root, skill = null) {
  const skillsDir = path.join(root, 'skills');
  if (skill) {
    if (!SLUG_RE.test(skill)) {
      throw new ResearchError('GSKILLS_RESEARCH_USAGE', `Invalid --skill slug "${skill}".`);
    }
    const skillDirSt = lstatOrNull(path.join(skillsDir, skill));
    if (skillDirSt?.isSymbolicLink()) {
      return [{
        skill,
        rel_path: `skills/${skill}/RESEARCH.md`,
        abs_path: path.join(skillsDir, skill, 'RESEARCH.md'),
        fs_error: `skills/${skill} is a symbolic link; refusing to follow symlinks.`,
      }];
    }
    const abs = path.join(skillsDir, skill, 'RESEARCH.md');
    const st = lstatOrNull(abs);
    if (!st) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_SKILL_NOT_FOUND',
        `No RESEARCH.md found at skills/${skill}/RESEARCH.md`,
        { skill },
      );
    }
    if (!st.isFile()) {
      return [{
        skill,
        rel_path: `skills/${skill}/RESEARCH.md`,
        abs_path: abs,
        fs_error: `skills/${skill}/RESEARCH.md must be a regular file, not a symlink or directory.`,
      }];
    }
    return [{ skill, rel_path: `skills/${skill}/RESEARCH.md`, abs_path: abs, fs_error: null }];
  }

  const skillsDirSt = lstatOrNull(skillsDir);
  if (!skillsDirSt || !skillsDirSt.isDirectory() || skillsDirSt.isSymbolicLink()) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_INVALID_ROOT',
      `Repository root does not contain a real skills/ directory (${skillsDir}).`,
    );
  }
  const entries = fs.readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() || d.isSymbolicLink())
    .sort((a, b) => a.name.localeCompare(b.name));

  const docs = [];
  for (const dirent of entries) {
    const name = dirent.name;
    const abs = path.join(skillsDir, name, 'RESEARCH.md');
    if (dirent.isSymbolicLink()) {
      docs.push({
        skill: SLUG_RE.test(name) ? name : null,
        rel_path: SLUG_RE.test(name) ? `skills/${name}/RESEARCH.md` : 'skills/<invalid-dir>/RESEARCH.md',
        abs_path: abs,
        fs_error: 'skill directory is a symbolic link; refusing to follow symlinks.',
      });
      continue;
    }
    const st = lstatOrNull(abs);
    if (!st) continue;
    if (!SLUG_RE.test(name)) {
      docs.push({
        skill: null,
        rel_path: 'skills/<invalid-dir>/RESEARCH.md',
        abs_path: abs,
        fs_error: 'skill directory name is not a valid lowercase kebab-case slug.',
      });
      continue;
    }
    if (!st.isFile()) {
      docs.push({
        skill: name,
        rel_path: `skills/${name}/RESEARCH.md`,
        abs_path: abs,
        fs_error: `skills/${name}/RESEARCH.md must be a regular file, not a symlink or directory.`,
      });
      continue;
    }
    docs.push({ skill: name, rel_path: `skills/${name}/RESEARCH.md`, abs_path: abs, fs_error: null });
  }
  return docs;
}

export function refreshCommandFor(skill, tier) {
  if (typeof skill !== 'string' || !SLUG_RE.test(skill)) {
    return null;
  }
  if (tier === 'pointer') {
    return `node tools/research/generate.mjs --skill ${skill} --tier pointer --links-only --preserve-sources --force`;
  }
  return `node tools/research/generate.mjs --skill ${skill} --tier full --force`;
}

export async function checkFreshness(
  options = {},
  {
    fetchImpl = globalThis.fetch,
    lookupImpl = undefined,
    sleepImpl = undefined,
    clock = () => new Date(),
  } = {},
) {
  const root = path.resolve(options.root || process.cwd());
  const strict = Boolean(options.strict);
  const offline = Boolean(options.offline);
  const nowDate = options.now || clock().toISOString().slice(0, 10);
  if (!isValidIsoDate(nowDate)) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_USAGE',
      `Invalid --now date "${nowDate}" (expected YYYY-MM-DD).`,
    );
  }
  const timeoutMs = parseBoundedInt('--timeout-ms', options.timeoutMs ?? 8000, 1, 60000);
  const retries = parseBoundedInt('--retries', options.retries ?? 2, 0, 5);
  const retryDelayMs = parseBoundedInt('--retry-delay-ms', options.retryDelayMs ?? 250, 0, 5000);
  const concurrency = parseBoundedInt('--concurrency', options.concurrency ?? 4, 1, 16);

  const targets = discoverResearchDocs(root, options.skill || null);
  const parsedDocs = [];
  const allUrls = [];

  for (const t of targets) {
    if (t.fs_error) {
      parsedDocs.push({
        ...t,
        validation: {
          ok: false,
          frontmatter: null,
          errors: [
            {
              code: 'GSKILLS_RESEARCH_SCHEMA_INVALID',
              message: t.fs_error,
              fix: `Replace ${t.rel_path} with a regular file inside a real directory.`,
            },
          ],
        },
      });
      continue;
    }
    const text = fs.readFileSync(t.abs_path, 'utf8');
    const validation = validateResearchDoc(text, { expectedSkill: t.skill, nowDate });
    parsedDocs.push({ ...t, validation });
    if (validation.ok && !offline) {
      for (const s of validation.frontmatter.sources) {
        allUrls.push(String(s.url ?? '').trim());
      }
    }
  }

  const probeMap = offline
    ? new Map()
    : await verifyUrlsBatch(allUrls, {
        fetchImpl,
        lookupImpl,
        timeoutMs,
        retries,
        retryDelayMs,
        concurrency,
        sleepImpl,
      });

  const counts = {
    fresh: 0,
    expired: 0,
    dead_link: 0,
    invalid: 0,
    unverified_network: 0,
  };

  const docs = [];
  let totalUnverifiedSources = 0;

  for (const item of parsedDocs) {
    const { skill, rel_path, validation } = item;
    if (!validation.ok) {
      counts.invalid++;
      const safeTier = TIERS.includes(validation.frontmatter?.tier) ? validation.frontmatter.tier : null;
      const rawLast = String(validation.frontmatter?.last_researched ?? '');
      const safeLast = isValidIsoDate(rawLast) ? rawLast : null;
      const rawCad = Number(validation.frontmatter?.refresh_cadence_days);
      const safeCad = VALID_CADENCE_DAYS.includes(rawCad) ? rawCad : null;
      docs.push({
        skill,
        path: rel_path,
        tier: safeTier,
        status: 'invalid',
        reasons: ['invalid'],
        is_expired: false,
        last_researched: safeLast,
        refresh_cadence_days: safeCad,
        age_days: null,
        sources: [],
        dead_links: [],
        unverified_sources: [],
        errors: validation.errors,
        refresh_command: refreshCommandFor(skill, safeTier),
      });
      continue;
    }

    const fm = validation.frontmatter;
    const cadence = Number(fm.refresh_cadence_days);
    const ageDays = diffIsoDays(String(fm.last_researched), nowDate);
    let isExpired = ageDays > cadence;

    const sourceReports = [];
    const deadLinks = [];
    const unverifiedSources = [];

    for (const s of fm.sources) {
      const srcUnverifiedDate = String(s.checked_at) === 'unverified';
      const srcAge = srcUnverifiedDate ? null : diffIsoDays(String(s.checked_at), nowDate);
      const srcExpired = srcUnverifiedDate || srcAge > cadence;
      if (srcExpired) isExpired = true;

      if (offline) {
        sourceReports.push({
          url: s.url,
          title: s.title,
          checked_at: s.checked_at,
          license_class: s.license_class,
          state: 'skipped_offline',
          http_status: null,
          attempts: 0,
          expired: srcExpired,
        });
        continue;
      }

      const trimmedUrl = String(s.url ?? '').trim();
      const probe = probeMap.get(trimmedUrl);
      let redirectProvenanceError = null;
      if (probe?.state === 'ok' && probe.final_url && probe.final_url !== trimmedUrl) {
        const finalCheck = validateSourceUrl(probe.final_url);
        if (!finalCheck.ok) {
          redirectProvenanceError = `redirect target invalid: ${finalCheck.reason}`;
        } else {
          try {
            const origHost = new URL(trimmedUrl).hostname.toLowerCase();
            const finalHost = new URL(probe.final_url).hostname.toLowerCase();
            if (origHost !== finalHost && s.license_class !== 'permissive') {
              const inferred = inferLicenseClassFromUrl(probe.final_url);
              if (!validateSourceLicense({ license_class: inferred }).ok) {
                redirectProvenanceError = `cross-host redirect landed on unlisted host (${finalHost})`;
              }
            }
          } catch {
            redirectProvenanceError = 'redirect target URL could not be parsed';
          }
        }
      }
      const state = redirectProvenanceError
        ? 'dead_link'
        : probe?.state === 'ok'
          ? 'fresh'
          : probe?.state === 'dead_link' || probe?.state === 'invalid_url'
            ? 'dead_link'
            : 'unverified_network';
      const entry = {
        url: trimmedUrl,
        title: s.title,
        checked_at: s.checked_at,
        license_class: s.license_class,
        state,
        http_status: probe?.http_status ?? null,
        attempts: probe?.attempts ?? 0,
        expired: srcExpired,
        ...(redirectProvenanceError
          ? { error: redirectProvenanceError }
          : probe?.error
            ? { error: probe.error }
            : {}),
      };
      sourceReports.push(entry);
      if (state === 'dead_link') deadLinks.push(entry);
      if (state === 'unverified_network') {
        unverifiedSources.push(entry);
        totalUnverifiedSources++;
      }
    }

    const reasons = [];
    if (deadLinks.length > 0) reasons.push('dead_link');
    if (unverifiedSources.length > 0) reasons.push('unverified_network');
    if (isExpired) reasons.push('expired');

    let status = 'fresh';
    if (deadLinks.length > 0) status = 'dead_link';
    else if (unverifiedSources.length > 0) status = 'unverified_network';
    else if (isExpired) status = 'expired';

    counts[status]++;
    docs.push({
      skill,
      path: rel_path,
      tier: fm.tier,
      status,
      reasons: reasons.length ? reasons : ['fresh'],
      is_expired: isExpired,
      last_researched: fm.last_researched,
      refresh_cadence_days: cadence,
      age_days: ageDays,
      sources: sourceReports,
      dead_links: deadLinks,
      unverified_sources: unverifiedSources,
      errors: [],
      refresh_command: status === 'fresh' ? null : refreshCommandFor(skill, fm.tier),
    });
  }

  const hasInvalid = counts.invalid > 0;
  const hasDeadLink = docs.some((d) => d.dead_links.length > 0);
  const hasExpired = docs.some((d) => d.is_expired);
  const hasUnverifiedNetwork = totalUnverifiedSources > 0;
  const auditComplete = !offline && !hasUnverifiedNetwork;

  let exitCode = EXITS.ok;
  let errorCode = null;
  let fix = null;

  if (strict) {
    if (hasUnverifiedNetwork) {
      exitCode = EXITS.incomplete;
      errorCode = 'E_RESEARCH_AUDIT_INCOMPLETE';
      fix = 'Retry once network connectivity is restored; strict audit fails closed when any required source remains unverified_network.';
    } else if (hasInvalid || hasDeadLink || hasExpired) {
      exitCode = EXITS.fail;
      errorCode = 'GSKILLS_RESEARCH_AUDIT_FAILED';
      fix = 'Run the listed refresh_command for each expired, dead_link, or invalid skill.';
    } else if (offline && docs.length > 0) {
      exitCode = EXITS.incomplete;
      errorCode = 'E_RESEARCH_AUDIT_INCOMPLETE';
      fix = 'Remove --offline for --strict audits; strict mode requires live URL verification and never treats skipped offline probes as a complete audit.';
    }
  } else if (hasInvalid) {
    exitCode = EXITS.fail;
    errorCode = 'GSKILLS_RESEARCH_SCHEMA_INVALID';
    fix = 'Fix schema/cap/allowlist violations in the invalid RESEARCH.md file(s).';
  }

  return {
    ok: exitCode === EXITS.ok,
    exit_code: exitCode,
    error_code: errorCode,
    fix,
    strict,
    offline,
    advisory: !strict && (hasExpired || hasDeadLink || hasUnverifiedNetwork) && !hasInvalid,
    audit_complete: auditComplete,
    url_checks: offline ? 'skipped_offline' : 'live',
    checked_at: nowDate,
    total_docs: docs.length,
    counts,
    docs,
  };
}

export function formatFreshnessReport(report, { json = false } = {}) {
  if (json) return JSON.stringify(report, null, 2);
  const lines = [
    `research freshness (${report.checked_at}, mode=${report.strict ? 'strict' : 'advisory'}, urls=${report.url_checks}): ${report.total_docs} doc(s) — fresh=${report.counts.fresh} expired=${report.counts.expired} dead_link=${report.counts.dead_link} invalid=${report.counts.invalid} unverified_network=${report.counts.unverified_network}`,
  ];
  for (const d of report.docs) {
    if (d.status === 'fresh') continue;
    const detail = d.status === 'invalid'
      ? d.errors.map((e) => `${e.code}: ${e.message}`).join('; ')
      : d.reasons.join(', ');
    lines.push(`  [${d.status}] ${d.path} (${detail})`);
    if (d.refresh_command) {
      lines.push(`    refresh: ${d.refresh_command}`);
    }
  }
  if (report.error_code) {
    lines.push(`error ${report.error_code}: audit failed (exit ${report.exit_code})`);
    if (report.fix) lines.push(`fix: ${report.fix}`);
  }
  return lines.join('\n');
}

async function main(argv) {
  let json = argv.includes('--json');
  try {
    const opts = parseArgs(argv);
    json = opts.json;
    if (opts.help) {
      console.log(USAGE);
      process.exitCode = EXITS.ok;
      return;
    }
    const report = await checkFreshness(opts);
    const formatted = formatFreshnessReport(report, { json });
    if (json || report.ok) console.log(formatted);
    else console.error(formatted);
    process.exitCode = report.exit_code;
  } catch (err) {
    const output = formatError(err, { json });
    if (json) console.log(output);
    else console.error(output);
    process.exitCode = err instanceof ResearchError ? err.exitCode : EXITS.fail;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
