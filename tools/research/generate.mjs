#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXITS, ResearchError, formatError } from './errors.mjs';
import { verifyUrlsBatch } from './http.mjs';
import {
  ALLOWED_LICENSE_CLASSES,
  TRUSTED_OFFICIAL_DOCS_HOSTS,
  TRUSTED_PAPER_HOSTS,
  TRUSTED_PUBLIC_SPEC_HOSTS,
  assertNoSymlinkAncestors,
  assertOutboundClean,
  checkRedirectProvenance,
  inferLicenseClassFromUrl,
  redactUrlForError,
  scanOutboundText,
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
  withSkillLock,
} from './journal.mjs';
import {
  LIMITS,
  TIERS,
  VALID_CADENCE_DAYS,
  isValidIsoDate,
  parseResearchFrontmatter,
  renderResearchDoc,
  validateResearchDoc,
} from './schema.mjs';

export {
  TRUSTED_OFFICIAL_DOCS_HOSTS,
  TRUSTED_PAPER_HOSTS,
  TRUSTED_PUBLIC_SPEC_HOSTS,
  inferLicenseClassFromUrl,
};

const EXA_SEARCH_URL = 'https://api.exa.ai/search';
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

const USAGE = `usage: node tools/research/generate.mjs --skill <slug> [options]

Generate or refresh skills/<slug>/RESEARCH.md (tier: full or pointer) and optional
edge-case eval task stubs with journaled crash recovery and positive license hygiene.

Options:
  --skill <slug>           Skill directory slug under skills/<slug>/ (required)
  --tier <full|pointer>    Output tier (default: pointer with --links-only, else full)
  --links-only             Zero-LLM baseline mode: no Exa or LLM API calls
  --offline                With --links-only/--tier pointer, skip live HTTP probes
                           (records checked_at: unverified unless pre-verified in --sources-file)
  --url <url|title|url>    Curated primary source URL (repeatable; optional "Title|https://...")
  --license-class <class>  License class for --url entries (${ALLOWED_LICENSE_CLASSES.join('|')})
  --spdx <id>              Optional permissive SPDX identifier for --url entries
  --allow-host <domain>    Additional trusted official-docs domain for Exa discovery (repeatable)
  --sources-file <path>    JSON file with curated sources and optional sections
  --preserve-sources       Reuse existing skills/<slug>/RESEARCH.md frontmatter sources
                           (for refreshing curated pointer/links-only cards)
  --cadence <90|180>       Refresh cadence in days (default: 90 full, 180 pointer)
  --scope <text>           One-line research scope override
  --query <text>           Custom Exa search query (full mode only)
  --max-results <1..10>    Maximum Exa search results (default: 6)
  --with-stubs             Reconcile skills/<slug>/evals/tasks/*.json for EC-1..EC-N
  --allow-pre-manifest-stubs
                           Allow --with-stubs even before lib/install/manifest.mjs excludes evals/
  --dry-run                Plan files and sizes without writing to disk
  --force                  Overwrite existing RESEARCH.md
  --recover                Reconcile/roll back an unfinished staging journal and exit
  --accept-conflicts       With --recover, clear conflict journal while keeping edited files
  --break-lock             With --recover, explicitly break an unreadable or orphaned lock
  --root <dir>             Repository root (default: current working directory)
  --state-dir <dir>        Persistent journal and lock directory (default: XDG state dir)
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
    allowHosts: [],
    licenseClass: 'official_docs',
    spdx: null,
    sourcesFile: null,
    preserveSources: false,
    cadence: null,
    scope: null,
    query: null,
    maxResults: 6,
    withStubs: false,
    allowPreManifestStubs: false,
    dryRun: false,
    force: false,
    recover: false,
    acceptConflicts: false,
    breakLock: false,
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
    else if (a === '--allow-host') opts.allowHosts.push(next(a).toLowerCase().trim());
    else if (a === '--license-class') opts.licenseClass = next(a);
    else if (a === '--spdx') opts.spdx = next(a);
    else if (a === '--sources-file') opts.sourcesFile = next(a);
    else if (a === '--preserve-sources') opts.preserveSources = true;
    else if (a === '--cadence') opts.cadence = parseBoundedInt('--cadence', next(a), 90, 180);
    else if (a === '--scope') opts.scope = next(a);
    else if (a === '--query') opts.query = next(a);
    else if (a === '--max-results') opts.maxResults = parseBoundedInt('--max-results', next(a), 1, 10);
    else if (a === '--with-stubs') opts.withStubs = true;
    else if (a === '--allow-pre-manifest-stubs') opts.allowPreManifestStubs = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--recover') opts.recover = true;
    else if (a === '--accept-conflicts') opts.acceptConflicts = true;
    else if (a === '--break-lock') opts.breakLock = true;
    else if (a === '--root') opts.root = next(a);
    else if (a === '--state-dir') opts.stateDir = next(a);
    else if (a === '--now') opts.now = next(a);
    else if (a === '--timeout-ms') opts.timeoutMs = parseBoundedInt('--timeout-ms', next(a), 1, 60000);
    else if (a === '--retries') opts.retries = parseBoundedInt('--retries', next(a), 0, 5);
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
  assertOutboundClean(query, { context: 'Exa search query', skill, preDispatch: true });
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
      redirect: 'error',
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

  if (res.status >= 300 && res.status < 400) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_EXA_FAILED',
      `Exa search returned unexpected HTTP ${res.status} redirect; refusing to follow redirects with credentials.`,
      { skill, details: { http_status: res.status } },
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
  assertNoSymlinkAncestors(root, skillPath, { skill });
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

function loadExistingDocSources(targetAbs, defaultCheckedAt, skill) {
  if (!fs.existsSync(targetAbs)) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_NO_SOURCES',
      `Cannot use --preserve-sources because skills/${skill}/RESEARCH.md does not exist.`,
      { skill },
    );
  }
  const text = fs.readFileSync(targetAbs, 'utf8');
  const parsed = parseResearchFrontmatter(text);
  if (parsed.error || !Array.isArray(parsed.data?.sources) || parsed.data.sources.length === 0) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_SCHEMA_INVALID',
      `Existing skills/${skill}/RESEARCH.md has no valid frontmatter.sources to preserve.`,
      { skill },
    );
  }
  return parsed.data.sources.map((s) => ({
    url: String(s?.url ?? '').trim(),
    title: String(s?.title ?? '').trim(),
    checked_at: s?.checked_at ? String(s.checked_at) : defaultCheckedAt,
    supplied_checked_at: Boolean(s?.checked_at && isValidIsoDate(String(s.checked_at))),
    license_class: s?.license_class,
    ...(s?.spdx ? { spdx: s.spdx } : {}),
  }));
}

const MANIFEST_PROBE_SCRIPT = [
  'import dns from "node:dns";',
  'import dgram from "node:dgram";',
  'import http from "node:http";',
  'import http2 from "node:http2";',
  'import https from "node:https";',
  'import net from "node:net";',
  'import tls from "node:tls";',
  'const denyNet = (name) => () => {',
  '  const err = new Error("network disabled in manifest probe: " + name);',
  '  err.code = "ERR_MANIFEST_PROBE_NET_DISABLED";',
  '  throw err;',
  '};',
  'net.Socket.prototype.connect = denyNet("net.Socket.connect");',
  'net.connect = denyNet("net.connect");',
  'net.createConnection = denyNet("net.createConnection");',
  'tls.connect = denyNet("tls.connect");',
  'if (tls.TLSSocket && tls.TLSSocket.prototype) tls.TLSSocket.prototype.connect = denyNet("tls.TLSSocket.connect");',
  'dgram.createSocket = denyNet("dgram.createSocket");',
  'if (dgram.Socket && dgram.Socket.prototype) { dgram.Socket.prototype.send = denyNet("dgram.send"); dgram.Socket.prototype.bind = denyNet("dgram.bind"); }',
  'http.request = denyNet("http.request");',
  'http.get = denyNet("http.get");',
  'https.request = denyNet("https.request");',
  'https.get = denyNet("https.get");',
  'http2.connect = denyNet("http2.connect");',
  'dns.lookup = denyNet("dns.lookup");',
  'dns.resolve = denyNet("dns.resolve");',
  'dns.resolve4 = denyNet("dns.resolve4");',
  'dns.resolve6 = denyNet("dns.resolve6");',
  'if (dns.promises) { dns.promises.lookup = denyNet("dns.promises.lookup"); dns.promises.resolve = denyNet("dns.promises.resolve"); }',
  'for (const g of ["fetch", "WebSocket"]) {',
  '  if (g in globalThis) {',
  '    Object.defineProperty(globalThis, g, { value: denyNet(g), writable: false, configurable: false });',
  '  }',
  '}',
  'let emitted = false; const emit = (obj) => { if (emitted) return; emitted = true; process.stdout.write(JSON.stringify(obj), () => process.exit(obj.ok ? 0 : 1)); };',
  'const makeSource = (entries) => {',
  '  const map = new Map(Object.entries(entries).map(([k, v]) => [k, Buffer.from(v, "utf8")]));',
  '  const keys = [...map.keys()].sort();',
  '  return {',
  '    list: () => [...keys],',
  '    read: (rel) => { const b = map.get(rel); if (!b) throw new Error("missing virtual manifest entry: " + rel); return b; },',
  '    executable: () => false,',
  '  };',
  '};',
  'try {',
  '  const mod = await import(process.argv[1]);',
  '  if (typeof mod?.buildManifest !== "function") { emit({ ok: false, detail: "buildManifest export is missing" }); process.exitCode = 1; } else {',
  '  const probeSlug = "probe-skill";',
  '  const baseFiles = {',
  '    "gskills.json": JSON.stringify({ version: "1.0.0", requires: { gbrain: { version: "0.60.0" } } }),',
  '    "sets.json": JSON.stringify({ sets: { default: { description: "Default", skills: [] } } }),',
  '    ["skills/" + probeSlug + "/SKILL.md"]: ["---", "name: " + probeSlug, "version: 1.0.0", "---", "# Probe", ""].join(String.fromCharCode(10)),',
  '    ["skills/" + probeSlug + "/RESEARCH.md"]: ["---", "skill: " + probeSlug, "---", "# Research v1", ""].join(String.fromCharCode(10)),',
  '  };',
  '  const withEvalFiles = { ...baseFiles, ["skills/" + probeSlug + "/evals/tasks/t01-ec-1.json"]: JSON.stringify({ id: "t01-ec-1" }) + String.fromCharCode(10) };',
  '  const withEditedResearchFiles = { ...baseFiles, ["skills/" + probeSlug + "/RESEARCH.md"]: ["---", "skill: " + probeSlug, "---", "# Research v2", ""].join(String.fromCharCode(10)) };',
  '  const mBase = mod.buildManifest(makeSource(baseFiles));',
  '  const mWithEval = mod.buildManifest(makeSource(withEvalFiles));',
  '  const mWithEvalInstall = mod.buildManifest(makeSource(withEvalFiles), { inventory: false });',
  '  const mEditedResearch = mod.buildManifest(makeSource(withEditedResearchFiles));',
  '  const sBase = mBase?.skills?.find((s) => s.name === probeSlug);',
  '  const sWithEval = mWithEval?.skills?.find((s) => s.name === probeSlug);',
  '  const sEditedResearch = mEditedResearch?.skills?.find((s) => s.name === probeSlug);',
  '  if (!sBase || !sWithEval || !sEditedResearch) emit({ ok: false, detail: "probe skill missing from buildManifest output" });',
  '  else if (mWithEval.payload_digest !== mBase.payload_digest || mWithEvalInstall.payload_digest !== mBase.payload_digest) emit({ ok: false, detail: "skills/<slug>/evals/ leaked into payload_digest" });',
  '  else if (sWithEval.distribution_digest !== sBase.distribution_digest) emit({ ok: false, detail: "skills/<slug>/evals/ leaked into skill distribution_digest" });',
  '  else if (sWithEval.evaluated_digest === sBase.evaluated_digest) emit({ ok: false, detail: "skills/<slug>/evals/ did not affect evaluated_digest" });',
  '  else if (sEditedResearch.distribution_digest === sBase.distribution_digest || mEditedResearch.payload_digest === mBase.payload_digest) emit({ ok: false, detail: "co-located skills/<slug>/RESEARCH.md was unexpectedly excluded from distribution" });',
  '  else emit({ ok: true });',
  '  }',
  '} catch (err) {',
  '  emit({ ok: false, detail: "probe failed: " + String(err?.message || err) });',
  '}',
].join('\n');

async function assertManifestExcludesEvals(root, skill) {
  const libInstallDir = path.resolve(root, 'lib', 'install');
  const manifestPath = path.join(libInstallDir, 'manifest.mjs');
  const fail = (detail) => {
    throw new ResearchError(
      'GSKILLS_RESEARCH_EVALS_NOT_EXCLUDED',
      `lib/install/manifest.mjs failed behavioral evals/ exclusion check (${detail}); refusing --with-stubs unless --allow-pre-manifest-stubs is passed.`,
      { skill },
    );
  };
  if (!fs.existsSync(manifestPath)) {
    fail('lib/install/manifest.mjs not found');
  }
  assertNoSymlinkAncestors(root, libInstallDir, { skill });
  assertNoSymlinkAncestors(root, manifestPath, { skill });
  for (const entry of fs.readdirSync(libInstallDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      fail(`symlinked module inside lib/install/: ${entry.name}`);
    }
  }
  const realLibInstallDir = fs.realpathSync(libInstallDir);
  const realManifestPath = path.join(realLibInstallDir, 'manifest.mjs');
  const nodeBin = typeof globalThis.Bun !== 'undefined' ? 'node' : process.execPath;
  const probe = spawnSync(
    nodeBin,
    [
      '--permission',
      `--allow-fs-read=${realLibInstallDir}`,
      '--disallow-code-generation-from-strings',
      '--no-experimental-websocket',
      '--input-type=module',
      '-e',
      MANIFEST_PROBE_SCRIPT,
      pathToFileURL(realManifestPath).href,
    ],
    {
      env: {
        PATH: process.env.PATH || '',
        NODE_NO_WARNINGS: '1',
      },
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 512 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      killSignal: 'SIGKILL',
    },
  );
  if (probe.error) {
    fail(`isolated manifest probe failed to run: ${probe.error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(String(probe.stdout || '').trim());
  } catch {
    const stderrHint = String(probe.stderr || '').trim().split('\n')[0] || `exit=${probe.status}`;
    fail(`isolated manifest probe returned invalid output (${stderrHint})`);
  }
  if (!parsed || parsed.ok !== true) {
    fail(String(parsed?.detail || `isolated manifest probe rejected (exit=${probe.status})`));
  }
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
      title = 'Primary Source';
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

