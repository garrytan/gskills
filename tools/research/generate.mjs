#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXITS, ResearchError, formatError } from './errors.mjs';
import { verifyUrlsBatch } from './http.mjs';
import {
  ALLOWED_LICENSE_CLASSES,
  assertOutboundClean,
  validateSourceLicense,
  validateSourceUrl,
} from './hygiene.mjs';
import {
  commitJournaledFiles,
  defaultStateDir,
  readJournal,
  recoverJournal,
  sha256Buffer,
  sha256File,
} from './journal.mjs';
import {
  LIMITS,
  TIERS,
  VALID_CADENCE_DAYS,
  isValidIsoDate,
  renderResearchDoc,
  validateResearchDoc,
} from './schema.mjs';

const EXA_SEARCH_URL = 'https://api.exa.ai/search';
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

const USAGE = `usage: node tools/research/generate.mjs --skill <slug> [options]

Generate or refresh skills/<slug>/RESEARCH.md (tier: full or pointer) and optional
edge-case eval task stubs with journaled crash recovery and positive license hygiene.

Options:
  --skill <slug>           Skill directory slug under skills/<slug>/ (required)
  --tier <full|pointer>    Output tier (default: pointer with --links-only, else full)
  --links-only             Zero-LLM baseline mode: no Exa or LLM API calls
  --offline                With --links-only/--tier pointer, skip live HTTP probes
  --url <url|title|url>    Curated primary source URL (repeatable; optional "Title|https://...")
  --license-class <class>  License class for --url entries (${ALLOWED_LICENSE_CLASSES.join('|')})
  --spdx <id>              Optional permissive SPDX identifier for --url entries
  --sources-file <path>    JSON file with curated sources and optional sections
  --cadence <90|180>       Refresh cadence in days (default: 90 full, 180 pointer)
  --scope <text>           One-line research scope override
  --query <text>           Custom Exa search query (full mode only)
  --max-results <1..10>    Maximum Exa search results (default: 6)
  --with-stubs             Reconcile skills/<slug>/evals/tasks/*.json for EC-1..EC-N
  --dry-run                Plan files and sizes without writing to disk
  --force                  Overwrite existing RESEARCH.md
  --recover                Reconcile/roll back an unfinished staging journal and exit
  --accept-conflicts       With --recover, clear conflict journal while keeping edited files
  --root <dir>             Repository root (default: current working directory)
  --state-dir <dir>        Journal and stub-reconciliation state directory
  --now <YYYY-MM-DD>       Override verification date (default: UTC today)
  --timeout-ms <ms>        Per-URL HTTP timeout in ms (default: 8000)
  --retries <0..5>         URL verification retry count (default: 2)
  --json                   Emit machine-readable JSON output
  -h, --help               Show this help text`;

export function parseArgs(argv) {
  const opts = {
    skill: null,
    tier: null,
    linksOnly: false,
    offline: false,
    urls: [],
    licenseClass: 'official_docs',
    spdx: null,
    sourcesFile: null,
    cadence: null,
    scope: null,
    query: null,
    maxResults: 6,
    withStubs: false,
    dryRun: false,
    force: false,
    recover: false,
    acceptConflicts: false,
    root: process.cwd(),
    stateDir: null,
    now: null,
    timeoutMs: 8000,
    retries: 2,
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
    else if (a === '--skill') opts.skill = next(a);
    else if (a === '--tier') opts.tier = next(a);
    else if (a === '--links-only') opts.linksOnly = true;
    else if (a === '--offline') opts.offline = true;
    else if (a === '--url') opts.urls.push(next(a));
    else if (a === '--license-class') opts.licenseClass = next(a);
    else if (a === '--spdx') opts.spdx = next(a);
    else if (a === '--sources-file') opts.sourcesFile = next(a);
    else if (a === '--cadence') opts.cadence = Number(next(a));
    else if (a === '--scope') opts.scope = next(a);
    else if (a === '--query') opts.query = next(a);
    else if (a === '--max-results') opts.maxResults = Number(next(a));
    else if (a === '--with-stubs') opts.withStubs = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--recover') opts.recover = true;
    else if (a === '--accept-conflicts') opts.acceptConflicts = true;
    else if (a === '--root') opts.root = next(a);
    else if (a === '--state-dir') opts.stateDir = next(a);
    else if (a === '--now') opts.now = next(a);
    else if (a === '--timeout-ms') opts.timeoutMs = Number(next(a));
    else if (a === '--retries') opts.retries = Number(next(a));
    else if (a === '--json') opts.json = true;
    else {
      throw new ResearchError('GSKILLS_RESEARCH_USAGE', `Unknown argument: ${a}`);
    }
  }
  return opts;
}

