import { execFile } from 'node:child_process';
import { ResolverError, type ResolverFix } from './resolver/errors.js';

export const CREDENTIALS_CONTRACT_VERSION = 1 as const;

/** Lowercase provider slug; allows 1-character slugs such as "x". */
export const PROVIDER_SLUG_RE = /^[a-z][a-z0-9_-]{0,47}$/;

/** Uppercase environment variable name. */
export const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

export const CREDENTIAL_KINDS = ['oauth2', 'bearer', 'api_key'] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

export const CREDENTIAL_VIAS = ['direct', 'env', 'gbrain_connector', 'cli_auth'] as const;
export type CredentialVia = (typeof CREDENTIAL_VIAS)[number];

export const READINESS_STATES = [
  'not_required',
  'ready',
  'missing',
  'expired',
  'not_checked',
  'backend_unavailable',
] as const;
export type ReadinessState = (typeof READINESS_STATES)[number];

export const CREDENTIAL_LOCATIONS = ['local_env', 'gateway', 'device', 'none'] as const;
export type CredentialLocation = (typeof CREDENTIAL_LOCATIONS)[number];

export type CredentialErrorCode =
  | 'credential_invalid_requirement'
  | 'credential_backend_unavailable'
  | 'credential_provider_error';

export class CredentialError extends ResolverError {
  constructor(
    code: CredentialErrorCode,
    message: string,
    fix: ResolverFix,
    context: Record<string, string | number | boolean> = {},
  ) {
    super(code, message, fix, context);
    this.name = 'CredentialError';
  }
}

export interface CredentialRequirement {
  provider: string;
  kind: CredentialKind;
  scopes: string[];
  mutating: boolean;
  offline_capable: boolean;
  optional?: boolean;
  via?: CredentialVia;
  any_of_group?: string;
  env_fallback?: string | string[] | null;
}

export interface CredentialGrantReadiness {
  grant_id: string;
  provider: string;
  account: string;
  kind: CredentialKind;
  scopes: string[];
  mutating: boolean;
  offline_capable: boolean;
  optional: boolean;
  via: CredentialVia;
  any_of_group?: string;
  readiness: ReadinessState;
  location: CredentialLocation;
  checked_at: string;
  grant_generation?: number;
  env_vars?: string[];
  fix?: string;
  cause?: string;
}

export interface CredentialReadinessReport {
  readonly contract_version: typeof CREDENTIALS_CONTRACT_VERSION;
  readonly provider_name: string;
  readonly authoritative: boolean;
  readonly readiness: ReadinessState;
  readonly checked_at: string;
  readonly items: CredentialGrantReadiness[];
  readonly cause?: string;
}

export interface CredentialReadinessContext {
  skill?: string;
  accountByProvider?: Record<string, string>;
  /** Single-provider implicit env fallback from SKILL.md `env:` when `env_fallback` is omitted. */
  skillEnv?: readonly string[];
}

/**
 * Readiness-first credential interface.
 * Implementations inspect metadata or env-var presence only and NEVER return
 * raw secret values in reports, errors, prompts, indexes, or MCP outputs.
 */
export interface CredentialProvider {
  readonly name: string;
  checkReadiness(
    reqs: readonly CredentialRequirement[],
    ctx?: CredentialReadinessContext,
  ): Promise<CredentialReadinessReport>;
}

