const sources = ['gbrain-skill-optimizer', 'gskills-mine', 'gskills-follow', 'gskills-upgrade-diff'] as const;
const statuses = ['pending', 'improved', 'neutral', 'regressed', 'rejected_safety'] as const;
const requiredStrings = ['skill', 'root_cause', 'edit', 'rationale', 'predicted_outcome', 'model'] as const;
const canonicalKeys = new Set([
  'schema_version',
  'ts',
  'source',
  'skill',
  'root_cause',
  'edit',
  'rationale',
  'predicted_outcome',
  'observed_outcome',
  'model',
  'benchmark',
  'base_commit',
  'outcome_status',
]);
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export interface OptMemoryRecord {
  schema_version: 1;
  ts: string;
  source: typeof sources[number];
  skill: string;
  root_cause: string;
  edit: string;
  rationale: string;
  predicted_outcome: string;
  observed_outcome: string | null;
  model: string;
  benchmark: string | null;
  base_commit?: string | null;
  outcome_status?: typeof statuses[number];
}

export function isOptMemoryRecord(value: unknown): value is OptMemoryRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return Object.hasOwn(r, 'schema_version') && r.schema_version === 1
    && Object.hasOwn(r, 'source') && sources.some(s => s === r.source)
    && Object.hasOwn(r, 'ts') && typeof r.ts === 'string' && ISO_UTC_RE.test(r.ts) && Number.isFinite(Date.parse(r.ts))
    && requiredStrings.every(k => Object.hasOwn(r, k) && typeof r[k] === 'string' && (r[k] as string).trim().length > 0)
    && Object.hasOwn(r, 'observed_outcome') && (r.observed_outcome === null || typeof r.observed_outcome === 'string')
    && Object.hasOwn(r, 'benchmark') && (r.benchmark === null || typeof r.benchmark === 'string')
    && (!Object.hasOwn(r, 'base_commit') || r.base_commit === undefined || r.base_commit === null || typeof r.base_commit === 'string')
    && (!Object.hasOwn(r, 'outcome_status') || r.outcome_status === undefined || statuses.some(s => s === r.outcome_status));
}

export function serializeOptMemoryRecord(value: OptMemoryRecord): string {
  if (!isOptMemoryRecord(value)) throw new TypeError('Invalid opt-memory v1 record');
  const out: Record<string, unknown> = {
    schema_version: 1,
    ts: value.ts,
    source: value.source,
    skill: value.skill,
    root_cause: value.root_cause,
    edit: value.edit,
    rationale: value.rationale,
    predicted_outcome: value.predicted_outcome,
    observed_outcome: value.observed_outcome,
    model: value.model,
    benchmark: value.benchmark,
  };
  if (Object.hasOwn(value, 'base_commit') && value.base_commit !== undefined) out.base_commit = value.base_commit;
  if (Object.hasOwn(value, 'outcome_status') && value.outcome_status !== undefined) out.outcome_status = value.outcome_status;
  const raw = value as unknown as Record<string, unknown>;
  const extra = Object.keys(raw).filter(k => !canonicalKeys.has(k)).sort();
  for (const k of extra) {
    const v = raw[k];
    if (v !== undefined) {
      Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
  }
  return JSON.stringify(out);
}