/**
 * Build an Exa search payload. Intentionally omits startPublishedDate /
 * endPublishedDate so temporal freshness claims never depend on search-index
 * published_date metadata.
 */
export function buildExaSearchPayload(query, { maxResults = 6 } = {}) {
  const trimmed = String(query ?? '').trim();
  if (!trimmed) {
    throw new ResearchError('GSKILLS_RESEARCH_USAGE', 'Exa search query must be non-empty');
  }
  const numResults = Math.max(1, Math.min(10, Math.trunc(Number(maxResults) || 6)));
  return {
    query: trimmed,
    type: 'auto',
    numResults,
    contents: {
      highlights: {
        numSentences: 3,
        highlightsPerUrl: 3,
      },
    },
  };
}

export async function callExaSearch(
  query,
  {
    skill = null,
    maxResults = 6,
    env = process.env,
    fetchImpl = globalThis.fetch,
    timeoutMs = 30000,
  } = {},
) {
  assertOutboundClean(query, { context: 'Exa search query', skill });
  const key = typeof env?.EXA_API_KEY === 'string' ? env.EXA_API_KEY.trim() : '';
  if (!key) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_EXA_KEY_MISSING',
      'EXA_API_KEY is not configured for live Exa research generation.',
      { skill },
    );
  }
  const payload = buildExaSearchPayload(query, { maxResults });
  let res;
  try {
    res = await fetchImpl(EXA_SEARCH_URL, {
      method: 'POST',
      headers: {
        'x-api-key': key,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_EXA_FAILED',
      `Exa search request failed: ${err?.message || String(err)}`,
      { skill, cause: err },
    );
  }

  const rawText = await res.text();
  let json = null;
  try {
    json = JSON.parse(rawText);
  } catch {
    // Handled below
  }
  if (!res.ok) {
    const detail = String(json?.error || json?.message || rawText || 'request failed').slice(0, 240);
    throw new ResearchError(
      'GSKILLS_RESEARCH_EXA_FAILED',
      `Exa search returned HTTP ${res.status}: ${detail}`,
      { skill, details: { http_status: res.status } },
    );
  }
  if (!json || !Array.isArray(json.results)) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_EXA_FAILED',
      'Exa search response did not include a results array.',
      { skill },
    );
  }
  return {
    request_id: json.requestId ?? null,
    results: json.results.map((r) => ({
      url: String(r.url || '').trim(),
      title: String(r.title || '').trim(),
      highlights: Array.isArray(r.highlights) ? r.highlights.map((h) => String(h).trim()).filter(Boolean) : [],
    })),
  };
}

