export const EXITS = Object.freeze({
  ok: 0,
  fail: 1,
  usage: 2,
  incomplete: 3,
});

export const RESEARCH_CODES = Object.freeze({
  GSKILLS_RESEARCH_USAGE: {
    exit: EXITS.usage,
    stage: 'cli',
    fix: 'Run with --help to inspect valid options and required arguments.',
  },
  GSKILLS_RESEARCH_SKILL_NOT_FOUND: {
    exit: EXITS.fail,
    stage: 'input',
    fix: 'Pass an existing skill slug under skills/<slug>/SKILL.md or check --root.',
  },
  GSKILLS_RESEARCH_INVALID_ROOT: {
    exit: EXITS.usage,
    stage: 'input',
    fix: 'Pass --root pointing to a repository root that contains a skills/ directory.',
  },
  GSKILLS_RESEARCH_EVALS_NOT_EXCLUDED: {
    exit: EXITS.fail,
    stage: 'stage',
    fix: 'Wait for lib/install/manifest.mjs to exclude skills/<slug>/evals/ before committing stub tasks, or pass --allow-pre-manifest-stubs for local preview only.',
  },
  GSKILLS_RESEARCH_INVALID_TIER: {
    exit: EXITS.usage,
    stage: 'cli',
    fix: 'Pass --tier full or --tier pointer.',
  },
  GSKILLS_RESEARCH_INVALID_CADENCE: {
    exit: EXITS.usage,
    stage: 'cli',
    fix: 'Pass --cadence 90 or --cadence 180.',
  },
  GSKILLS_RESEARCH_EXISTS: {
    exit: EXITS.fail,
    stage: 'stage',
    fix: 'Inspect the existing file and rerun with --force to replace it, or use --dry-run to preview.',
  },
  GSKILLS_RESEARCH_LOCKED: {
    exit: EXITS.fail,
    stage: 'journal',
    fix: 'Wait for the active research generation process on this skill to finish, then rerun.',
  },
  GSKILLS_RESEARCH_SECRET_REFUSED: {
    exit: EXITS.fail,
    stage: 'hygiene',
    fix: 'Remove credentials, tokens, private contact info, private hosts, or sealed markers before running research generation.',
  },
  GSKILLS_RESEARCH_EXA_KEY_MISSING: {
    exit: EXITS.fail,
    stage: 'exa',
    fix: 'Set EXA_API_KEY in the environment for live Exa research, or pass --links-only (or --tier pointer) for keyless baseline mode.',
  },
  GSKILLS_RESEARCH_EXA_FAILED: {
    exit: EXITS.fail,
    stage: 'exa',
    fix: 'Check network access and Exa API status, or provide curated URLs with --links-only.',
  },
  GSKILLS_RESEARCH_NO_SOURCES: {
    exit: EXITS.fail,
    stage: 'sources',
    fix: 'Pass at least one verified primary source via --url, --sources-file, or live Exa search.',
  },
  GSKILLS_RESEARCH_URL_INVALID: {
    exit: EXITS.fail,
    stage: 'sources',
    fix: 'Use a public http(s) URL without embedded credentials, signed query parameters, private network hosts, or sensitive path segments.',
  },
  GSKILLS_RESEARCH_URL_UNVERIFIED: {
    exit: EXITS.fail,
    stage: 'sources',
    fix: 'Replace dead or unreachable URLs with live primary documentation returning HTTP 200.',
  },
  GSKILLS_RESEARCH_LICENSE_REJECTED: {
    exit: EXITS.fail,
    stage: 'hygiene',
    fix: 'Use only sources in the positive permissive allowlist (license_class: permissive, public_spec, official_docs, or paper; permissive SPDX IDs when specified), or pass --allow-host / --sources-file for verified official docs.',
  },
  GSKILLS_RESEARCH_CAP_EXCEEDED: {
    exit: EXITS.fail,
    stage: 'render',
    fix: 'Trim source highlights or sections to stay within <= 250 lines / 12 KB (full) or <= 30 lines / 2 KB (pointer).',
  },
  GSKILLS_RESEARCH_SCHEMA_INVALID: {
    exit: EXITS.fail,
    stage: 'validate',
    fix: 'Fix RESEARCH.md frontmatter, required headings, sequential EC-1..EC-N edge cases, caps, dates, or source entries.',
  },
  GSKILLS_RESEARCH_JOURNAL_CONFLICT: {
    exit: EXITS.fail,
    stage: 'journal',
    fix: 'Inspect the externally modified conflicting file(s) listed in details, reconcile or revert them manually, then rerun with --recover.',
  },
  GSKILLS_RESEARCH_JOURNAL_IO: {
    exit: EXITS.fail,
    stage: 'journal',
    fix: 'Verify filesystem permissions, state directory ownership, and root/skill binding, then rerun with --recover.',
  },
  E_RESEARCH_AUDIT_INCOMPLETE: {
    exit: EXITS.incomplete,
    stage: 'audit',
    fix: 'Retry the freshness audit once outbound network connectivity is restored; strict CI refuses to treat unverified sources as fresh.',
  },
  GSKILLS_RESEARCH_AUDIT_FAILED: {
    exit: EXITS.fail,
    stage: 'audit',
    fix: 'Refresh expired, dead-link, or invalid RESEARCH.md documents using the per-skill refresh commands listed in the report.',
  },
  GSKILLS_RESEARCH_INTERNAL: {
    exit: EXITS.fail,
    stage: 'internal',
    fix: 'Inspect the error message and rerun with --json for structured diagnostics.',
  },
});

export class ResearchError extends Error {
  constructor(code, message, opts = {}) {
    super(message);
    this.name = 'ResearchError';
    const valid = Object.hasOwn(RESEARCH_CODES, code);
    const spec = valid ? RESEARCH_CODES[code] : RESEARCH_CODES.GSKILLS_RESEARCH_INTERNAL;
    this.code = valid ? code : 'GSKILLS_RESEARCH_INTERNAL';
    this.exitCode = opts.exitCode ?? spec.exit;
    this.stage = opts.stage ?? spec.stage;
    this.skill = opts.skill ?? null;
    this.fix = opts.fix ?? spec.fix;
    this.details = opts.details ?? null;
    if (opts.cause) this.cause = opts.cause;
  }

  toEnvelope() {
    return {
      code: this.code,
      exit_code: this.exitCode,
      stage: this.stage,
      skill: this.skill,
      message: this.message,
      fix: this.fix,
      ...(this.details != null ? { details: this.details } : {}),
    };
  }
}

export function formatError(err, { json = false } = {}) {
  const re = err instanceof ResearchError
    ? err
    : new ResearchError('GSKILLS_RESEARCH_INTERNAL', err?.message || String(err));
  const env = re.toEnvelope();
  if (json) {
    return JSON.stringify({ ok: false, error: env }, null, 2);
  }
  const lines = [
    `error ${env.code}: ${env.message}`,
    `fix: ${env.fix}`,
  ];
  if (env.skill) lines.splice(1, 0, `skill: ${env.skill}`);
  if (env.details && Array.isArray(env.details.conflicts) && env.details.conflicts.length) {
    lines.push('conflicts:');
    for (const c of env.details.conflicts) {
      lines.push(`  - ${c.rel_path}: ${c.reason}`);
    }
  }
  return lines.join('\n');
}