const SECRET_PREFIX_RE = new RegExp(
  "(?:^|[\\s=:'\"({])(?:" +
    [
      ['sk', 'ant', '[A-Za-z0-9_-]{12,}'].join('-'),
      ['sk', '(?:proj-)?[A-Za-z0-9_-]{20,}'].join('-'),
      ['gh[pousr]', '[A-Za-z0-9]{20,}'].join('_'),
      ['github', 'pat', '[A-Za-z0-9_]{20,}'].join('_'),
      ['xox[abposr]', '[A-Za-z0-9-]{10,}'].join('-'),
      'AIza[0-9A-Za-z_-]{20,}',
      'A(?:KIA|SIA)[0-9A-Z]{16}',
      ['glpat', '[A-Za-z0-9_-]{16,}'].join('-'),
      ['npm', '[A-Za-z0-9]{20,}'].join('_'),
      ['hf', '[A-Za-z0-9]{20,}'].join('_'),
      ['tskey', '[a-z]+', '[A-Za-z0-9-]{10,}'].join('-'),
      'eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}',
    ].join('|') +
    ')|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----',
);

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Detect secret-like literal strings so they are refused in frontmatter and scrubbed from error causes. */
export function looksLikeSecret(value: string): boolean {
  if (typeof value !== 'string' || !value) return false;
  if (SECRET_PREFIX_RE.test(value)) return true;
  const trimmed = value.trim();
  if (trimmed.length >= 32 && !/\s/.test(trimmed) && !/^[a-z0-9_:./-]+$/i.test(trimmed)) {
    const classes =
      Number(/[a-z]/.test(trimmed)) +
      Number(/[A-Z]/.test(trimmed)) +
      Number(/[0-9]/.test(trimmed)) +
      Number(/[^A-Za-z0-9]/.test(trimmed));
    if (classes >= 3) return true;
  }
  if (trimmed.length >= 40 && /^[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
    const hasLower = /[a-z]/.test(trimmed);
    const hasUpper = /[A-Z]/.test(trimmed);
    const hasDigit = /[0-9]/.test(trimmed);
    if (hasLower && hasUpper && hasDigit) return true;
  }
  return false;
}

function scrubText(raw: string): string {
  const cleaned = String(raw ?? '').replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned
    .replace(SECRET_PREFIX_RE, ' [REDACTED]')
    .replace(/\b[A-Za-z0-9+/=_-]{36,}\b/g, (tok) => (looksLikeSecret(tok) ? '[REDACTED]' : tok))
    .slice(0, 240);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

const VALID_KINDS = new Set<string>(CREDENTIAL_KINDS);
const VALID_VIAS = new Set<string>(CREDENTIAL_VIAS);
const ALLOWED_CRED_KEYS = new Set([
  'provider',
  'kind',
  'scopes',
  'mutating',
  'offline_capable',
  'optional',
  'via',
  'any_of_group',
  'env_fallback',
]);

export interface ParseCredentialsOptions {
  /** Skill's declared `env:` list, used only to check implicit single-provider fallback ambiguity. */
  skillEnv?: readonly string[];
  /** When true, require explicit `offline_capable` boolean and disallow unknown fields. */
  strict?: boolean;
}

/**
 * Validate and normalize a `credentials:` frontmatter list into typed
 * `CredentialRequirement[]` entries plus human-readable problem strings.
 */
export function parseCredentialRequirements(
  raw: unknown,
  opts: ParseCredentialsOptions = {},
): { credentials: CredentialRequirement[]; problems: string[] } {
  if (raw === undefined || raw === null) return { credentials: [], problems: [] };
  if (!Array.isArray(raw)) {
    return { credentials: [], problems: ['credentials must be a list of credential objects'] };
  }
  const credentials: CredentialRequirement[] = [];
  const problems: string[] = [];

  raw.forEach((entry, idx) => {
    const label = `credentials[${idx}]`;
    if (!isRecord(entry)) {
      problems.push(`${label} must be an object`);
      return;
    }
    if (opts.strict) {
      for (const k of Object.keys(entry)) {
        if (!ALLOWED_CRED_KEYS.has(k)) {
          problems.push(`${label} has unknown key ${JSON.stringify(k)}`);
        }
      }
    }
    const provider = entry.provider;
    if (typeof provider !== 'string' || !PROVIDER_SLUG_RE.test(provider)) {
      problems.push(`${label}.provider must match /^[a-z][a-z0-9_-]{0,47}$/`);
      return;
    }
    if (looksLikeSecret(provider)) {
      problems.push(`${label}.provider must not contain a secret value`);
      return;
    }
    const kind = entry.kind;
    if (typeof kind !== 'string' || !VALID_KINDS.has(kind)) {
      problems.push(`${label}.kind must be one of oauth2, bearer, api_key`);
      return;
    }
    if (!Array.isArray(entry.scopes) || entry.scopes.length === 0) {
      problems.push(`${label}.scopes must be a non-empty list of scope strings`);
      return;
    }
    const scopes: string[] = [];
    let badScope = false;
    for (const s of entry.scopes) {
      if (typeof s !== 'string' || !s.trim()) {
        problems.push(`${label}.scopes entries must be non-empty strings`);
        badScope = true;
        break;
      }
      if (looksLikeSecret(s)) {
        problems.push(`${label}.scopes must not contain secret-like literals`);
        badScope = true;
        break;
      }
      scopes.push(s.replace(CONTROL_CHARS_RE, '').trim());
    }
    if (badScope) return;

    if (typeof entry.mutating !== 'boolean') {
      problems.push(`${label}.mutating must be a boolean`);
      return;
    }

    let offlineCapable = false;
    if (entry.offline_capable !== undefined) {
      if (typeof entry.offline_capable !== 'boolean') {
        problems.push(`${label}.offline_capable must be a boolean`);
        return;
      }
      offlineCapable = entry.offline_capable;
    } else if (opts.strict) {
      problems.push(`${label}.offline_capable must be a boolean`);
      return;
    }

    let optional = false;
    if (entry.optional !== undefined) {
      if (typeof entry.optional !== 'boolean') {
        problems.push(`${label}.optional must be a boolean`);
        return;
      }
      optional = entry.optional;
    }

    let via: CredentialVia = 'direct';
    if (entry.via !== undefined) {
      if (typeof entry.via !== 'string' || !VALID_VIAS.has(entry.via)) {
        problems.push(`${label}.via must be one of direct, env, gbrain_connector, cli_auth`);
        return;
      }
      via = entry.via as CredentialVia;
    }

    let anyOfGroup: string | undefined;
    if (entry.any_of_group !== undefined && entry.any_of_group !== null) {
      if (typeof entry.any_of_group !== 'string' || !PROVIDER_SLUG_RE.test(entry.any_of_group)) {
        problems.push(`${label}.any_of_group must match /^[a-z][a-z0-9_-]{0,47}$/`);
        return;
      }
      if (looksLikeSecret(entry.any_of_group)) {
        problems.push(`${label}.any_of_group must not contain a secret value`);
        return;
      }
      anyOfGroup = entry.any_of_group;
    }

    let envFallback: string | string[] | null | undefined = undefined;
    if ('env_fallback' in entry) {
      const ef = entry.env_fallback;
      if (ef === null) {
        envFallback = null;
      } else if (typeof ef === 'string') {
        if (!ENV_VAR_NAME_RE.test(ef) || looksLikeSecret(ef)) {
          problems.push(`${label}.env_fallback must be an uppercase environment variable name`);
          return;
        }
        envFallback = ef;
      } else if (Array.isArray(ef)) {
        if (ef.length === 0) {
          problems.push(`${label}.env_fallback list must not be empty`);
          return;
        }
        const seen = new Set<string>();
        const list: string[] = [];
        for (const v of ef) {
          if (typeof v !== 'string' || !ENV_VAR_NAME_RE.test(v) || looksLikeSecret(v)) {
            problems.push(`${label}.env_fallback entries must be uppercase environment variable names`);
            return;
          }
          if (seen.has(v)) {
            problems.push(`${label}.env_fallback has duplicate variable ${v}`);
            return;
          }
          seen.add(v);
          list.push(v);
        }
        envFallback = list;
      } else if (ef !== undefined) {
        problems.push(`${label}.env_fallback must be an env var name, a list of names, or null`);
        return;
      }
    }

    if (via === 'gbrain_connector') {
      if (envFallback !== undefined && envFallback !== null) {
        problems.push(`${label}.env_fallback must be null or omitted when via is gbrain_connector`);
        return;
      }
      envFallback = null;
    }

    credentials.push({
      provider,
      kind: kind as CredentialKind,
      scopes,
      mutating: entry.mutating,
      offline_capable: offlineCapable,
      optional,
      via,
      ...(anyOfGroup ? { any_of_group: anyOfGroup } : {}),
      ...(envFallback !== undefined ? { env_fallback: envFallback } : {}),
    });
  });

  // Round-2 Amendment #5: implicit env_fallback is allowed only when unambiguous (single non-connector provider).
  const directEntries = credentials.filter((c) => c.via !== 'gbrain_connector');
  if (directEntries.length > 1) {
    directEntries.forEach((c) => {
      if (c.env_fallback === undefined || c.env_fallback === null) {
        problems.push(
          `credentials provider ${JSON.stringify(c.provider)} must declare an explicit env_fallback on multi-provider skills`,
        );
      }
    });
  } else if (directEntries.length === 1 && directEntries[0]!.env_fallback === undefined) {
    const candidates = (opts.skillEnv ?? []).filter((v) => ENV_VAR_NAME_RE.test(v));
    if (opts.strict && candidates.length !== 1) {
      problems.push(
        `credentials provider ${JSON.stringify(directEntries[0]!.provider)} omits env_fallback, which requires exactly one unambiguous env: variable`,
      );
    }
  }

  return { credentials, problems };
}

function worstRequiredState(states: readonly ReadinessState[]): ReadinessState {
  if (states.length === 0) return 'not_required';
  if (states.every((s) => s === 'ready')) return 'ready';
  if (states.includes('expired')) return 'expired';
  if (states.includes('missing')) return 'missing';
  if (states.includes('backend_unavailable')) return 'backend_unavailable';
  if (states.includes('not_checked')) return 'not_checked';
  return 'not_required';
}

function bestGroupState(states: readonly ReadinessState[]): ReadinessState {
  if (states.includes('ready')) return 'ready';
  if (states.includes('expired')) return 'expired';
  if (states.includes('backend_unavailable')) return 'backend_unavailable';
  if (states.includes('not_checked')) return 'not_checked';
  return 'missing';
}

/**
 * Aggregate per-requirement readiness items into one skill-level ReadinessState,
 * respecting `optional` items and `any_of_group` alternatives.
 */
export function aggregateReadiness(items: readonly CredentialGrantReadiness[]): ReadinessState {
  const required = items.filter((item) => !item.optional);
  if (required.length === 0) return 'not_required';
  const units: ReadinessState[] = [];
  const groups = new Map<string, ReadinessState[]>();
  for (const item of required) {
    if (item.any_of_group) {
      const list = groups.get(item.any_of_group) ?? [];
      list.push(item.readiness);
      groups.set(item.any_of_group, list);
    } else {
      units.push(item.readiness);
    }
  }
  for (const groupStates of groups.values()) {
    units.push(bestGroupState(groupStates));
  }
  return worstRequiredState(units);
}

function resolveEnvCandidates(
  req: CredentialRequirement,
  allReqs: readonly CredentialRequirement[],
  ctx?: CredentialReadinessContext,
): string[] {
  if (req.via === 'gbrain_connector' || req.env_fallback === null) return [];
  if (typeof req.env_fallback === 'string') return [req.env_fallback];
  if (Array.isArray(req.env_fallback)) return [...req.env_fallback];
  const directCount = allReqs.filter((r) => r.via !== 'gbrain_connector').length;
  if (directCount === 1 && ctx?.skillEnv && ctx.skillEnv.length === 1 && ENV_VAR_NAME_RE.test(ctx.skillEnv[0]!)) {
    return [ctx.skillEnv[0]!];
  }
  return [];
}

function validateRequirementsOrThrow(reqs: readonly CredentialRequirement[]): void {
  if (!Array.isArray(reqs)) {
    throw new CredentialError(
      'credential_invalid_requirement',
      'Credential requirements must be an array.',
      { suggestion: 'Pass an array of CredentialRequirement objects from SKILL.md frontmatter.' },
    );
  }
  for (let i = 0; i < reqs.length; i++) {
    const r = reqs[i]!;
    if (!r || typeof r.provider !== 'string' || !PROVIDER_SLUG_RE.test(r.provider)) {
      throw new CredentialError(
        'credential_invalid_requirement',
        `Invalid credential provider at index ${i}.`,
        { suggestion: 'Use a lowercase provider slug matching /^[a-z][a-z0-9_-]{0,47}$/.' },
        { index: i },
      );
    }
    if (!VALID_KINDS.has(r.kind)) {
      throw new CredentialError(
        'credential_invalid_requirement',
        `Invalid credential kind for provider ${r.provider}.`,
        { suggestion: 'Use one of: oauth2, bearer, api_key.' },
        { provider: r.provider },
      );
    }
  }
}

function accountFor(req: CredentialRequirement, ctx?: CredentialReadinessContext): string {
  const raw = ctx?.accountByProvider?.[req.provider];
  if (typeof raw === 'string' && raw.trim() && !looksLikeSecret(raw)) {
    return raw.replace(CONTROL_CHARS_RE, '').trim();
  }
  return 'default';
}

function hasEnvValue(env: Record<string, string | undefined>, name: string): boolean {
  if (!ENV_VAR_NAME_RE.test(name)) return false;
  const value = env[name];
  return typeof value === 'string' && value.trim() !== '';
}

function missingEnvFix(req: CredentialRequirement, candidates: readonly string[]): string {
  if (req.via === 'gbrain_connector') {
    return `Configure the ${req.provider} connector in a linked GBrain installation.`;
  }
  if (candidates.length === 0) {
    return `Declare env_fallback for provider ${req.provider} or configure a credential backend.`;
  }
  const names = candidates.join(' or ');
  if (req.via === 'cli_auth') {
    return `Sign in with the ${req.provider} CLI or configure ${names} in your environment (backend: env).`;
  }
  return `Configure ${names} in your environment or .env file (backend: env).`;
}

export interface EnvCredentialProviderOptions {
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

/**
 * Default standalone CredentialProvider.
 * Checks env-var presence using readEnv semantics (blank/whitespace treated as unset)
 * with zero external dependencies and zero secret values returned.
 */
export class EnvCredentialProvider implements CredentialProvider {
  readonly name = 'env';
  private readonly env: Record<string, string | undefined>;
  private readonly now: () => Date;

  constructor(opts: EnvCredentialProviderOptions = {}) {
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? (() => new Date());
  }

  async checkReadiness(
    reqs: readonly CredentialRequirement[],
    ctx?: CredentialReadinessContext,
  ): Promise<CredentialReadinessReport> {
    validateRequirementsOrThrow(reqs);
    const checkedAt = this.now().toISOString();
    const items: CredentialGrantReadiness[] = reqs.map((req) => {
      const account = accountFor(req, ctx);
      const via: CredentialVia = req.via ?? 'direct';
      const optional = Boolean(req.optional);
      const base = {
        grant_id: `${req.provider}:${account}`,
        provider: req.provider,
        account,
        kind: req.kind,
        scopes: [...req.scopes],
        mutating: Boolean(req.mutating),
        offline_capable: Boolean(req.offline_capable),
        optional,
        via,
        ...(req.any_of_group ? { any_of_group: req.any_of_group } : {}),
        checked_at: checkedAt,
      };
      if (via === 'gbrain_connector') {
        return {
          ...base,
          readiness: 'not_checked' as const,
          location: 'none' as const,
          fix: missingEnvFix(req, []),
        };
      }
      const candidates = resolveEnvCandidates(req, reqs, ctx);
      const ready = candidates.some((name) => hasEnvValue(this.env, name));
      return {
        ...base,
        readiness: ready ? ('ready' as const) : ('missing' as const),
        location: ready ? ('local_env' as const) : ('none' as const),
        ...(candidates.length ? { env_vars: candidates } : {}),
        ...(ready ? {} : { fix: missingEnvFix(req, candidates) }),
      };
    });
    return {
      contract_version: CREDENTIALS_CONTRACT_VERSION,
      provider_name: this.name,
      authoritative: true,
      readiness: aggregateReadiness(items),
      checked_at: checkedAt,
      items,
    };
  }
}

export interface GBrainCredsStatusEntry {
  id: string;
  provider: string;
  account?: string;
  kind?: CredentialKind;
  scopes?: string[];
  grant_generation?: number;
  mutating?: boolean;
  offline_capable?: boolean;
  readiness?: 'ready' | 'expired' | 'missing';
  expiry?: string;
}

export interface GBrainCredsStatusPayload {
  ok?: boolean;
  authoritative?: boolean;
  checked_at?: string;
  credentials?: Record<string, GBrainCredsStatusEntry> | GBrainCredsStatusEntry[];
}

export type GBrainCliExec = (
  bin: string,
  args: string[],
  opts: { timeoutMs: number; maxBuffer: number; env?: Record<string, string | undefined> },
) => Promise<{ stdout: string; stderr: string }>;

export interface GBrainCliCredentialProviderOptions {
  gbrainBin?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  env?: Record<string, string | undefined>;
  exec?: GBrainCliExec;
  now?: () => Date;
}

const DEFAULT_CLI_TIMEOUT_MS = 5_000;
const DEFAULT_CLI_MAX_BUFFER = 1024 * 1024;

function defaultCliExec(
  bin: string,
  args: string[],
  opts: { timeoutMs: number; maxBuffer: number; env?: Record<string, string | undefined> },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      {
        timeout: opts.timeoutMs,
        maxBuffer: opts.maxBuffer,
        env: opts.env as NodeJS.ProcessEnv | undefined,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string; stderr?: string };
          e.stderr = stderr;
          reject(e);
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

function normalizeStatusEntries(payload: GBrainCredsStatusPayload): GBrainCredsStatusEntry[] {
  const raw = payload.credentials;
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : Object.values(raw);
  const safe: GBrainCredsStatusEntry[] = [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const provider = typeof entry.provider === 'string' && PROVIDER_SLUG_RE.test(entry.provider) ? entry.provider : null;
    if (!provider) continue;
    const account =
      typeof entry.account === 'string' && entry.account.trim() && !looksLikeSecret(entry.account)
        ? entry.account.replace(CONTROL_CHARS_RE, '').trim()
        : undefined;
    const id =
      typeof entry.id === 'string' && entry.id.trim() && !looksLikeSecret(entry.id)
        ? entry.id.replace(CONTROL_CHARS_RE, '').trim()
        : `${provider}:${account ?? 'default'}`;
    const readiness =
      entry.readiness === 'ready' || entry.readiness === 'expired' || entry.readiness === 'missing'
        ? entry.readiness
        : undefined;
    const grantGen =
      typeof entry.grant_generation === 'number' && Number.isFinite(entry.grant_generation)
        ? entry.grant_generation
        : undefined;
    safe.push({
      id,
      provider,
      ...(account ? { account } : {}),
      ...(typeof entry.kind === 'string' && VALID_KINDS.has(entry.kind) ? { kind: entry.kind as CredentialKind } : {}),
      ...(Array.isArray(entry.scopes)
        ? { scopes: entry.scopes.filter((s): s is string => typeof s === 'string' && !looksLikeSecret(s)) }
        : {}),
      ...(grantGen !== undefined ? { grant_generation: grantGen } : {}),
      ...(typeof entry.mutating === 'boolean' ? { mutating: entry.mutating } : {}),
      ...(typeof entry.offline_capable === 'boolean' ? { offline_capable: entry.offline_capable } : {}),
      ...(readiness ? { readiness } : {}),
    });
  }
  return safe;
}

/**
 * Thin readiness adapter invoking secret-free `gbrain creds status --json` with a
 * bounded timeout. Degrades gracefully to `backend_unavailable` with a scrubbed
 * cause when `gbrain` is absent, times out, or returns an error.
 */
export class GBrainCliCredentialProvider implements CredentialProvider {
  readonly name = 'gbrain-cli';
  private readonly gbrainBin: string;
  private readonly timeoutMs: number;
  private readonly maxBuffer: number;
  private readonly env?: Record<string, string | undefined>;
  private readonly exec: GBrainCliExec;
  private readonly now: () => Date;

  constructor(opts: GBrainCliCredentialProviderOptions = {}) {
    this.gbrainBin = opts.gbrainBin ?? 'gbrain';
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
    this.maxBuffer = opts.maxBuffer ?? DEFAULT_CLI_MAX_BUFFER;
    this.env = opts.env;
    this.exec = opts.exec ?? defaultCliExec;
    this.now = opts.now ?? (() => new Date());
  }

  async checkReadiness(
    reqs: readonly CredentialRequirement[],
    ctx?: CredentialReadinessContext,
  ): Promise<CredentialReadinessReport> {
    validateRequirementsOrThrow(reqs);
    const checkedAt = this.now().toISOString();
    if (reqs.length === 0) {
      return {
        contract_version: CREDENTIALS_CONTRACT_VERSION,
        provider_name: this.name,
        authoritative: true,
        readiness: 'not_required',
        checked_at: checkedAt,
        items: [],
      };
    }

    const unavailable = (cause: string): CredentialReadinessReport => {
      const safeCause = scrubText(cause) || 'gbrain creds status is unavailable';
      const items: CredentialGrantReadiness[] = reqs.map((req) => {
        const account = accountFor(req, ctx);
        return {
          grant_id: `${req.provider}:${account}`,
          provider: req.provider,
          account,
          kind: req.kind,
          scopes: [...req.scopes],
          mutating: Boolean(req.mutating),
          offline_capable: Boolean(req.offline_capable),
          optional: Boolean(req.optional),
          via: req.via ?? 'direct',
          ...(req.any_of_group ? { any_of_group: req.any_of_group } : {}),
          readiness: 'backend_unavailable' as const,
          location: 'none' as const,
          checked_at: checkedAt,
          cause: safeCause,
          fix: 'Verify GBrain is installed and responsive, then re-run readiness check.',
        };
      });
      return {
        contract_version: CREDENTIALS_CONTRACT_VERSION,
        provider_name: this.name,
        authoritative: false,
        readiness: aggregateReadiness(items),
        checked_at: checkedAt,
        items,
        cause: safeCause,
      };
    };

    let stdout: string;
    try {
      const res = await this.exec(this.gbrainBin, ['creds', 'status', '--json'], {
        timeoutMs: this.timeoutMs,
        maxBuffer: this.maxBuffer,
        env: this.env,
      });
      stdout = res.stdout;
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string; stderr?: string };
      if (e?.code === 'ENOENT') {
        return unavailable(`gbrain binary not found (${this.gbrainBin})`);
      }
      if (e?.killed || e?.code === 'ETIMEDOUT') {
        return unavailable(`gbrain creds status timed out after ${this.timeoutMs}ms`);
      }
      const detail = scrubText(e?.stderr || e?.message || 'command failed');
      return unavailable(`gbrain creds status failed: ${detail}`);
    }

    let payload: GBrainCredsStatusPayload;
    try {
      const parsed = JSON.parse(stdout);
      if (!isRecord(parsed)) return unavailable('gbrain creds status returned non-object JSON');
      payload = parsed as GBrainCredsStatusPayload;
    } catch {
      return unavailable('gbrain creds status returned invalid JSON');
    }

    if (payload.ok === false || payload.authoritative === false) {
      return unavailable('gbrain creds status reported non-authoritative state');
    }

    const entries = normalizeStatusEntries(payload);
    const byId = new Map(entries.map((e) => [e.id, e]));
    const byProvider = new Map<string, GBrainCredsStatusEntry[]>();
    for (const entry of entries) {
      const list = byProvider.get(entry.provider) ?? [];
      list.push(entry);
      byProvider.set(entry.provider, list);
    }

    const reportTime =
      typeof payload.checked_at === 'string' && !Number.isNaN(Date.parse(payload.checked_at))
        ? payload.checked_at
        : checkedAt;

    const items: CredentialGrantReadiness[] = reqs.map((req) => {
      const requestedAccount = ctx?.accountByProvider?.[req.provider];
      const account = accountFor(req, ctx);
      const exactId = `${req.provider}:${account}`;
      let matched = byId.get(exactId);
      if (!matched && !requestedAccount) {
        const providerMatches = byProvider.get(req.provider) ?? [];
        matched = providerMatches.find((m) => m.readiness === 'ready') ?? providerMatches[0];
      }

      const resolvedAccount = matched?.account ?? (matched?.id.includes(':') ? matched.id.split(':').slice(1).join(':') : account);
      const grantId = matched?.id ?? exactId;
      const readiness: ReadinessState = matched?.readiness ?? 'missing';
      const location: CredentialLocation = readiness === 'ready' ? 'gateway' : 'none';
      return {
        grant_id: grantId,
        provider: req.provider,
        account: resolvedAccount || account,
        kind: req.kind,
        scopes: [...req.scopes],
        mutating: Boolean(req.mutating),
        offline_capable: Boolean(req.offline_capable),
        optional: Boolean(req.optional),
        via: req.via ?? 'direct',
        ...(req.any_of_group ? { any_of_group: req.any_of_group } : {}),
        readiness,
        location,
        checked_at: reportTime,
        ...(matched?.grant_generation !== undefined ? { grant_generation: matched.grant_generation } : {}),
        ...(readiness === 'ready'
          ? {}
          : {
              fix:
                readiness === 'expired'
                  ? `Refresh the ${req.provider} credential in GBrain.`
                  : `Configure the ${req.provider} credential in GBrain (backend: gbrain-cli).`,
            }),
      };
    });

    return {
      contract_version: CREDENTIALS_CONTRACT_VERSION,
      provider_name: this.name,
      authoritative: true,
      readiness: aggregateReadiness(items),
      checked_at: reportTime,
      items,
    };
  }
}

export interface CompositeCredentialProviderOptions {
  /** Provider for direct/env/cli_auth requirements. Defaults to EnvCredentialProvider. */
  directProvider?: CredentialProvider;
  /** Provider for via: 'gbrain_connector' requirements (e.g. GBrainCliCredentialProvider). */
  connectorProvider?: CredentialProvider;
  now?: () => Date;
}

/**
 * Routes direct/env/cli_auth requirements to `directProvider` and
 * `via: "gbrain_connector"` requirements to `connectorProvider`, matching the
 * host execution boundary where direct API keys come from the execution env
 * and connector OAuth grants live in GBrain.
 */
export class CompositeCredentialProvider implements CredentialProvider {
  readonly name: string;
  private readonly directProvider: CredentialProvider;
  private readonly connectorProvider?: CredentialProvider;
  private readonly now: () => Date;

  constructor(opts: CompositeCredentialProviderOptions = {}) {
    this.directProvider = opts.directProvider ?? new EnvCredentialProvider();
    this.connectorProvider = opts.connectorProvider;
    this.now = opts.now ?? (() => new Date());
    this.name = this.connectorProvider
      ? `${this.directProvider.name}+${this.connectorProvider.name}`
      : this.directProvider.name;
  }

  async checkReadiness(
    reqs: readonly CredentialRequirement[],
    ctx?: CredentialReadinessContext,
  ): Promise<CredentialReadinessReport> {
    validateRequirementsOrThrow(reqs);
    const checkedAt = this.now().toISOString();
    if (reqs.length === 0) {
      return {
        contract_version: CREDENTIALS_CONTRACT_VERSION,
        provider_name: this.name,
        authoritative: true,
        readiness: 'not_required',
        checked_at: checkedAt,
        items: [],
      };
    }

    const directIdx: number[] = [];
    const directReqs: CredentialRequirement[] = [];
    const connectorIdx: number[] = [];
    const connectorReqs: CredentialRequirement[] = [];

    reqs.forEach((req, idx) => {
      if (req.via === 'gbrain_connector' && this.connectorProvider) {
        connectorIdx.push(idx);
        connectorReqs.push(req);
      } else {
        directIdx.push(idx);
        directReqs.push(req);
      }
    });

    const [directReport, connectorReport] = await Promise.all([
      directReqs.length ? this.directProvider.checkReadiness(directReqs, ctx) : Promise.resolve(null),
      connectorReqs.length && this.connectorProvider
        ? this.connectorProvider.checkReadiness(connectorReqs, ctx)
        : Promise.resolve(null),
    ]);

    const items = new Array<CredentialGrantReadiness>(reqs.length);
    if (directReport) {
      directIdx.forEach((origIdx, i) => {
        items[origIdx] = directReport.items[i]!;
      });
    }
    if (connectorReport) {
      connectorIdx.forEach((origIdx, i) => {
        items[origIdx] = connectorReport.items[i]!;
      });
    }

    const authoritative =
      (directReport ? directReport.authoritative : true) &&
      (connectorReport ? connectorReport.authoritative : true);
    const causes = [directReport?.cause, connectorReport?.cause].filter(Boolean) as string[];

    return {
      contract_version: CREDENTIALS_CONTRACT_VERSION,
      provider_name: this.name,
      authoritative,
      readiness: aggregateReadiness(items),
      checked_at: checkedAt,
      items,
      ...(causes.length ? { cause: causes.join('; ') } : {}),
    };
  }
}