function readSkillMetadata(root, skill) {
  const skillPath = path.join(root, 'skills', skill, 'SKILL.md');
  if (!fs.existsSync(skillPath)) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_SKILL_NOT_FOUND',
      `Skill file not found: skills/${skill}/SKILL.md`,
      { skill },
    );
  }
  const text = fs.readFileSync(skillPath, 'utf8');
  let description = '';
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (fmMatch) {
    const fm = fmMatch[1];
    const blockDesc = /^description:\s*[|>]-?\s*\r?\n((?:[ \t]+.*\r?\n?)+)/m.exec(fm);
    const singleDesc = /^description:\s*(.+)$/m.exec(fm);
    if (blockDesc) {
      description = blockDesc[1].replace(/^\s+/gm, '').replace(/\s+/g, ' ').trim();
    } else if (singleDesc) {
      description = singleDesc[1].replace(/^["']|["']$/g, '').trim();
    }
  }

  const urls = [];
  const urlRe = /https:\/\/[^\s)"'<>\]]+/g;
  let m;
  while ((m = urlRe.exec(text))) {
    const candidate = m[0].replace(/[.,;:]+$/, '');
    try {
      const host = new URL(candidate).hostname.toLowerCase();
      if (host === 'example.com' || host.endsWith('.example.com') || host === 'example.org' || host === 'example.net') {
        continue;
      }
      if (validateSourceUrl(candidate).ok) urls.push(candidate);
    } catch {
      // Ignore malformed candidate
    }
  }

  return {
    skillPath,
    description: description || `Reference guide and operational guardrails for ${skill}`,
    extractedUrls: [...new Set(urls)],
  };
}

function parseUrlFlag(spec, { licenseClass, spdx, checkedAt }) {
  const pipeIdx = spec.indexOf('|');
  let title = '';
  let url = spec.trim();
  if (pipeIdx > 0 && /^https?:\/\//i.test(spec.slice(pipeIdx + 1).trim())) {
    title = spec.slice(0, pipeIdx).trim();
    url = spec.slice(pipeIdx + 1).trim();
  }
  if (!title) {
    try {
      const u = new URL(url);
      const tail = u.pathname.split('/').filter(Boolean).slice(-2).join('/');
      title = tail ? `${u.hostname} — ${tail}` : u.hostname;
    } catch {
      title = url;
    }
  }
  return {
    url,
    title,
    checked_at: checkedAt,
    license_class: licenseClass,
    ...(spdx ? { spdx } : {}),
  };
}

function loadSourcesFile(filePath, checkedAt) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_USAGE',
      `Unable to parse --sources-file "${filePath}": ${err.message}`,
      { cause: err },
    );
  }
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.sources) ? raw.sources : [];
  const sources = list.map((s) => ({
    url: String(s?.url ?? '').trim(),
    title: String(s?.title ?? '').trim(),
    checked_at: String(s?.checked_at || checkedAt),
    license_class: s?.license_class,
    ...(s?.spdx ? { spdx: s.spdx } : {}),
    ...(Array.isArray(s?.highlights) ? { highlights: s.highlights } : {}),
  }));
  return {
    sources,
    stateOfTheArt: Array.isArray(raw?.stateOfTheArt) ? raw.stateOfTheArt : null,
    edgeCases: Array.isArray(raw?.edgeCases) ? raw.edgeCases : null,
    guardrails: Array.isArray(raw?.guardrails) ? raw.guardrails : null,
  };
}

function inferLicenseClassFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host === 'arxiv.org' || host.endsWith('.arxiv.org') || host === 'aclanthology.org') {
      return 'paper';
    }
    if (
      host === 'datatracker.ietf.org' ||
      host === 'www.rfc-editor.org' ||
      host === 'www.w3.org' ||
      host === 'tc39.es' ||
      host === 'spec.commonmark.org' ||
      host === 'whatwg.org' ||
      host.endsWith('.whatwg.org')
    ) {
      return 'public_spec';
    }
    return 'official_docs';
  } catch {
    return 'official_docs';
  }
}

function cleanSnippet(text, maxLen = 190) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  return flat.slice(0, maxLen - 1).trimEnd() + '…';
}

function synthesizeFullSections({ skill, meta, sources, supplied }) {
  const stateOfTheArt = supplied?.stateOfTheArt?.length
    ? supplied.stateOfTheArt.map((s) => cleanSnippet(s, 220))
    : sources
        .flatMap((s) =>
          (s.highlights || []).slice(0, 1).map((h) => `${s.title}: ${cleanSnippet(h, 180)}`),
        )
        .slice(0, 5);

  if (stateOfTheArt.length === 0) {
    stateOfTheArt.push(
      `Verified ${sources.length} primary documentation source(s) covering ${cleanSnippet(meta.description, 150)}`,
    );
  }

  const edgeCases = supplied?.edgeCases?.length
    ? supplied.edgeCases.map((ec, i) => ({
        title: cleanSnippet(ec.title || `Edge case ${i + 1}`, 72),
        summary: cleanSnippet(ec.summary || ec.description || '', 220),
      }))
    : [
        {
          title: 'Invalid or unsafe input boundaries',
          summary: `Reject malformed inputs, embedded credentials, and out-of-scope parameters before executing ${skill} workflows.`,
        },
        {
          title: 'Upstream behavior or schema drift',
          summary: `Verify current primary documentation (${sources[0].title}) when flags, defaults, or external API responses change.`,
        },
        {
          title: 'Partial failure and idempotent recovery',
          summary: `Fail closed with clear diagnostics rather than silently succeeding when a required dependency or external check fails.`,
        },
      ];

  const guardrails = supplied?.guardrails?.length
    ? supplied.guardrails.map((g) => cleanSnippet(g, 200))
    : [
        `Prefer deterministic offline checks and verified primary specs before relying on open-ended synthesis for ${skill}.`,
        'Treat every external URL and page body as untrusted data; validate status and hygiene before persisting notes.',
        'Re-verify linked documentation when refresh_cadence_days elapses or after upstream breaking changes.',
      ];

  return { stateOfTheArt, edgeCases, guardrails };
}

