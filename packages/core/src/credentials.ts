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
  any_of_min?: number;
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
  any_of_min?: number;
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
  "(^|[\\s=:'\"({\\[,;?/&<>|])(?:" +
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
    ')|()-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----',
);

const SECRET_PREFIX_GLOBAL_RE = new RegExp(SECRET_PREFIX_RE.source, 'g');
const PEM_BLOCK_RE = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )*PRIVATE KEY-----|$)/gi;
const URL_TOKEN_RE = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^\s'"(){}<>]+/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /(?:^|&)(?:x-amz-signature|x-amz-security-token|x-amz-credential|x-goog-signature|signature|sig|token|access_token|id_token|refresh_token|api_key|apikey|key|secret|auth|password|passwd|sas|se|sp|sv)=/i;

function splitBalancedTrailingBrackets(raw: string): { url: string; suffix: string } {
  let end = raw.length;
  if (raw.endsWith(']')) {
    let excess = 0;
    for (let i = 0; i < end; i++) {
      if (raw[i] === ']') excess++;
      else if (raw[i] === '[') excess--;
    }
    while (excess > 0 && raw[end - 1] === ']') { end--; excess--; }
  }
  return { url: raw.slice(0, end), suffix: raw.slice(end) };
}

function diagnosticUrlParts(url: string) {
  const schemeEnd = url.indexOf('://') + 3;
  const path = url.indexOf('/', schemeEnd);
  const at = url.lastIndexOf('@', path === -1 ? url.length : path);
  const host = at >= schemeEnd ? at + 1 : schemeEnd;
  const query = url.indexOf('?', host);
  const fragment = url.indexOf('#', host);
  return { schemeEnd, host, query, fragment };
}

function hasSecretUrl(value: string): boolean {
  if (!value.includes('://')) return false;
  URL_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = URL_TOKEN_RE.exec(value)) !== null) {
    const { url: u } = splitBalancedTrailingBrackets(m[0]);
    const { schemeEnd, host, query: qIdx, fragment: hIdx } = diagnosticUrlParts(u);
    if (host !== schemeEnd) return true;
    if (qIdx !== -1) {
      const query = hIdx !== -1 && hIdx > qIdx ? u.slice(qIdx + 1, hIdx) : u.slice(qIdx + 1);
      if (SENSITIVE_QUERY_PARAM_RE.test(query)) return true;
    }
    if (hIdx !== -1) {
      const frag = u.slice(hIdx + 1);
      if (SENSITIVE_QUERY_PARAM_RE.test(frag)) return true;
    }
  }
  return false;
}

function scrubUrlsInCause(text: string): string {
  if (!text.includes('://')) return text;
  URL_TOKEN_RE.lastIndex = 0;
  return text.replace(URL_TOKEN_RE, (raw) => {
    const { url: u, suffix } = splitBalancedTrailingBrackets(raw);
    const { schemeEnd, host, query, fragment } = diagnosticUrlParts(u);
    const cut = Math.min(query < 0 ? u.length : query, fragment < 0 ? u.length : fragment);
    return u.slice(0, schemeEnd) + (host === schemeEnd ? '' : '[REDACTED]@') +
      u.slice(host, cut) + (cut === u.length ? '' : u[cut] + '[REDACTED]') + suffix;
  });
}
const AUTH_HEADER_SCHEME_SOURCE = 'authorization\\s*:\\s*(?:bearer|basic|token)\\s+(?:"(?:[^"\\\\\\r\\n]|\\\\.)*"?|\'(?:[^\'\\\\\\r\\n]|\\\\.)*\'?|[^\\s\'"\\]);,}]+)';
const AUTH_HEADER_SCHEME_RE = new RegExp(AUTH_HEADER_SCHEME_SOURCE, 'gi');
const AUTH_HEADER_SCHEME_TEST_RE = new RegExp(AUTH_HEADER_SCHEME_SOURCE, 'i');
const BEARER_BASIC_RE = /\b(?:bearer|basic)\s+("(?:[^"\\\r\n]|\\.)*"?|'(?:[^'\\\r\n]|\\.)*'?|[^\s'"\]);,}]+)/gi;
const BARE_TOKEN_RE = /\btoken\s+("(?:[^"\\\r\n]|\\.)*"?|'(?:[^'\\\r\n]|\\.)*'?|[^\s'"\]);,}]+)/gi;
const AUTH_PROSE_WORDS = new Set([
  'credential',
  'credentials',
  'auth',
  'authentication',
  'token',
  'tokens',
  'header',
  'scheme',
  'grant',
  'mode',
  'type',
]);
const INLINE_SECRET_KV_SOURCE = '(?:["\']|(?<![A-Za-z0-9]))(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|id[_-]?token|bearer|token|key|password|passwd|secret)(?:\\b|(?=["\']))["\']?\\s*[:=]\\s*(?:"(?:[^"\\\\\\r\\n]|\\\\.)*"?|\'(?:[^\'\\\\\\r\\n]|\\\\.)*\'?|[^\\s\'"\\]);,}]+)';
const INLINE_SECRET_KV_RE = new RegExp(INLINE_SECRET_KV_SOURCE, 'gi');
const INLINE_SECRET_KV_TEST_RE = new RegExp(INLINE_SECRET_KV_SOURCE, 'i');
const SAFE_CRED_SCOPE_RE =
  /^(?:token|key|secret|api_key|bearer):(?:read|readonly|write|list|get|create|update|delete|manage|rotate|revoke|invoke|admin|all|\*)$/;