function loadSourcesFile(filePath, defaultCheckedAt) {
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
    checked_at: s?.checked_at ? String(s.checked_at) : defaultCheckedAt,
    supplied_checked_at: Boolean(s?.checked_at && isValidIsoDate(String(s.checked_at))),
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

export function computeStubDigest(stubObj) {
  const { generated_sha256: _ignored, ...rest } = stubObj;
  return sha256Buffer(Buffer.from(JSON.stringify(rest, null, 2) + '\n', 'utf8'));
}

function isUnmodifiedGeneratedStub(parsed) {
  return (
    parsed &&
    parsed.generated_by === 'tools/research/generate.mjs' &&
    typeof parsed.generated_sha256 === 'string' &&
    parsed.generated_sha256 === computeStubDigest(parsed)
  );
}

export function planStubTasks({ root, skill, edgeCases }) {
  const tasksDir = path.join(root, 'skills', skill, 'evals', 'tasks');
  assertNoSymlinkAncestors(root, tasksDir, { skill });

  const existingByEdge = new Map();
  const existingFiles = [];

  if (fs.existsSync(tasksDir)) {
    for (const name of fs.readdirSync(tasksDir).filter((f) => f.endsWith('.json')).sort()) {
      const abs = path.join(tasksDir, name);
      assertNoSymlinkAncestors(root, abs, { skill });
      const rel = path.relative(root, abs).split(path.sep).join('/');
      try {
        const rawBuf = fs.readFileSync(abs);
        const fileSha = sha256Buffer(rawBuf);
        const parsed = JSON.parse(rawBuf.toString('utf8'));
        const edges = Array.isArray(parsed?.edges) ? parsed.edges : [];
        const managed = isUnmodifiedGeneratedStub(parsed);
        const rec = { rel, abs, parsed, edges, managed, fileSha };
        existingFiles.push(rec);
        for (const e of edges) {
          if (!existingByEdge.has(e)) existingByEdge.set(e, rec);
        }
      } catch {
        // Ignore malformed existing files without clobbering them
      }
    }
  }

  const activeEdgeIds = new Set(edgeCases.map((ec) => ec.id));
  const orphanedStubs = existingFiles
    .filter((f) => f.managed && f.edges.length > 0 && f.edges.every((e) => !activeEdgeIds.has(e)))
    .map((f) => ({ rel_path: f.rel, edges: f.edges, action: 'orphaned' }));

  const plannedWrites = [];
  const summary = [];

  for (const ec of edgeCases) {
    const numStr = String(ec.num).padStart(2, '0');
    const defaultRel = `skills/${skill}/evals/tasks/t${numStr}-ec-${ec.num}.json`;
    const defaultAbs = path.join(root, defaultRel);
    const stubBody = {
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
    const stubObj = { ...stubBody, generated_sha256: computeStubDigest(stubBody) };
    const content = JSON.stringify(stubObj, null, 2) + '\n';

    const existing = existingByEdge.get(ec.id);
    if (existing) {
      if (!existing.managed) {
        summary.push({ rel_path: existing.rel, edge: ec.id, action: 'preserved' });
        continue;
      }
      if (existing.parsed.generated_sha256 === stubObj.generated_sha256) {
        summary.push({ rel_path: existing.rel, edge: ec.id, action: 'unchanged' });
        continue;
      }
      plannedWrites.push({
        rel_path: existing.rel,
        abs_path: existing.abs,
        content,
        expected_prior_sha256: existing.fileSha,
        edge: ec.id,
        action: 'update',
      });
      summary.push({ rel_path: existing.rel, edge: ec.id, action: 'update', bytes: Buffer.byteLength(content, 'utf8') });
      continue;
    }

    if (fs.existsSync(defaultAbs)) {
      let existingDefault = null;
      let defaultSha = null;
      try {
        const rawBuf = fs.readFileSync(defaultAbs);
        defaultSha = sha256Buffer(rawBuf);
        existingDefault = JSON.parse(rawBuf.toString('utf8'));
      } catch {
        existingDefault = null;
      }
      if (!isUnmodifiedGeneratedStub(existingDefault)) {
        summary.push({ rel_path: defaultRel, edge: ec.id, action: 'preserved' });
        continue;
      }
      plannedWrites.push({
        rel_path: defaultRel,
        abs_path: defaultAbs,
        content,
        expected_prior_sha256: defaultSha,
        edge: ec.id,
        action: 'update',
      });
      summary.push({ rel_path: defaultRel, edge: ec.id, action: 'update', bytes: Buffer.byteLength(content, 'utf8') });
      continue;
    }

    plannedWrites.push({
      rel_path: defaultRel,
      abs_path: defaultAbs,
      content,
      expected_prior_sha256: null,
      edge: ec.id,
      action: 'create',
    });
    summary.push({ rel_path: defaultRel, edge: ec.id, action: 'create', bytes: Buffer.byteLength(content, 'utf8') });
  }

  return { plannedWrites, summary, orphanedStubs };
}

async function generateResearchUnlocked(
  options,
  {
    root,
    stateDir,
    env,
    fetchImpl,
    lookupImpl,
    sleepImpl,
    hooks,
  },
) {
  const skill = options.skill;

  if (options.recover) {
    const recovery = recoverJournal(stateDir, {
      root,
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
  if (options.offline && tier === 'full') {
    throw new ResearchError(
      'GSKILLS_RESEARCH_USAGE',
      '--offline cannot write tier=full RESEARCH.md without live URL verification; use --tier pointer or run online.',
      { skill },
    );
  }

  const recovery = options.dryRun
    ? { recovered: false, had_journal: false, rolled_back: [], conflicts: [] }
    : recoverJournal(stateDir, { root, skill });

  const meta = readSkillMetadata(root, skill);
  const targetRel = `skills/${skill}/RESEARCH.md`;
  const targetAbs = path.join(root, targetRel);
  assertNoSymlinkAncestors(root, targetAbs, { skill });

  const initialTargetSha = sha256File(targetAbs);
  const targetExists = initialTargetSha !== null;

  if (targetExists && !options.force && !options.dryRun) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_EXISTS',
      `${targetRel} already exists; refusing to overwrite without --force.`,
      { skill, details: { path: targetRel } },
    );
  }

  const scope = (options.scope || meta.description).replace(/\s+/g, ' ').trim().slice(0, 220);
  assertOutboundClean(scope, { context: 'research_scope', skill, preDispatch: true });

  const defaultCheckedAt = options.offline ? 'unverified' : today;
  const allowHosts = Array.isArray(options.allowHosts) ? options.allowHosts : [];
  const supplied = options.sourcesFile ? loadSourcesFile(options.sourcesFile, defaultCheckedAt) : null;
  const flagSources = (options.urls || []).map((u) =>
    parseUrlFlag(u, {
      licenseClass: options.licenseClass || 'official_docs',
      spdx: options.spdx,
      checkedAt: defaultCheckedAt,
    }),
  );
  const preservedSources = options.preserveSources
    ? loadExistingDocSources(targetAbs, defaultCheckedAt, skill)
    : [];
  let candidateSources = [...preservedSources, ...(supplied?.sources || []), ...flagSources];
  let sourceOrigin = candidateSources.length > 0 ? 'curated' : 'none';
  let droppedExaUnallowlisted = 0;
  let droppedExaHygiene = 0;

  if (candidateSources.length === 0) {
    if (isBaseline) {
      candidateSources = [];
      for (const u of meta.extractedUrls) {
        const inferredClass = inferLicenseClassFromUrl(u, allowHosts);
        if (!validateSourceLicense({ license_class: inferredClass }).ok) {
          droppedExaUnallowlisted++;
          continue;
        }
        candidateSources.push({
          url: u,
          title: parseUrlFlag(u, { licenseClass: inferredClass, checkedAt: defaultCheckedAt }).title,
          checked_at: defaultCheckedAt,
          license_class: inferredClass,
        });
      }
      sourceOrigin = 'skill_links';
    } else {
      const query = options.query || `${skill} official documentation specification edge cases best practices: ${scope}`;
      assertOutboundClean(query, { context: 'Exa search query', skill, preDispatch: true });
      const exa = await callExaSearch(query, {
        skill,
        maxResults: options.maxResults,
        env,
        fetchImpl,
      });
      candidateSources = [];
      for (const r of exa.results) {
        if (!validateSourceUrl(r.url).ok) continue;
        const inferredClass = inferLicenseClassFromUrl(r.url, allowHosts);
        if (!validateSourceLicense({ license_class: inferredClass }).ok) {
          droppedExaUnallowlisted++;
          continue;
        }
        const metaScan = scanOutboundText(`${r.title} ${(r.highlights || []).join(' ')}`);
        if (!metaScan.ok) {
          droppedExaHygiene++;
          continue;
        }
        candidateSources.push({
          url: r.url,
          title: r.title || redactUrlForError(r.url),
          checked_at: today,
          license_class: inferredClass,
          highlights: r.highlights,
        });
      }
      sourceOrigin = 'exa';
    }
  }

  if (candidateSources.length === 0) {
    if ((sourceOrigin === 'exa' || sourceOrigin === 'skill_links') && droppedExaUnallowlisted > 0) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_LICENSE_REJECTED',
        `Dropped ${droppedExaUnallowlisted} discovered candidate(s) whose host is not in the positive official-docs/spec/paper allowlist.`,
        {
          skill,
          details: { dropped_unallowlisted: droppedExaUnallowlisted, dropped_hygiene: droppedExaHygiene },
        },
      );
    }
    throw new ResearchError(
      'GSKILLS_RESEARCH_NO_SOURCES',
      `No primary sources available for ${skill}.`,
      { skill, details: { dropped_unallowlisted: droppedExaUnallowlisted, dropped_hygiene: droppedExaHygiene } },
    );
  }

  // Validate URLs, positive permissive-only allowlist, and hygiene on every candidate source.
  const validatedSources = [];
  for (let idx = 0; idx < candidateSources.length; idx++) {
    const src = candidateSources[idx];
    const safeUrlLabel = redactUrlForError(src.url);
    const urlRes = validateSourceUrl(src.url);
    if (!urlRes.ok) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_URL_INVALID',
        `Source #${idx + 1} (${safeUrlLabel}) is invalid: ${urlRes.reason}`,
        { skill, details: { source_index: idx, redacted_url: safeUrlLabel } },
      );
    }
    const licRes = validateSourceLicense(src);
    if (!licRes.ok) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_LICENSE_REJECTED',
        `Source #${idx + 1} (${safeUrlLabel}) rejected (${licRes.reason}): ${licRes.detail}`,
        { skill, details: { source_index: idx, redacted_url: safeUrlLabel, reason: licRes.reason } },
      );
    }
    const title = String(src.title || '').trim() || safeUrlLabel;
    assertOutboundClean(`${title} ${(src.highlights || []).join(' ')}`, {
      context: `source #${idx + 1} metadata`,
      skill,
      preDispatch: sourceOrigin !== 'exa',
    });
    const resolvedCheckedAt = options.offline
      ? (src.supplied_checked_at ? src.checked_at : 'unverified')
      : (isValidIsoDate(src.checked_at) ? src.checked_at : today);
    validatedSources.push({
      url: urlRes.url,
      title,
      checked_at: resolvedCheckedAt,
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
        lookupImpl,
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
        // Enforce identical cross-host redirect provenance across discovered and curated sources
        // (matching check-freshness.mjs) so curated sources that redirect to unlisted hosts cannot
        // pass generation only to fail freshness audits.
        const redir = checkRedirectProvenance(s.url, probe.final_url, {
          licenseClass: s.license_class,
          allowHosts,
        });
        if (!redir.ok) {
          failed.push({
            redacted_url: redactUrlForError(probe.final_url || s.url),
            state: 'license_rejected',
            http_status: 200,
            error: redir.reason,
          });
          continue;
        }
        const resolvedClass =
          sourceOrigin === 'exa' || sourceOrigin === 'skill_links' ? redir.license_class : s.license_class;
        passed.push({ ...s, license_class: resolvedClass, checked_at: today });
      } else {
        failed.push({
          redacted_url: redactUrlForError(s.url),
          state: probe?.state || 'unverified_network',
          http_status: probe?.http_status ?? null,
          error: probe?.error || 'unreachable',
        });
      }
    }
    if (sourceOrigin === 'exa') {
      verifiedSources = passed;
      if (verifiedSources.length === 0) {
        throw new ResearchError(
          'GSKILLS_RESEARCH_URL_UNVERIFIED',
          `None of the allowlisted Exa candidate URLs returned HTTP 200 for ${skill}.`,
          { skill, details: { failed } },
        );
      }
    } else if (failed.length > 0) {
      throw new ResearchError(
        'GSKILLS_RESEARCH_URL_UNVERIFIED',
        `${failed.length} source URL(s) failed HTTP 200 verification: ${failed.map((f) => `${f.redacted_url} (${f.error})`).join(', ')}`,
        { skill, details: { failed } },
      );
    } else {
      verifiedSources = passed;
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

  const validation = validateResearchDoc(rendered, { expectedSkill: skill, nowDate: today });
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
      expected_prior_sha256: initialTargetSha,
      action: targetExists ? 'overwrite' : 'create',
      lines: validation.stats.lines,
      bytes: validation.stats.bytes,
      sha256: sha256Buffer(Buffer.from(rendered, 'utf8')),
    },
  ];

  let stubPlan = { plannedWrites: [], summary: [], orphanedStubs: [] };
  if (options.withStubs && tier === 'full') {
    if (!options.allowPreManifestStubs && !options.dryRun) {
      await assertManifestExcludesEvals(root, skill);
    }
    stubPlan = planStubTasks({
      root,
      skill,
      edgeCases: validation.edgeCases,
    });
    for (const w of stubPlan.plannedWrites) {
      plannedFiles.push({
        rel_path: w.rel_path,
        abs_path: w.abs_path,
        content: w.content,
        expected_prior_sha256: w.expected_prior_sha256,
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
      planned: plannedFiles.map(({ content: _c, abs_path: _a, expected_prior_sha256: _e, ...rest }) => rest),
      stubs: stubPlan.summary,
      orphaned_stubs: stubPlan.orphanedStubs,
    };
  }

  const commit = commitJournaledFiles({
    root,
    skill,
    stateDir,
    files: plannedFiles,
    hooks,
  });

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
    orphaned_stubs: stubPlan.orphanedStubs,
  };
}