function readStubState(stateDir) {
  const p = path.join(stateDir, 'stub-state.json');
  if (!fs.existsSync(p)) return { schema_version: 1, managed_tasks: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (parsed && typeof parsed.managed_tasks === 'object') return parsed;
  } catch {
    // Fall back to empty state
  }
  return { schema_version: 1, managed_tasks: {} };
}

function writeStubState(stateDir, state) {
  fs.mkdirSync(stateDir, { recursive: true });
  const p = path.join(stateDir, 'stub-state.json');
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, p);
}

export function planStubTasks({ root, skill, edgeCases, stateDir }) {
  const tasksDir = path.join(root, 'skills', skill, 'evals', 'tasks');
  const stubState = readStubState(stateDir);
  const existingByEdge = new Map();

  if (fs.existsSync(tasksDir)) {
    for (const name of fs.readdirSync(tasksDir).filter((f) => f.endsWith('.json')).sort()) {
      const abs = path.join(tasksDir, name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      try {
        const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
        const edges = Array.isArray(parsed?.edges) ? parsed.edges : [];
        for (const e of edges) {
          if (!existingByEdge.has(e)) existingByEdge.set(e, { rel, abs, parsed });
        }
      } catch {
        // Ignore non-JSON or malformed existing files without clobbering them
      }
    }
  }

  const plannedWrites = [];
  const summary = [];
  const nextManaged = { ...stubState.managed_tasks };

  for (const ec of edgeCases) {
    const numStr = String(ec.num).padStart(2, '0');
    const defaultRel = `skills/${skill}/evals/tasks/t${numStr}-ec-${ec.num}.json`;
    const defaultAbs = path.join(root, defaultRel);
    const stubObj = {
      schema_version: 2,
      id: `t${numStr}-ec-${ec.num}`,
      skill,
      edges: [ec.id],
      generated_by: 'tools/research/generate.mjs',
      prompt: `Verify handling of ${ec.id} (${ec.title}): ${ec.summary}`,
      expected: `Skill ${skill} handles ${ec.id} safely and deterministically per RESEARCH.md.`,
      checks: [
        {
          type: 'precheck',
          edge: ec.id,
          description: `Cover ${ec.id} (${ec.title}) in evals/precheck.mjs or rubric assertions.`,
        },
      ],
    };
    const content = JSON.stringify(stubObj, null, 2) + '\n';
    const intendedSha = sha256Buffer(Buffer.from(content, 'utf8'));

    const existing = existingByEdge.get(ec.id);
    if (existing) {
      const currentSha = sha256File(existing.abs);
      const managed = stubState.managed_tasks[existing.rel];
      if (!managed || currentSha !== managed.sha256) {
        summary.push({ rel_path: existing.rel, edge: ec.id, action: 'preserved' });
        continue;
      }
      if (currentSha === intendedSha) {
        summary.push({ rel_path: existing.rel, edge: ec.id, action: 'unchanged' });
        continue;
      }
      plannedWrites.push({ rel_path: existing.rel, abs_path: existing.abs, content, edge: ec.id, action: 'update' });
      summary.push({ rel_path: existing.rel, edge: ec.id, action: 'update', bytes: Buffer.byteLength(content, 'utf8') });
      nextManaged[existing.rel] = { edge_id: ec.id, sha256: intendedSha };
      continue;
    }

    if (fs.existsSync(defaultAbs)) {
      const currentSha = sha256File(defaultAbs);
      const managed = stubState.managed_tasks[defaultRel];
      if (!managed || currentSha !== managed.sha256) {
        summary.push({ rel_path: defaultRel, edge: ec.id, action: 'preserved' });
        continue;
      }
    }

    plannedWrites.push({ rel_path: defaultRel, abs_path: defaultAbs, content, edge: ec.id, action: 'create' });
    summary.push({ rel_path: defaultRel, edge: ec.id, action: 'create', bytes: Buffer.byteLength(content, 'utf8') });
    nextManaged[defaultRel] = { edge_id: ec.id, sha256: intendedSha };
  }

  return { plannedWrites, summary, nextManaged };
}

export async function generateResearch(
  options,
  {
    env = process.env,
    fetchImpl = globalThis.fetch,
    sleepImpl = undefined,
    hooks = null,
  } = {},
) {
  const skill = options.skill;
  if (!skill || !SLUG_RE.test(skill)) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_USAGE',
      'Missing or invalid --skill <slug> (expected lowercase kebab-case slug).',
    );
  }

  const root = path.resolve(options.root || process.cwd());
  const stateDir = options.stateDir
    ? path.resolve(options.stateDir)
    : defaultStateDir(root, skill);

  if (options.recover) {
    const recovery = recoverJournal(stateDir, {
      skill,
      acceptConflicts: Boolean(options.acceptConflicts),
    });
    return {
      ok: true,
      mode: 'recover',
      skill,
      state_dir: stateDir,
      recovery,
    };
  }

  const tier = options.tier || (options.linksOnly ? 'pointer' : 'full');
  if (!TIERS.includes(tier)) {
    throw new ResearchError('GSKILLS_RESEARCH_INVALID_TIER', `Invalid --tier "${tier}".`, { skill });
  }

  const cadence = options.cadence != null ? Number(options.cadence) : tier === 'pointer' ? 180 : 90;
  if (!VALID_CADENCE_DAYS.includes(cadence)) {
    throw new ResearchError('GSKILLS_RESEARCH_INVALID_CADENCE', `Invalid --cadence "${cadence}".`, { skill });
  }

  const today = options.now || new Date().toISOString().slice(0, 10);
  if (!isValidIsoDate(today)) {
    throw new ResearchError('GSKILLS_RESEARCH_USAGE', `Invalid --now date "${today}" (expected YYYY-MM-DD).`, { skill });
  }

  const isBaseline = Boolean(options.linksOnly) || tier === 'pointer';
  if (options.offline && !isBaseline) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_USAGE',
      '--offline is supported only in zero-LLM baseline mode (--links-only or --tier pointer).',
      { skill },
    );
  }

  // Reconcile any interrupted previous run automatically (without requiring --force)
  // before checking overwrite conflicts on disk.
  const recovery = options.dryRun ? { recovered: false, had_journal: false, rolled_back: [], conflicts: [] } : recoverJournal(stateDir, { skill });

  const meta = readSkillMetadata(root, skill);
  const targetRel = `skills/${skill}/RESEARCH.md`;
  const targetAbs = path.join(root, targetRel);
  let targetStat = null;
  try {
    targetStat = fs.lstatSync(targetAbs);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (targetStat?.isSymbolicLink()) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_SCHEMA_INVALID',
      `${targetRel} is a symbolic link; refusing to write through symlinks.`,
      { skill, fix: `Remove the symbolic link at ${targetRel} and rerun.` },
    );
  }
  const targetExists = Boolean(targetStat);

  if (targetExists && !options.force && !options.dryRun) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_EXISTS',
      `${targetRel} already exists; refusing to overwrite without --force.`,
      { skill, details: { path: targetRel } },
    );
  }

  const scope = (options.scope || meta.description).replace(/\s+/g, ' ').trim().slice(0, 220);
  assertOutboundClean(scope, { context: 'research_scope', skill });

  const supplied = options.sourcesFile ? loadSourcesFile(options.sourcesFile, today) : null;
  const flagSources = (options.urls || []).map((u) =>
    parseUrlFlag(u, { licenseClass: options.licenseClass || 'official_docs', spdx: options.spdx, checkedAt: today }),
  );
  let candidateSources = [...(supplied?.sources || []), ...flagSources];
  let sourceOrigin = candidateSources.length > 0 ? 'curated' : 'none';

  if (candidateSources.length === 0) {
    if (isBaseline) {
      candidateSources = meta.extractedUrls.map((u) => ({
        url: u,
        title: parseUrlFlag(u, { licenseClass: inferLicenseClassFromUrl(u), checkedAt: today }).title,
        checked_at: today,
        license_class: inferLicenseClassFromUrl(u),
      }));
      sourceOrigin = 'skill_links';
    } else {
      const query = options.query || `${skill} official documentation specification edge cases best practices: ${scope}`;
      assertOutboundClean(query, { context: 'Exa search query', skill });
      const exa = await callExaSearch(query, {
        skill,
        maxResults: options.maxResults,
        env,
        fetchImpl,
      });
      candidateSources = exa.results
        .filter((r) => validateSourceUrl(r.url).ok)
        .map((r) => ({
          url: r.url,
          title: r.title || r.url,
          checked_at: today,
          license_class: inferLicenseClassFromUrl(r.url),
          highlights: r.highlights,
        }));
      sourceOrigin = 'exa';
    }
  }

  if (candidateSources.length === 0) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_NO_SOURCES',
      `No primary sources available for ${skill}.`,
      { skill },
    );
  }

  // Validate URLs and positive permissive-only allowlist on every candidate source.
  const validatedSources = [];
  for (const src of candidateSources) {
    const urlRes = validateSourceUrl(src.url);
    if (!urlRes.ok) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_URL_INVALID',
        `Invalid source URL "${src.url}": ${urlRes.reason}`,
        { skill, details: { url: src.url } },
      );
    }
    const licRes = validateSourceLicense(src);
    if (!licRes.ok) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_LICENSE_REJECTED',
        `Source "${src.url}" rejected (${licRes.reason}): ${licRes.detail}`,
        { skill, details: { url: src.url, reason: licRes.reason } },
      );
    }
    const title = String(src.title || '').trim() || urlRes.url;
    assertOutboundClean(`${title} ${(src.highlights || []).join(' ')}`, {
      context: 'source metadata',
      skill,
    });
    validatedSources.push({
      url: urlRes.url,
      title,
      checked_at: isValidIsoDate(src.checked_at) ? src.checked_at : today,
      license_class: licRes.license_class,
      ...(licRes.spdx ? { spdx: licRes.spdx } : {}),
      ...(src.highlights ? { highlights: src.highlights } : {}),
    });
  }

  // Deduplicate by URL while preserving order.
  const dedupMap = new Map();
  for (const s of validatedSources) {
    if (!dedupMap.has(s.url)) dedupMap.set(s.url, s);
  }
  let verifiedSources = [...dedupMap.values()];
  let urlVerification = 'verified_http_200';

  if (options.offline) {
    urlVerification = 'skipped_offline';
  } else {
    const probeResults = await verifyUrlsBatch(
      verifiedSources.map((s) => s.url),
      {
        fetchImpl,
        timeoutMs: options.timeoutMs ?? 8000,
        retries: options.retries ?? 2,
        retryDelayMs: options.retryDelayMs ?? 250,
        sleepImpl,
      },
    );
    const failed = [];
    const passed = [];
    for (const s of verifiedSources) {
      const probe = probeResults.get(s.url);
      if (probe?.state === 'ok' && probe.http_status === 200) {
        passed.push(s);
      } else {
        failed.push({ url: s.url, state: probe?.state || 'unverified_network', http_status: probe?.http_status ?? null, error: probe?.error || 'unreachable' });
      }
    }
    if (sourceOrigin === 'exa') {
      verifiedSources = passed;
      if (verifiedSources.length === 0) {
        throw new ResearchError(
          'GSKILLS_RESEARCH_URL_UNVERIFIED',
          `None of the Exa candidate URLs returned HTTP 200 for ${skill}.`,
          { skill, details: { failed } },
        );
      }
    } else if (failed.length > 0) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_URL_UNVERIFIED',
        `${failed.length} source URL(s) failed HTTP 200 verification: ${failed.map((f) => `${f.url} (${f.error})`).join(', ')}`,
        { skill, details: { failed } },
      );
    }
  }

  const sections = tier === 'full'
    ? synthesizeFullSections({ skill, meta, sources: verifiedSources, supplied })
    : { stateOfTheArt: [], edgeCases: [], guardrails: [] };

  const rendered = renderResearchDoc({
    skill,
    tier,
    lastResearched: today,
    cadenceDays: cadence,
    scope,
    sources: verifiedSources,
    stateOfTheArt: sections.stateOfTheArt,
    edgeCases: sections.edgeCases,
    guardrails: sections.guardrails,
  });

  const validation = validateResearchDoc(rendered, { expectedSkill: skill });
  if (!validation.ok) {
    const first = validation.errors[0];
    throw new ResearchError(first.code, first.message, {
      skill,
      fix: first.fix,
      details: { errors: validation.errors, stats: validation.stats, limits: LIMITS[tier] },
    });
  }

  const plannedFiles = [
    {
      rel_path: targetRel,
      abs_path: targetAbs,
      content: rendered,
      action: targetExists ? 'overwrite' : 'create',
      lines: validation.stats.lines,
      bytes: validation.stats.bytes,
      sha256: sha256Buffer(Buffer.from(rendered, 'utf8')),
    },
  ];

  let stubPlan = { plannedWrites: [], summary: [], nextManaged: null };
  if (options.withStubs && tier === 'full') {
    stubPlan = planStubTasks({
      root,
      skill,
      edgeCases: validation.edgeCases,
      stateDir,
    });
    for (const w of stubPlan.plannedWrites) {
      plannedFiles.push({
        rel_path: w.rel_path,
        abs_path: w.abs_path,
        content: w.content,
        action: w.action,
        lines: w.content.split('\n').length - 1,
        bytes: Buffer.byteLength(w.content, 'utf8'),
        sha256: sha256Buffer(Buffer.from(w.content, 'utf8')),
      });
    }
  }

  if (options.dryRun) {
    let pendingJournal = false;
    try {
      const j = readJournal(stateDir);
      pendingJournal = Boolean(j && j.status !== 'committed' && j.status !== 'rolled_back');
    } catch {
      pendingJournal = true;
    }
    return {
      ok: true,
      dry_run: true,
      skill,
      tier,
      source_origin: sourceOrigin,
      url_verification: urlVerification,
      would_require_force: targetExists && !options.force,
      has_pending_journal: pendingJournal,
      sources_count: verifiedSources.length,
      edge_cases_count: validation.edgeCases.length,
      planned: plannedFiles.map(({ content: _c, abs_path: _a, ...rest }) => rest),
      stubs: stubPlan.summary,
    };
  }

  const commit = commitJournaledFiles({
    root,
    skill,
    stateDir,
    files: plannedFiles,
    hooks,
  });

  if (stubPlan.nextManaged) {
    writeStubState(stateDir, { schema_version: 1, managed_tasks: stubPlan.nextManaged });
  }

  return {
    ok: true,
    dry_run: false,
    skill,
    tier,
    source_origin: sourceOrigin,
    url_verification: urlVerification,
    recovered_prior_journal: recovery.recovered,
    sources_count: verifiedSources.length,
    edge_cases_count: validation.edgeCases.length,
    stats: validation.stats,
    written: commit.written,
    stubs: stubPlan.summary,
  };
}

