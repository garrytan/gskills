export const EXITS = Object.freeze({
  ok: 0,
  fail: 1,
  usage: 2,
  partial: 4,
  interrupted: 130,
});

export const HP_CODES = Object.freeze({
  HP_USAGE: { exit: EXITS.usage, stage: 'cli' },
  HP_SANDBOX_REQUIRED: { exit: EXITS.usage, stage: 'sandbox' },
  HP_HARNESS_MISSING: { exit: EXITS.fail, stage: 'detect' },
  HP_GBRAIN_REQUIRED: { exit: EXITS.fail, stage: 'detect' },
  HP_MUSE_COLD_LAUNCHER: { exit: EXITS.fail, stage: 'detect' },
  HP_AUTH_MISSING: { exit: EXITS.partial, stage: 'auth' },
  HP_LIVE_SKIPPED: { exit: EXITS.partial, stage: 'live' },
  HP_AUTH_FAILED: { exit: EXITS.fail, stage: 'auth' },
  HP_INSTALL_FAILED: { exit: EXITS.fail, stage: 'install' },
  HP_TIMEOUT: { exit: EXITS.fail, stage: 'live' },
  HP_TIMEOUT_INCOMPLETE: { exit: EXITS.fail, stage: 'live' },
  HP_BUDGET_EXCEEDED: { exit: EXITS.fail, stage: 'budget' },
  HP_UNKNOWN_MODEL_PRICING: { exit: EXITS.fail, stage: 'budget' },
  HP_EVENT_MALFORMED: { exit: EXITS.fail, stage: 'parse' },
  HP_MISSING_RESULT_EVENT: { exit: EXITS.fail, stage: 'parse' },
  HP_HOOKS_DOCTOR_FAILED: { exit: EXITS.fail, stage: 'offline' },
  HP_VERIFIER_FAILED: { exit: EXITS.fail, stage: 'verify' },
  HP_REDACTION_REFUSED: { exit: EXITS.fail, stage: 'redact' },
  HP_INTERRUPTED: { exit: EXITS.interrupted, stage: 'signal' },
  HP_INTERNAL: { exit: EXITS.fail, stage: 'internal' },
});

export const DEFAULT_SPEND = Object.freeze({
  actual_usd: 0,
  estimated_usd: 0,
  unknown_usd: 0,
});

export class HarnessProofError extends Error {
  constructor(code, message, opts = {}) {
    super(message);
    this.name = 'HarnessProofError';
    const spec = HP_CODES[code] ?? HP_CODES.HP_INTERNAL;
    this.code = Object.hasOwn(HP_CODES, code) ? code : 'HP_INTERNAL';
    this.exitCode = opts.exitCode ?? spec.exit;
    this.stage = opts.stage ?? spec.stage;
    this.harness = opts.harness ?? null;
    this.expected = opts.expected ?? '';
    this.observed = opts.observed ?? message;
    this.fix = opts.fix ?? '';
    this.side_effects = opts.side_effects ?? 'none';
    this.spend = {
      actual_usd: Number(opts.spend?.actual_usd ?? 0),
      estimated_usd: Number(opts.spend?.estimated_usd ?? 0),
      unknown_usd: Number(opts.spend?.unknown_usd ?? 0),
    };
    this.retry_policy = 'never auto-retry paid turns';
    this.trace_path = opts.trace_path ?? null;
    if (opts.cause) this.cause = opts.cause;
  }

  toEnvelope() {
    return {
      code: this.code,
      exit_code: this.exitCode,
      stage: this.stage,
      harness: this.harness,
      expected: this.expected,
      observed: this.observed,
      fix: this.fix,
      side_effects: this.side_effects,
      spend: this.spend,
      retry_policy: this.retry_policy,
      trace_path: this.trace_path,
    };
  }
}

export function formatErrorEnvelope(err, { json = false } = {}) {
  const hp = err instanceof HarnessProofError
    ? err
    : new HarnessProofError('HP_INTERNAL', err?.message || String(err));
  const env = hp.toEnvelope();
  if (json) return JSON.stringify({ ok: false, error: env }, null, 2);
  const lines = [
    `harness-proof: error ${env.code}`,
    `  Stage:         ${env.stage}${env.harness ? ' (' + env.harness + ')' : ''}`,
  ];
  if (env.expected) lines.push(`  Expected:      ${env.expected}`);
  lines.push(`  Observed:      ${env.observed}`);
  if (env.fix) lines.push(`  Fix:           ${env.fix}`);
  lines.push(`  Side effects:  ${env.side_effects}`);
  lines.push(
    `  Spend:         actual=$${env.spend.actual_usd.toFixed(4)} estimated=$${env.spend.estimated_usd.toFixed(4)} unknown_legs=${env.spend.unknown_usd}`,
  );
  lines.push(`  Retry policy:  ${env.retry_policy}`);
  if (env.trace_path) lines.push(`  Trace:         ${env.trace_path}`);
  return lines.join('\n');
}