export async function generateResearch(
  options,
  {
    env = process.env,
    fetchImpl = globalThis.fetch,
    lookupImpl = undefined,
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

  if (options.maxResults !== undefined && options.maxResults !== null) {
    parseBoundedInt('--max-results', options.maxResults, 1, 10);
  }
  if (options.timeoutMs !== undefined && options.timeoutMs !== null) {
    parseBoundedInt('--timeout-ms', options.timeoutMs, 1, 60000);
  }
  if (options.retries !== undefined && options.retries !== null) {
    parseBoundedInt('--retries', options.retries, 0, 5);
  }
  if (options.retryDelayMs !== undefined && options.retryDelayMs !== null) {
    parseBoundedInt('--retry-delay-ms', options.retryDelayMs, 0, 5000);
  }

  if (options.dryRun && options.recover) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_USAGE',
      '--dry-run cannot be combined with --recover; run --recover alone to reconcile an unfinished journal.',
      { skill },
    );
  }
  if (options.breakLock && !options.recover) {
    throw new ResearchError(
      'GSKILLS_RESEARCH_USAGE',
      '--break-lock is allowed only with --recover.',
      { skill },
    );
  }
  if (options.dryRun) {
    return generateResearchUnlocked(options, { root, stateDir, env, fetchImpl, lookupImpl, sleepImpl, hooks });
  }
  return withSkillLock(stateDir, { skill, breakLock: Boolean(options.breakLock) }, () =>
    generateResearchUnlocked(options, { root, stateDir, env, fetchImpl, lookupImpl, sleepImpl, hooks }),
  );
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
  if (res.orphaned_stubs?.length) {
    for (const o of res.orphaned_stubs) {
      lines.push(`  orphaned stub: ${o.rel_path} (edges: ${o.edges.join(', ')})`);
    }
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
    const res = await generateResearch(opts);
    console.log(formatSuccess(res, { json }));
    process.exitCode = EXITS.ok;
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