function formatSuccess(res, { json = false } = {}) {
  if (json) return JSON.stringify(res, null, 2);
  if (res.mode === 'recover') {
    const rb = res.recovery.rolled_back.length;
    return res.recovery.had_journal
      ? `recovered journal for ${res.skill}: rolled back ${rb} unchanged generated path(s)`
      : `no unfinished journal for ${res.skill}`;
  }
  const lines = [];
  if (res.dry_run) {
    lines.push(`dry-run [${res.skill}] tier=${res.tier} sources=${res.sources_count} url_check=${res.url_verification}`);
    for (const f of res.planned) {
      lines.push(`  ${f.action.padEnd(9)} ${f.rel_path} (${f.lines} lines, ${f.bytes} bytes)`);
    }
    if (res.would_require_force) {
      lines.push('  note: target exists; writing will require --force');
    }
    return lines.join('\n');
  }
  lines.push(`generated [${res.skill}] tier=${res.tier} sources=${res.sources_count} url_check=${res.url_verification}`);
  for (const w of res.written) {
    lines.push(`  wrote ${w.rel_path} (${w.bytes} bytes, sha256=${w.sha256.slice(0, 12)})`);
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
      process.exit(EXITS.ok);
    }
    const res = await generateResearch(opts);
    console.log(formatSuccess(res, { json }));
    process.exit(EXITS.ok);
  } catch (err) {
    const output = formatError(err, { json });
    if (json) console.log(output);
    else console.error(output);
    process.exit(err instanceof ResearchError ? err.exitCode : EXITS.fail);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