const HIGH_ENTROPY_SPAN_RE = /[A-Za-z0-9+/_-]{34,}(?:={1,2})?/g;
const MAX_SCRUB_INPUT_CHARS = 4096;
const EMAIL_OR_GRANT_ID_RE =
  /^(?:[a-z][a-z0-9_-]{0,47}:)?(?:[A-Za-z0-9._-]{1,64}\/)?[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$/;
const NON_SPACE_CONTROL_RE =
  /\u001b\[[0-9;?]*[ -\/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const CONTROL_CHARS_RE =
  /\u001b\[[0-9;?]*[ -\/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const STRICT_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

function parseCanonicalIso(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const m = STRICT_ISO_RE.exec(raw);
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  if (m[7]) {
    const tzH = Number(m[8]);
    const tzM = Number(m[9]);
    if (tzH > 23 || tzM > 59) return undefined;
  }
  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() + 1 !== month ||
    checkDate.getUTCDate() !== day
  ) {
    return undefined;
  }
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) return undefined;
  return new Date(ms).toISOString();
}

function hasNonProseBearerOrBasic(value: string): boolean {
  for (const m of value.matchAll(BEARER_BASIC_RE)) {
    const val = m[1] ?? '';
    const quoted = val.startsWith('"') || val.startsWith("'");
    if (quoted || !AUTH_PROSE_WORDS.has(val.toLowerCase())) return true;
  }
  return false;
}

function checkSecretSingle(value: string, allowCredScopeSyntax = false): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  if (SECRET_PREFIX_RE.test(value)) return true;
  if (hasSecretUrl(value)) return true;
  if (AUTH_HEADER_SCHEME_TEST_RE.test(value)) return true;
  if (!(allowCredScopeSyntax && SAFE_CRED_SCOPE_RE.test(trimmed)) && INLINE_SECRET_KV_TEST_RE.test(value)) {
    return true;
  }
  if (hasNonProseBearerOrBasic(value)) return true;
  if (EMAIL_OR_GRANT_ID_RE.test(trimmed)) return false;
  if (trimmed.length >= 32 && !/\s/.test(trimmed) && !/^[a-z0-9_:./-]+$/i.test(trimmed)) {
    const classes =
      Number(/[a-z]/.test(trimmed)) +
      Number(/[A-Z]/.test(trimmed)) +
      Number(/[0-9]/.test(trimmed)) +
      Number(/[^A-Za-z0-9]/.test(trimmed));
    if (classes >= 3) return true;
  }
  const isHighEntropySegment = (seg: string): boolean => {
    if (seg.length < 40 || !/^[A-Za-z0-9+/=_-]+$/.test(seg)) return false;
    return /[a-z]/.test(seg) && /[A-Z]/.test(seg) && /[0-9]/.test(seg);
  };
  if (isHighEntropySegment(trimmed)) return true;
  if (trimmed.length >= 40) {
    for (const token of trimmed.split(/\s+/)) {
      if (token.length < 40 || EMAIL_OR_GRANT_ID_RE.test(token)) continue;
      if (isHighEntropySegment(token)) return true;
      for (const comp of token.split(/[:.]/)) {
        if (isHighEntropySegment(comp)) return true;
      }
      for (const seg of token.split(/[()[\]{}<>"',;?/=@:.|]+/)) {
        if (isHighEntropySegment(seg)) return true;
      }
    }
  }
  return false;
}

/** Detect secret-like literal strings (including control/bidi/zero-width-split variants) so they are refused in frontmatter and scrubbed from error causes. */
export function looksLikeSecret(value: string): boolean {
  if (typeof value !== 'string' || !value) return false;
  if (checkSecretSingle(value, false)) return true;
  const stripped = value.replace(CONTROL_CHARS_RE, '');
  if (stripped !== value && checkSecretSingle(stripped, false)) return true;
  return false;
}

/** Scope-aware variant of looksLikeSecret allowing narrow capability-verb scopes such as "token:read" or "secret:read". */
export function looksLikeSecretScope(value: string): boolean {
  if (typeof value !== 'string' || !value) return false;
  if (checkSecretSingle(value, true)) return true;
  const stripped = value.replace(CONTROL_CHARS_RE, '');
  if (stripped !== value && checkSecretSingle(stripped, true)) return true;
  return false;
}

export function scrubCredentialCause(raw: string): string {
  if (typeof raw !== 'string' || !raw) return '';
  if (raw.length > MAX_SCRUB_INPUT_CHARS) return '[REDACTED]';
  const cleaned = raw.replace(NON_SPACE_CONTROL_RE, '')
    .replace(/\b(?:set-cookie|cookie)[ \t]*:[^\r\n]*/gi, '[REDACTED]')
    .replace(/[\t\n\r\v\f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const afterPem = /private key/i.test(cleaned) ? cleaned.replace(PEM_BLOCK_RE, '[REDACTED]') : cleaned;
  const afterUrl = scrubUrlsInCause(afterPem);
  return afterUrl
    .replace(AUTH_HEADER_SCHEME_RE, '[REDACTED]')
    .replace(BEARER_BASIC_RE, (full, val: string) => {
      const quoted = val.startsWith('"') || val.startsWith("'");
      if (!quoted && AUTH_PROSE_WORDS.has(val.toLowerCase())) return full;
      return '[REDACTED]';
    })
    .replace(INLINE_SECRET_KV_RE, '[REDACTED]')
    .replace(BARE_TOKEN_RE, (full, val: string) => {
      const quoted = val.startsWith('"') || val.startsWith("'");
      const inner = quoted
        ? val.slice(1, val.endsWith(val[0]!) && val.length > 1 ? -1 : undefined)
        : val;
      if (quoted && inner.length > 0) return '[REDACTED]';
      return looksLikeSecret(inner) || /[0-9_+=/.:-]/.test(inner) ? '[REDACTED]' : full;
    })
    .replace(SECRET_PREFIX_GLOBAL_RE, (_m, pre: string | undefined) => (pre ?? '') + '[REDACTED]')
    .replace(HIGH_ENTROPY_SPAN_RE, (span: string) => {
      if (looksLikeSecret(span)) return '[REDACTED]';
      if (span.includes('/')) {
        let changed = false;
        const parts = span.split('/').map((seg) => {
          if (seg.length >= 32 && looksLikeSecret(seg)) {
            changed = true;
            return '[REDACTED]';
          }
          return seg;
        });
        if (changed) return parts.join('/');
      }
      return span;
    })
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

const VALID_KINDS = new Set<string>(CREDENTIAL_KINDS);
const VALID_VIAS = new Set<string>(CREDENTIAL_VIAS);
const VALID_READINESS_SET = new Set<string>(READINESS_STATES);
const VALID_LOCATION_SET = new Set<string>(CREDENTIAL_LOCATIONS);
const ALLOWED_CRED_KEYS = new Set([
  'provider',
  'kind',
  'scopes',
  'mutating',
  'offline_capable',
  'optional',
  'via',
  'any_of_group',
  'any_of_min',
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
          problems.push(`${label} has an unexpected key`);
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
      if (typeof s !== 'string') {
        problems.push(`${label}.scopes entries must be non-empty strings`);
        badScope = true;
        break;
      }
      if (looksLikeSecretScope(s)) {
        problems.push(`${label}.scopes must not contain secret-like literals`);
        badScope = true;
        break;
      }
      const cleaned = s.replace(CONTROL_CHARS_RE, '').trim();
      if (!cleaned) {
        problems.push(`${label}.scopes entries must be non-empty strings`);
        badScope = true;
        break;
      }
      if (looksLikeSecretScope(cleaned)) {
        problems.push(`${label}.scopes must not contain secret-like literals`);
        badScope = true;
        break;
      }
      scopes.push(cleaned);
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

    let anyOfMin: number | undefined;
    if (entry.any_of_min !== undefined && entry.any_of_min !== null) {
      if (typeof entry.any_of_min !== 'number' || !Number.isInteger(entry.any_of_min) || entry.any_of_min < 1) {
        problems.push(`${label}.any_of_min must be a positive integer`);
        return;
      }
      if (!anyOfGroup) {
        problems.push(`${label}.any_of_min requires any_of_group to be set`);
        return;
      }
      anyOfMin = entry.any_of_min;
    }

    let envFallback: string | string[] | null | undefined = undefined;
    if ('env_fallback' in entry) {
      const ef = entry.env_fallback;
      if (ef === null) {
        envFallback = null;
      } else if (typeof ef === 'string') {
        if (!isPublicEnvName(ef)) {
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
          if (!isPublicEnvName(v)) {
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
      ...(anyOfMin !== undefined ? { any_of_min: anyOfMin } : {}),
      ...(envFallback !== undefined ? { env_fallback: envFallback } : {}),
    });
  });

  problems.push(...validateRequirementGroupInvariants(credentials));

  // Round-2 Amendment #5: implicit env_fallback is allowed only when unambiguous (single non-connector provider).
  // Explicit env_fallback: null is allowed (e.g. cli_auth-only providers with no env var fallback).
  const directEntries = credentials.filter((c) => c.via !== 'gbrain_connector');
  if (directEntries.length > 1) {
    directEntries.forEach((c) => {
      if (c.env_fallback === undefined) {
        problems.push(
          `credentials provider ${JSON.stringify(c.provider)} must declare an explicit env_fallback on multi-provider skills`,
        );
      }
    });
  } else if (directEntries.length === 1 && directEntries[0]!.env_fallback === undefined) {
    if (opts.strict && implicitEnvName(opts.skillEnv) === undefined) {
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
  return 'not_checked';
}

function groupState(items: readonly CredentialGrantReadiness[], minReady: number): ReadinessState {
  const readyProviders = new Set<string>();
  const potentialProviders = new Set<string>();
  const nonReady: ReadinessState[] = [];
  for (const item of items) {
    if (item.readiness === 'ready') {
      readyProviders.add(item.provider);
      potentialProviders.add(item.provider);
    } else {
      nonReady.push(item.readiness);
      if (
        item.readiness === 'expired' ||
        item.readiness === 'backend_unavailable' ||
        item.readiness === 'not_checked'
      ) {
        potentialProviders.add(item.provider);
      }
    }
  }
  if (readyProviders.size >= minReady) return 'ready';
  if (potentialProviders.size < minReady) return 'missing';
  if (nonReady.includes('expired')) return 'expired';
  if (nonReady.includes('backend_unavailable')) return 'backend_unavailable';
  if (nonReady.includes('not_checked')) return 'not_checked';
  return 'missing';
}

/**
 * Aggregate per-requirement readiness items into one skill-level ReadinessState,
 * respecting `optional` items, `any_of_group` alternatives, and `any_of_min` thresholds
 * counted across distinct providers.
 */
export function aggregateReadiness(items: readonly CredentialGrantReadiness[]): ReadinessState {
  const required = items.filter((item) => !item.optional);
  if (required.length === 0) return 'not_required';
  const units: ReadinessState[] = [];
  const groups = new Map<string, { items: CredentialGrantReadiness[]; min: number }>();
  for (const item of required) {
    if (item.any_of_group) {
      const entry = groups.get(item.any_of_group) ?? { items: [], min: 1 };
      entry.items.push(item);
      if (typeof item.any_of_min === 'number' && Number.isInteger(item.any_of_min) && item.any_of_min > entry.min) {
        entry.min = item.any_of_min;
      }
      groups.set(item.any_of_group, entry);
    } else {
      units.push(item.readiness);
    }
  }
  for (const { items: groupItems, min } of groups.values()) {
    units.push(groupState(groupItems, min));
  }
  return worstRequiredState(units);
}

function isPublicEnvName(value: unknown): value is string {
  return typeof value === 'string' && ENV_VAR_NAME_RE.test(value) && !looksLikeSecret(value);
}

function implicitEnvName(names?: readonly string[]): string | undefined {
  return names?.length === 1 && isPublicEnvName(names[0]) ? names[0] : undefined;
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
  const candidate = directCount === 1 ? implicitEnvName(ctx?.skillEnv) : undefined;
  return candidate === undefined ? [] : [candidate];
}

function normalizeScopes(scopes: readonly string[]): string[] {
  return scopes.map((s) => s.replace(CONTROL_CHARS_RE, '').trim());
}

function validateRequirementGroupInvariants(reqs: readonly CredentialRequirement[]): string[] {
  const problems: string[] = [];
  for (const c of reqs) {
    if (c.via === 'gbrain_connector' && c.env_fallback !== undefined && c.env_fallback !== null) {
      problems.push(
        `credentials provider ${JSON.stringify(c.provider)} cannot set env_fallback when via is gbrain_connector`,
      );
    }
  }
  const groupMembers = new Map<string, CredentialRequirement[]>();
  for (const c of reqs) {
    if (!c.any_of_group) continue;
    const list = groupMembers.get(c.any_of_group) ?? [];
    list.push(c);
    groupMembers.set(c.any_of_group, list);
  }
  for (const [group, members] of groupMembers.entries()) {
    const seenProviders = new Set<string>();
    for (const m of members) {
      if (seenProviders.has(m.provider)) {
        problems.push(
          `credentials any_of_group ${JSON.stringify(group)} lists duplicate provider ${JSON.stringify(m.provider)}`,
        );
      }
      seenProviders.add(m.provider);
    }
    const mins = new Set(members.map((m) => m.any_of_min ?? 1));
    if (mins.size > 1) {
      problems.push(`credentials any_of_group ${JSON.stringify(group)} has conflicting any_of_min values`);
    }
    const requiredDistinct = new Set(members.filter((m) => !m.optional).map((m) => m.provider));
    const maxMin = Math.max(...mins);
    if (members.some((m) => m.optional) && members.some((m) => !m.optional)) {
      problems.push(`credentials any_of_group ${JSON.stringify(group)} cannot mix optional and required providers`);
    }
    const effectiveSize = requiredDistinct.size > 0 ? requiredDistinct.size : seenProviders.size;
    if (maxMin > effectiveSize) {
      problems.push(
        `credentials any_of_group ${JSON.stringify(group)} requires any_of_min=${maxMin} but only declares ${effectiveSize} distinct provider(s)`,
      );
    }
  }
  return problems;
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
    if (!r || typeof r.provider !== 'string' || !PROVIDER_SLUG_RE.test(r.provider) || looksLikeSecret(r.provider)) {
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
    if (
      !Array.isArray(r.scopes) ||
      r.scopes.length === 0 ||
      r.scopes.some(
        (s: unknown) =>
          typeof s !== 'string' ||
          looksLikeSecretScope(s) ||
          !s.replace(CONTROL_CHARS_RE, '').trim() ||
          looksLikeSecretScope(s.replace(CONTROL_CHARS_RE, '').trim()),
      )
    ) {
      throw new CredentialError(
        'credential_invalid_requirement',
        `Invalid credential scopes for provider ${r.provider}.`,
        { suggestion: 'Pass a non-empty list of non-secret scope strings.' },
        { provider: r.provider },
      );
    }
    if (typeof r.mutating !== 'boolean') {
      throw new CredentialError(
        'credential_invalid_requirement',
        `Invalid mutating flag for provider ${r.provider}.`,
        { suggestion: 'Pass a boolean value for mutating.' },
        { provider: r.provider },
      );
    }
    if (typeof r.offline_capable !== 'boolean') {
      throw new CredentialError(
        'credential_invalid_requirement',
        `Invalid offline_capable flag for provider ${r.provider}.`,
        { suggestion: 'Pass a boolean value for offline_capable.' },
        { provider: r.provider },
      );
    }
    if (r.optional !== undefined && typeof r.optional !== 'boolean') {
      throw new CredentialError(
        'credential_invalid_requirement',
        `Invalid optional flag for provider ${r.provider}.`,
        { suggestion: 'Pass a boolean value for optional or omit it.' },
        { provider: r.provider },
      );
    }
    if (r.via !== undefined && !VALID_VIAS.has(r.via)) {
      throw new CredentialError(
        'credential_invalid_requirement',
        `Invalid credential delivery mode for provider ${r.provider}.`,
        { suggestion: 'Use one of: direct, env, gbrain_connector, cli_auth.' },
        { provider: r.provider },
      );
    }
    if (
      r.any_of_group !== undefined &&
      (typeof r.any_of_group !== 'string' || !PROVIDER_SLUG_RE.test(r.any_of_group) || looksLikeSecret(r.any_of_group))
    ) {
      throw new CredentialError(
        'credential_invalid_requirement',
        `Invalid any_of_group for provider ${r.provider}.`,
        { suggestion: 'Use a lowercase slug matching /^[a-z][a-z0-9_-]{0,47}$/.' },
        { provider: r.provider },
      );
    }
    if (r.any_of_min !== undefined) {
      if (typeof r.any_of_min !== 'number' || !Number.isInteger(r.any_of_min) || r.any_of_min < 1 || !r.any_of_group) {
        throw new CredentialError(
          'credential_invalid_requirement',
          `Invalid any_of_min for provider ${r.provider}.`,
          { suggestion: 'Set any_of_min to a positive integer alongside any_of_group.' },
          { provider: r.provider },
        );
      }
    }
    if (r.env_fallback !== undefined && r.env_fallback !== null) {
      const vars = typeof r.env_fallback === 'string' ? [r.env_fallback] : Array.isArray(r.env_fallback) ? r.env_fallback : null;
      if (
        !vars ||
        vars.length === 0 ||
        vars.some((v: unknown) => typeof v !== 'string' || !ENV_VAR_NAME_RE.test(v) || looksLikeSecret(v))
      ) {
        throw new CredentialError(
          'credential_invalid_requirement',
          `Invalid env_fallback variable name for provider ${r.provider}.`,
          { suggestion: 'Pass uppercase environment variable names (never raw secret values) in env_fallback.' },
          { provider: r.provider },
        );
      }
    }
  }
  const groupProblems = validateRequirementGroupInvariants(reqs);
  if (groupProblems.length > 0) {
    throw new CredentialError(
      'credential_invalid_requirement',
      groupProblems[0]!,
      { suggestion: 'Ensure any_of_group providers are unique, share optionality and any_of_min, and gbrain_connector entries omit env_fallback.' },
    );
  }
}

function accountFor(req: CredentialRequirement, ctx?: CredentialReadinessContext): string {
  if (!ctx?.accountByProvider || !Object.prototype.hasOwnProperty.call(ctx.accountByProvider, req.provider)) {
    return 'default';
  }
  if (!Object.prototype.hasOwnProperty.call(ctx.accountByProvider, req.provider)) return 'default';
  const raw = ctx.accountByProvider[req.provider];
  if (raw === undefined) return 'default';
  if (typeof raw !== 'string' || looksLikeSecret(raw)) {
    throw new CredentialError(
      'credential_invalid_requirement',
      `Invalid account selector for provider ${req.provider}.`,
      { suggestion: 'Pass a non-secret, non-empty account identifier in accountByProvider.' },
      { provider: req.provider },
    );
  }
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (!cleaned || looksLikeSecret(cleaned)) {
    throw new CredentialError(
      'credential_invalid_requirement',
      `Invalid account selector for provider ${req.provider}.`,
      { suggestion: 'Pass a non-secret, non-empty account identifier in accountByProvider.' },
      { provider: req.provider },
    );
  }
  return cleaned;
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
  accountByEnvVar?: Readonly<Record<string, string>>;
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
  private readonly accounts: ReadonlyMap<string, string>;
  private readonly now: () => Date;

  constructor(opts: EnvCredentialProviderOptions = {}) {
    this.env = opts.env ?? process.env;
    this.accounts = new Map(Object.entries(opts.accountByEnvVar ?? {}));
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
        scopes: normalizeScopes(req.scopes),
        mutating: Boolean(req.mutating),
        offline_capable: Boolean(req.offline_capable),
        optional,
        via,
        ...(req.any_of_group ? { any_of_group: req.any_of_group } : {}),
        ...(req.any_of_min !== undefined ? { any_of_min: req.any_of_min } : {}),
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
      const candidates = resolveEnvCandidates(req, reqs, ctx).filter((name) => (this.accounts.get(name) ?? 'default') === account);
      if (account !== 'default' && !candidates.length) {
        return { ...base, readiness: 'not_checked', location: 'none', fix: 'Use a credential backend bound to the requested account.' };
      }
      const ready = candidates.some((name) => hasEnvValue(this.env, name));
      if (!ready && via === 'cli_auth') {
        return {
          ...base,
          readiness: 'not_checked' as const,
          location: 'none' as const,
          ...(candidates.length ? { env_vars: candidates } : {}),
          fix: missingEnvFix(req, candidates),
        };
      }
      return {
        ...base,
        readiness: ready ? ('ready' as const) : ('missing' as const),
        location: ready ? ('local_env' as const) : ('none' as const),
        ...(candidates.length ? { env_vars: candidates } : {}),
        ...(ready ? {} : { fix: missingEnvFix(req, candidates) }),
      };
    });
    const authoritative = !items.some((item) => item.readiness === 'not_checked');
    return {
      contract_version: CREDENTIALS_CONTRACT_VERSION,
      provider_name: this.name,
      authoritative,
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
        killSignal: 'SIGKILL',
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

function normalizeStatusEntries(
  payload: GBrainCredsStatusPayload,
): { entries: GBrainCredsStatusEntry[]; malformed: boolean } {
  const raw = payload.credentials;
  if (!raw) return { entries: [], malformed: true };
  const pairs: Array<[string | undefined, unknown]> = Array.isArray(raw)
    ? raw.map((entry) => [undefined, entry])
    : Object.entries(raw);
  const safe: GBrainCredsStatusEntry[] = [];
  let malformed = false;
  for (const [mapKey, entry] of pairs) {
    if (!isRecord(entry)) {
      malformed = true;
      continue;
    }
    const provider = typeof entry.provider === 'string' && PROVIDER_SLUG_RE.test(entry.provider) ? entry.provider : null;
    if (!provider) {
      malformed = true;
      continue;
    }
    if (
      (typeof entry.account === 'string' && looksLikeSecret(entry.account)) ||
      (typeof entry.id === 'string' && looksLikeSecret(entry.id)) ||
      (typeof mapKey === 'string' && looksLikeSecret(mapKey)) ||
      (typeof entry.expiry === 'string' && looksLikeSecret(entry.expiry))
    ) {
      malformed = true;
      continue;
    }
    const cleanAccount =
      typeof entry.account === 'string' ? entry.account.replace(CONTROL_CHARS_RE, '').trim() : '';
    const cleanEntryId =
      typeof entry.id === 'string' ? entry.id.replace(CONTROL_CHARS_RE, '').trim() : '';
    const cleanMapKey =
      typeof mapKey === 'string' ? mapKey.replace(CONTROL_CHARS_RE, '').trim() : '';
    const rawId = cleanEntryId || cleanMapKey;
    const derivedAccount =
      !cleanAccount && rawId.includes(':') ? rawId.split(':').slice(1).join(':').trim() : '';
    if (derivedAccount && looksLikeSecret(derivedAccount)) {
      malformed = true;
      continue;
    }
    const account = cleanAccount || derivedAccount || undefined;
    const id = rawId || `${provider}:${account ?? 'default'}`;
    const hasExpiry = entry.expiry !== undefined && entry.expiry !== null;
    const canonicalExpiry = hasExpiry ? parseCanonicalIso(entry.expiry) : undefined;
    if (hasExpiry && !canonicalExpiry) {
      malformed = true;
      continue;
    }
    let safeScopes: string[] | undefined;
    if (Array.isArray(entry.scopes)) {
      const cleanedScopes: string[] = [];
      let secretScope = false;
      for (const s of entry.scopes) {
        if (typeof s !== 'string') continue;
        if (looksLikeSecretScope(s)) {
          secretScope = true;
          break;
        }
        const cleanedScope = s.replace(CONTROL_CHARS_RE, '').trim();
        if (!cleanedScope) continue;
        if (looksLikeSecretScope(cleanedScope)) {
          secretScope = true;
          break;
        }
        cleanedScopes.push(cleanedScope);
      }
      if (secretScope) {
        malformed = true;
        continue;
      }
      safeScopes = cleanedScopes;
    }
    const readiness =
      entry.readiness === 'ready' || entry.readiness === 'expired' || entry.readiness === 'missing'
        ? entry.readiness
        : undefined;
    let grantGen: number | undefined;
    if (entry.grant_generation !== undefined && entry.grant_generation !== null) {
      if (
        typeof entry.grant_generation !== 'number' ||
        !Number.isInteger(entry.grant_generation) ||
        entry.grant_generation < 0
      ) {
        malformed = true;
        continue;
      }
      grantGen = entry.grant_generation;
    }
    safe.push({
      id,
      provider,
      ...(account ? { account } : {}),
      ...(typeof entry.kind === 'string' && VALID_KINDS.has(entry.kind) ? { kind: entry.kind as CredentialKind } : {}),
      ...(safeScopes !== undefined ? { scopes: safeScopes } : {}),
      ...(canonicalExpiry ? { expiry: canonicalExpiry } : {}),
      ...(grantGen !== undefined ? { grant_generation: grantGen } : {}),
      ...(typeof entry.mutating === 'boolean' ? { mutating: entry.mutating } : {}),
      ...(typeof entry.offline_capable === 'boolean' ? { offline_capable: entry.offline_capable } : {}),
      ...(readiness ? { readiness } : {}),
    });
  }
  const canonicalGrantKey = (g: GBrainCredsStatusEntry): string =>
    JSON.stringify({
      id: g.id,
      provider: g.provider,
      account: g.account ?? null,
      kind: g.kind ?? null,
      scopes: g.scopes ? [...new Set(g.scopes)].sort() : null,
      expiry: g.expiry ?? null,
      grant_generation: g.grant_generation ?? null,
      mutating: g.mutating ?? null,
      offline_capable: g.offline_capable ?? null,
      readiness: g.readiness ?? null,
    });
  const byIdGroups = new Map<string, GBrainCredsStatusEntry[]>();
  for (const item of safe) {
    const list = byIdGroups.get(item.id) ?? [];
    list.push(item);
    byIdGroups.set(item.id, list);
  }
  const resolved: GBrainCredsStatusEntry[] = [];
  for (const group of byIdGroups.values()) {
    if (group.length === 1) {
      resolved.push(group[0]!);
      continue;
    }
    const byGen = new Map<number | 'none', Set<string>>();
    let maxGen = -1;
    let hasNone = false;
    let winner: GBrainCredsStatusEntry | undefined;
    for (const item of group) {
      const gk: number | 'none' = item.grant_generation ?? 'none';
      if (gk === 'none') hasNone = true;
      const sigs = byGen.get(gk) ?? new Set<string>();
      sigs.add(canonicalGrantKey(item));
      byGen.set(gk, sigs);
      if (sigs.size > 1) {
        malformed = true;
      }
      if (typeof gk === 'number' && gk > maxGen) {
        maxGen = gk;
        winner = item;
      }
    }
    if (hasNone && maxGen >= 0) {
      malformed = true;
    }
    resolved.push(winner ?? group[0]!);
  }
  return { entries: resolved, malformed };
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
    for (const req of reqs) accountFor(req, ctx);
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
      const safeCause = scrubCredentialCause(cause) || 'gbrain creds status is unavailable';
      const items: CredentialGrantReadiness[] = reqs.map((req) => {
        const account = accountFor(req, ctx);
        return {
          grant_id: `${req.provider}:${account}`,
          provider: req.provider,
          account,
          kind: req.kind,
          scopes: normalizeScopes(req.scopes),
          mutating: Boolean(req.mutating),
          offline_capable: Boolean(req.offline_capable),
          optional: Boolean(req.optional),
          via: req.via ?? 'direct',
          ...(req.any_of_group ? { any_of_group: req.any_of_group } : {}),
          ...(req.any_of_min !== undefined ? { any_of_min: req.any_of_min } : {}),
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
        return unavailable('gbrain binary not found');
      }
      if (e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        return unavailable('gbrain creds status output exceeded buffer limit');
      }
      if (e?.killed || e?.code === 'ETIMEDOUT') {
        return unavailable(`gbrain creds status timed out after ${this.timeoutMs}ms`);
      }
      return unavailable('gbrain creds status exited with an error');
    }

    let payload: GBrainCredsStatusPayload;
    try {
      const parsed = JSON.parse(stdout);
      if (!isRecord(parsed)) return unavailable('gbrain creds status returned non-object JSON');
      payload = parsed as GBrainCredsStatusPayload;
    } catch {
      return unavailable('gbrain creds status returned invalid JSON');
    }

    const hasCredentialsField = Array.isArray(payload.credentials) || isRecord(payload.credentials);
    if (payload.ok !== true || (payload.authoritative !== undefined && payload.authoritative !== true) || !hasCredentialsField) {
      return unavailable('gbrain creds status reported incomplete or non-authoritative state');
    }

    const { entries, malformed } = normalizeStatusEntries(payload);
    if (malformed) {
      return unavailable('gbrain creds status contained malformed credential records');
    }
    const byId = new Map(entries.map((e) => [e.id, e]));
    const byProvider = new Map<string, GBrainCredsStatusEntry[]>();
    for (const entry of entries) {
      const list = byProvider.get(entry.provider) ?? [];
      list.push(entry);
      byProvider.set(entry.provider, list);
    }

    const received = this.now();
    const reportTime = parseCanonicalIso(payload.checked_at) ?? received.toISOString();

    const evaluateGrant = (
      entry: GBrainCredsStatusEntry,
      req: CredentialRequirement,
    ): { status: 'ok' } | { status: 'incomplete'; fix: string } | { status: 'mismatch'; fix: string } => {
      if (entry.kind === undefined || entry.scopes === undefined || (req.mutating && entry.mutating === undefined)) {
        return {
          status: 'incomplete',
          fix: `Upgrade GBrain so creds status --json attests kind, scopes, and mutating for ${req.provider}.`,
        };
      }
      if (entry.kind !== req.kind) {
        return {
          status: 'mismatch',
          fix: `Configure a ${req.kind} credential for ${req.provider} in GBrain (found ${entry.kind}).`,
        };
      }
      if (req.mutating && entry.mutating === false) {
        return {
          status: 'mismatch',
          fix: `Configure a mutating credential for ${req.provider} in GBrain (current grant is read-only).`,
        };
      }
      const reqScopes = normalizeScopes(req.scopes);
      if (reqScopes.length > 0) {
        const granted = new Set(entry.scopes);
        if (!granted.has('*')) {
          const missingScopes = reqScopes.filter((s) => !granted.has(s));
          if (missingScopes.length > 0) {
            return {
              status: 'mismatch',
              fix: `Grant required scope(s) (${missingScopes.join(', ')}) for ${req.provider} in GBrain.`,
            };
          }
        }
      }
      return { status: 'ok' };
    };

    const nowMs = received.getTime();
    const effectiveState = (m: GBrainCredsStatusEntry): ReadinessState | undefined => {
      if (m.readiness === 'ready' && m.expiry && Date.parse(m.expiry) <= nowMs) return 'expired';
      return m.readiness;
    };

    let allAuthoritative = true;
    const items: CredentialGrantReadiness[] = reqs.map((req) => {
      const requestedAccount =
        ctx?.accountByProvider && Object.prototype.hasOwnProperty.call(ctx.accountByProvider, req.provider)
          ? ctx.accountByProvider[req.provider]
          : undefined;
      const account = accountFor(req, ctx);
      const exactId = `${req.provider}:${account}`;
      const exactCandidate = byId.get(exactId);
      const validExact =
        exactCandidate &&
        exactCandidate.provider === req.provider &&
        (!requestedAccount || exactCandidate.account === undefined || exactCandidate.account === account)
          ? exactCandidate
          : undefined;
      const rank = (entry: GBrainCredsStatusEntry): number => {
        const state = effectiveState(entry);
        if (state === 'missing') return 6;
        if (state === undefined) return 3;
        const check = evaluateGrant(entry, req);
        if (check.status === 'incomplete') return 2;
        return (check.status === 'ok' ? 0 : 4) + Number(state === 'expired');
      };
      const pickBest = (candidates: readonly GBrainCredsStatusEntry[]) => {
        let best: GBrainCredsStatusEntry | undefined;
        let bestRank = Infinity;
        for (const entry of candidates) {
          const score = rank(entry);
          if (!best || score < bestRank || (score === bestRank &&
              (entry.id === exactId || (best.id !== exactId && entry.id < best.id)))) {
            best = entry;
            bestRank = score;
          }
        }
        return best;
      };
      let matched: GBrainCredsStatusEntry | undefined;
      if (requestedAccount) {
        const acctMatches = [
          ...(validExact ? [validExact] : []),
          ...(byProvider.get(req.provider) ?? []).filter((m) => m !== validExact && m.account === account),
        ];
        matched = pickBest(acctMatches);
      } else {
        const providerMatches = [
          ...(validExact ? [validExact] : []),
          ...(byProvider.get(req.provider) ?? []).filter((m) => m !== validExact),
        ];
        matched = pickBest(providerMatches);
      }

      const resolvedAccount =
        matched?.account ?? (matched?.id.includes(':') ? matched.id.split(':').slice(1).join(':') : account);
      const grantId = matched?.id ?? exactId;
      let readiness: ReadinessState = matched ? (effectiveState(matched) ?? 'not_checked') : 'missing';
      let itemFix: string | null = null;
      let itemCause: string | undefined;
      if (matched && matched.readiness === undefined) {
        itemFix = `Upgrade GBrain so creds status --json reports readiness for ${req.provider}.`;
        itemCause = 'grant metadata incomplete';
        allAuthoritative = false;
      } else if (matched && (readiness === 'ready' || readiness === 'expired')) {
        const check = evaluateGrant(matched, req);
        if (check.status === 'incomplete') {
          readiness = 'not_checked';
          itemFix = check.fix;
          itemCause = 'grant metadata incomplete';
          allAuthoritative = false;
        } else if (check.status === 'mismatch') {
          readiness = 'missing';
          itemFix = check.fix;
        }
      }
      const location: CredentialLocation = readiness === 'ready' ? 'gateway' : 'none';
      const attestedScopes = matched?.scopes ? [...matched.scopes] : [];
      const attestedMutating = matched?.mutating ?? false;
      return {
        grant_id: grantId,
        provider: req.provider,
        account: resolvedAccount || account,
        kind: matched?.kind ?? req.kind,
        scopes: matched ? attestedScopes : normalizeScopes(req.scopes),
        mutating: matched ? attestedMutating : Boolean(req.mutating),
        offline_capable: matched?.offline_capable ?? Boolean(req.offline_capable),
        optional: Boolean(req.optional),
        via: req.via ?? 'direct',
        ...(req.any_of_group ? { any_of_group: req.any_of_group } : {}),
        ...(req.any_of_min !== undefined ? { any_of_min: req.any_of_min } : {}),
        readiness,
        location,
        checked_at: reportTime,
        ...(matched?.grant_generation !== undefined ? { grant_generation: matched.grant_generation } : {}),
        ...(itemCause ? { cause: itemCause } : {}),
        ...(readiness === 'ready'
          ? {}
          : {
              fix:
                itemFix ??
                (readiness === 'expired'
                  ? `Refresh the ${req.provider} credential in GBrain.`
                  : `Configure the ${req.provider} credential in GBrain (backend: gbrain-cli).`),
            }),
      };
    });

    return {
      contract_version: CREDENTIALS_CONTRACT_VERSION,
      provider_name: this.name,
      authoritative: allAuthoritative,
      readiness: aggregateReadiness(items),
      checked_at: reportTime,
      items,
      ...(allAuthoritative ? {} : { cause: 'gbrain creds status omitted required capability metadata' }),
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
    for (const req of reqs) accountFor(req, ctx);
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

    const makeFallbackItems = (subReqs: readonly CredentialRequirement[], cause: string): CredentialGrantReadiness[] =>
      subReqs.map((req) => {
        const account = accountFor(req, ctx);
        return {
          grant_id: `${req.provider}:${account}`,
          provider: req.provider,
          account,
          kind: req.kind,
          scopes: normalizeScopes(req.scopes),
          mutating: Boolean(req.mutating),
          offline_capable: Boolean(req.offline_capable),
          optional: Boolean(req.optional),
          via: req.via ?? 'direct',
          ...(req.any_of_group ? { any_of_group: req.any_of_group } : {}),
          ...(req.any_of_min !== undefined ? { any_of_min: req.any_of_min } : {}),
          readiness: 'backend_unavailable' as const,
          location: 'none' as const,
          checked_at: checkedAt,
          cause,
          fix: `Verify the ${req.provider} credential backend is available and re-run readiness check.`,
        };
      });

    const stripGroupForChild = (req: CredentialRequirement): CredentialRequirement => {
      if (req.any_of_group === undefined && req.any_of_min === undefined) return req;
      const { any_of_group: _group, any_of_min: _min, ...rest } = req;
      return rest;
    };

    const invokeSafe = (
      provider: CredentialProvider,
      subReqs: readonly CredentialRequirement[],
    ): Promise<CredentialReadinessReport> =>
      Promise.resolve().then(() => provider.checkReadiness(subReqs.map(stripGroupForChild), ctx));

    const isSafePublicItem = (item: unknown, expectedProvider: string): item is CredentialGrantReadiness => {
      if (!isRecord(item)) return false;
      if (item.provider !== expectedProvider) return false;
      if (typeof item.grant_id !== 'string' || looksLikeSecret(item.grant_id)) return false;
      if (!item.grant_id.replace(CONTROL_CHARS_RE, '').trim()) return false;
      if (typeof item.account !== 'string' || looksLikeSecret(item.account)) return false;
      if (!item.account.replace(CONTROL_CHARS_RE, '').trim()) return false;
      if (
        typeof item.readiness !== 'string' ||
        !VALID_READINESS_SET.has(item.readiness) ||
        item.readiness === 'not_required'
      ) {
        return false;
      }
      if (typeof item.location !== 'string' || !VALID_LOCATION_SET.has(item.location)) return false;
      if (!parseCanonicalIso(item.checked_at)) return false;
      if (item.scopes !== undefined) {
        if (!Array.isArray(item.scopes)) return false;
        for (const s of item.scopes) {
          if (typeof s !== 'string' || looksLikeSecretScope(s)) return false;
          const cleanedScope = s.replace(CONTROL_CHARS_RE, '').trim();
          if (!cleanedScope || looksLikeSecretScope(cleanedScope)) return false;
        }
      }
      if (item.env_vars !== undefined) {
        if (!Array.isArray(item.env_vars)) return false;
        for (const v of item.env_vars) {
          if (typeof v !== 'string' || !ENV_VAR_NAME_RE.test(v) || looksLikeSecret(v)) return false;
        }
      }
      return true;
    };

    const itemsMatchReqs = (
      report: CredentialReadinessReport | null,
      subReqs: readonly CredentialRequirement[],
    ): report is CredentialReadinessReport =>
      Boolean(
        report &&
          Array.isArray(report.items) &&
          report.items.length === subReqs.length &&
          report.items.every((item, i) => isSafePublicItem(item, subReqs[i]!.provider)),
      );

    const [directSettled, connectorSettled] = await Promise.allSettled([
      directReqs.length ? invokeSafe(this.directProvider, directReqs) : Promise.resolve(null),
      connectorReqs.length && this.connectorProvider
        ? invokeSafe(this.connectorProvider, connectorReqs)
        : Promise.resolve(null),
    ]);

    const items = new Array<CredentialGrantReadiness>(reqs.length);
    const causes: string[] = [];
    let authoritative = true;

    // Allowlist public CredentialGrantReadiness fields, verify child attestations against req, and scrub diagnostics.
    const bindReqMeta = (item: CredentialGrantReadiness, req: CredentialRequirement): CredentialGrantReadiness => {
      const hasAttestedScopes = Array.isArray(item.scopes);
      const safeScopes = hasAttestedScopes
        ? item.scopes
            .filter((s): s is string => typeof s === 'string' && !looksLikeSecretScope(s))
            .map((s) => s.replace(CONTROL_CHARS_RE, '').trim())
            .filter((s) => s.length > 0 && !looksLikeSecretScope(s))
        : [];
      const reqScopes = normalizeScopes(req.scopes);
      const cleanAccount = item.account.replace(CONTROL_CHARS_RE, '').trim();
      const hasRequestedAccount = Boolean(
        ctx?.accountByProvider && Object.prototype.hasOwnProperty.call(ctx.accountByProvider, req.provider),
      );
      const requestedAccount = hasRequestedAccount ? accountFor(req, ctx) : undefined;
      const reqVia: CredentialVia = req.via ?? 'direct';
      const attestedVia = VALID_VIAS.has(item.via) ? item.via : undefined;
      const attestedKind = VALID_KINDS.has(item.kind) ? item.kind : undefined;
      const attestedMutating = typeof item.mutating === 'boolean' ? item.mutating : undefined;
      const attestedOffline = typeof item.offline_capable === 'boolean' ? item.offline_capable : undefined;

      let resolvedAccount = cleanAccount;
      let resolvedGrantId = item.grant_id.replace(CONTROL_CHARS_RE, '').trim();
      let readiness: ReadinessState = item.readiness;
      let location: CredentialLocation = item.location;
      let safeFix = item.fix && readiness !== 'ready' ? `Check the ${req.kind} credential for ${req.provider}.` : '';
      let safeCause = item.cause ? 'Credential backend reported a diagnostic.' : '';

      if (readiness === 'ready') {
        if (requestedAccount !== undefined && cleanAccount !== requestedAccount) {
          resolvedAccount = requestedAccount;
          resolvedGrantId = `${req.provider}:${requestedAccount}`;
          readiness = 'missing';
          location = 'none';
          safeCause = 'provider returned a different account than requested';
          safeFix = `Configure ${req.provider} credentials for account ${requestedAccount}.`;
        } else if (
          !attestedKind ||
          !attestedVia ||
          !hasAttestedScopes ||
          (req.mutating && attestedMutating === undefined) ||
          location === 'none'
        ) {
          readiness = 'not_checked';
          location = 'none';
          safeCause = 'grant metadata incomplete';
          safeFix = `Verify credential provider attests kind, via, scopes, and mutating for ${req.provider}.`;
          authoritative = false;
        } else if (attestedVia !== reqVia || (reqVia === 'gbrain_connector' && location === 'local_env')) {
          readiness = 'missing';
          location = 'none';
          safeCause = 'grant delivery mode does not match requirement';
          safeFix = `Configure a ${reqVia} credential for ${req.provider}.`;
        } else if (attestedKind !== req.kind) {
          readiness = 'missing';
          location = 'none';
          safeCause = 'grant kind does not match requirement';
          safeFix = `Configure a ${req.kind} credential for ${req.provider} (found ${attestedKind}).`;
        } else if (req.mutating && attestedMutating === false) {
          readiness = 'missing';
          location = 'none';
          safeCause = 'grant is read-only';
          safeFix = `Configure a mutating credential for ${req.provider} (current grant is read-only).`;
        } else if (reqScopes.length > 0 && !safeScopes.includes('*')) {
          const missingScopes = reqScopes.filter((s) => !safeScopes.includes(s));
          if (missingScopes.length > 0) {
            readiness = 'missing';
            location = 'none';
            safeCause = 'grant missing required scopes';
            safeFix = `Grant required scope(s) (${missingScopes.join(', ')}) for ${req.provider}.`;
          }
        }
      }

      const safeGrantGen =
        typeof item.grant_generation === 'number' && Number.isInteger(item.grant_generation) && item.grant_generation >= 0
          ? item.grant_generation
          : undefined;
      const safeEnvVars = Array.isArray(item.env_vars)
        ? item.env_vars.filter(
            (v): v is string => typeof v === 'string' && ENV_VAR_NAME_RE.test(v) && !looksLikeSecret(v),
          )
        : undefined;
      return {
        grant_id: resolvedGrantId,
        provider: req.provider,
        account: resolvedAccount,
        kind: attestedKind ?? req.kind,
        scopes: hasAttestedScopes ? safeScopes : [],
        mutating: attestedMutating ?? false,
        offline_capable: attestedOffline ?? false,
        optional: Boolean(req.optional),
        via: VALID_VIAS.has(item.via) ? item.via : (req.via ?? 'direct'),
        ...(req.any_of_group ? { any_of_group: req.any_of_group } : {}),
        ...(req.any_of_min !== undefined ? { any_of_min: req.any_of_min } : {}),
        readiness,
        location,
        checked_at: parseCanonicalIso(item.checked_at) ?? checkedAt,
        ...(safeGrantGen !== undefined ? { grant_generation: safeGrantGen } : {}),
        ...(safeEnvVars && safeEnvVars.length ? { env_vars: safeEnvVars } : {}),
        ...(safeFix ? { fix: safeFix } : {}),
        ...(safeCause ? { cause: safeCause } : {}),
      };
    };

    if (directReqs.length > 0) {
      if (directSettled.status === 'fulfilled' && itemsMatchReqs(directSettled.value, directReqs)) {
        const directReport = directSettled.value;
        directIdx.forEach((origIdx, i) => {
          items[origIdx] = bindReqMeta(directReport.items[i]!, directReqs[i]!);
        });
        authoritative = authoritative && directReport.authoritative === true;
        if (directReport.cause) causes.push('Direct credential backend reported a diagnostic.');
      } else {
        const cause = `${this.directProvider.name} credential check failed`;
        const fallback = makeFallbackItems(directReqs, cause);
        directIdx.forEach((origIdx, i) => {
          items[origIdx] = fallback[i]!;
        });
        authoritative = false;
        causes.push(cause);
      }
    }

    if (connectorReqs.length > 0 && this.connectorProvider) {
      if (connectorSettled.status === 'fulfilled' && itemsMatchReqs(connectorSettled.value, connectorReqs)) {
        const connectorReport = connectorSettled.value;
        connectorIdx.forEach((origIdx, i) => {
          items[origIdx] = bindReqMeta(connectorReport.items[i]!, connectorReqs[i]!);
        });
        authoritative = authoritative && connectorReport.authoritative === true;
        if (connectorReport.cause) causes.push('Connector credential backend reported a diagnostic.');
      } else {
        const cause = `${this.connectorProvider.name} credential check failed`;
        const fallback = makeFallbackItems(connectorReqs, cause);
        connectorIdx.forEach((origIdx, i) => {
          items[origIdx] = fallback[i]!;
        });
        authoritative = false;
        causes.push(cause);
      }
    }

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
