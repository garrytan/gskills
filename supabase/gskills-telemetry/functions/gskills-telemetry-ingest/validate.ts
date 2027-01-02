// The whole request handler of gskills-telemetry-ingest except its database
// connection, free of imports and Deno APIs so test/telemetry runs this exact
// file. Every field is checked against the lists below, which are a copy of
// lib/install/telemetry-lists.json. Anything off the lists is dropped, unknown
// keys never reach the table, and nothing about a request is logged.

// BEGIN LISTS (written by tools/telemetry/build.mjs)
export const LISTS: Record<string, string[]> = {
  "event": [
    "install",
    "update",
    "doctor",
    "skills"
  ],
  "result": [
    "pass",
    "warn",
    "fail"
  ],
  "tier": [
    "anonymous",
    "community"
  ],
  "os": [
    "linux",
    "darwin",
    "win32",
    "freebsd",
    "other"
  ],
  "arch": [
    "x64",
    "arm64",
    "other"
  ],
  "skills": [
    "academic-verify",
    "analysis-pdf-replication-appendix",
    "archive-data",
    "art-of-electronics",
    "article-enrichment",
    "asi-open-source",
    "aside-memory",
    "ask-user",
    "atom-keep-delete",
    "audience-track-planning",
    "audio-archive-to-clips",
    "automate-workflow",
    "back-catalog-check",
    "blender-cad-render",
    "blog-ingest",
    "bms-andrea",
    "book-mirror",
    "book-mirror-synthesis",
    "book-to-skills",
    "brain-backup",
    "brain-enrichment-pipeline",
    "brain-export",
    "brain-image-embed",
    "brain-librarian",
    "brain-pdf",
    "brain-plan",
    "brain-restore",
    "brain-storage",
    "brainstorm-lsd",
    "briefing",
    "browser-use",
    "build-travel-taste-skill",
    "bulk-ingestion",
    "business-hours-lookup",
    "catch-up",
    "choice-page",
    "citation-gate",
    "citation-graph-ingest",
    "code-pr",
    "code-security-audit",
    "codex-gbrain-access",
    "cold-start",
    "comedy-punch-up",
    "comedy-video-skit",
    "company-brainify",
    "compendium-export",
    "compendium-format",
    "content-atom-extractor",
    "context-now",
    "context-usage",
    "contract-review",
    "conversation-archive",
    "cost-audit",
    "cron-doctor",
    "cron-feedback-loop",
    "cron-retrofit",
    "cron-script-first",
    "cronify",
    "cross-modal-eval",
    "daily-task-manager",
    "daily-task-prep",
    "data-viz-audit",
    "decision-matrix",
    "declarative-document-voice",
    "dfm-bralla",
    "diagram-design",
    "diligence-table",
    "draft-before-send",
    "duckdb-sql",
    "edit-reverse",
    "eli5-compendium",
    "elinc",
    "embedded-systems-white",
    "emc-engineering-ott",
    "engineering-blueprint-pdf",
    "essay-review",
    "exa",
    "excalidraw",
    "exec-output-discipline",
    "fact-check",
    "fail-improve-loop",
    "festival-guide",
    "file-archive-ingestion",
    "firecrawl",
    "git-history-scrub",
    "google-slides-native-build",
    "govuk-style",
    "gskills-sync",
    "hackathon-eval",
    "hardware-supply-chain",
    "idea-miner",
    "idea-registry",
    "image-sensors-nakamura",
    "incropera-thermal-design",
    "injection-molding-malloy",
    "interview-prep",
    "kicad-atopile-pcb",
    "landing-page-cro",
    "last30days-pulse",
    "launch-positioning-coach",
    "launch-video",
    "leadership-confidence-update",
    "lesson-extractor",
    "live-state-check",
    "local-eda",
    "lyrics-paraphrase",
    "make-doc",
    "make-html",
    "mech-human-safety-hazards",
    "mech-kinematics-constraints",
    "mech-statics-stability",
    "media-enrichment",
    "meeting-feedback-loop",
    "meeting-gold-standard",
    "meeting-ingestion",
    "meeting-signal-pass",
    "mega-skillify",
    "message-enrichment",
    "missed-message-recovery",
    "model-bakeoff",
    "more-skills",
    "nda-triage",
    "newsletter-crawler",
    "open-drafting-standard",
    "oss-radar-compendium",
    "outbound-link-unwrap",
    "outcome-audit",
    "page-layout",
    "page-limit-trim",
    "parametric-cad-prototype",
    "pdf-ingest",
    "perplexity-research",
    "personalized-travel-atlas",
    "phonetic-name-guard",
    "pixel-match",
    "post-ingestion-enrichment",
    "precap",
    "precision-machine-design",
    "pricing-model",
    "printed-circuits-coombs",
    "product-brief",
    "product-naming",
    "progressive-batch",
    "qr-code",
    "quote-card",
    "readme-craft",
    "recall",
    "redline-diff",
    "refactor",
    "reference-links",
    "regex-discipline",
    "reliability-dfmea",
    "render-pdf",
    "repo-dev",
    "report-quality-gate",
    "research-compendium",
    "resolve-dont-report-gaps",
    "restore-data",
    "scratch-space",
    "screenshot-eval",
    "shigley-structural-fea",
    "show-the-result",
    "single-page-html",
    "skill-author",
    "skill-library-cleanup",
    "skill-promise-audit",
    "skill-security-audit",
    "slack-scan",
    "slide-craft-tufte",
    "slide-deck",
    "spec-sheet-pdf-generator",
    "spi-bogatin",
    "spreadsheet-author",
    "stage-interview-prep",
    "statistical-analysis",
    "supabase-hybrid-connections",
    "system-load",
    "task-hygiene",
    "task-keeper",
    "techmeme",
    "technical-drawing-giesecke",
    "technical-seo-audit",
    "tldraw-diagram",
    "tool-loop-breaker",
    "transcribe",
    "tweet-media-analysis",
    "two-tier-extraction",
    "ui-craft",
    "upstream-skill-sync",
    "user-test-and-polish",
    "verify-release",
    "video-clip",
    "visual-design-eval",
    "voice-note-ingest",
    "web-archive",
    "web-artifact",
    "web-screenshot",
    "webhook-transforms"
  ]
};
// END LISTS

export const MAX_BYTES = 50_000;
export const MAX_EVENTS = 50;

// The daily ceiling, in accepted requests and rows per UTC day. A gskills
// install sends at most one request a day, so this covers 20,000 of them.
export const MAX_REQUESTS_PER_DAY = 20_000;
export const MAX_ROWS_PER_DAY = 200_000;

const VERSION_RE = /^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,5})$/;
const DAY_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Obj = Record<string, unknown>;
export type Rpc = (name: string, args: Obj) => Promise<{ data: unknown; error: unknown }>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (re: RegExp, v: unknown): string | null => (typeof v === "string" && re.test(v) ? v : null);
const pick = (list: string, v: unknown): string | null => (typeof v === "string" && LISTS[list].includes(v) ? v : null);

// A real calendar day in the last 8 days, or tomorrow for a clock that is ahead.
function day(v: unknown, now: number): string | null {
  if (typeof v !== "string" || !DAY_RE.test(v)) return null;
  const t = Date.parse(v + "T00:00:00Z");
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== v) return null;
  return t > now + 86_400_000 || t < now - 9 * 86_400_000 ? null : v;
}

// The skills gskills has on its public main branch, so a new skill counts
// without deploying this function again. Only names come from there. It asks at
// most once an hour, waits at most a second, and gives none when anything is
// odd: then the built-in list alone counts.
export const SKILLS_URL = "https://raw.githubusercontent.com/garrytan/gskills/main/lib/install/telemetry-lists.json";
const SKILL_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILLS = 1_000;

export function skillsOnMain(get: (url: string, init: RequestInit) => Promise<Response> = fetch, clock = Date.now, waitMs = 1_000): () => Promise<string[]> {
  let asked = -Infinity;
  let names: string[] = [];
  let running = Promise.resolve();
  const ask = async (signal: AbortSignal) => {
    const res = await get(SKILLS_URL, { redirect: "error", signal });
    const text = res.ok ? await readBody(res) : 400;
    const list = typeof text === "string" ? JSON.parse(text)?.skills : null;
    if (Array.isArray(list) && list.length <= MAX_SKILLS && list.every((n) => str(SKILL_RE, n))) names = list;
  };
  return async () => {
    if (clock() - asked >= 3_600_000) {
      asked = clock();
      const stop = new AbortController();
      let timer: ReturnType<typeof setTimeout>;
      const late = new Promise<void>((done) => { timer = setTimeout(() => { stop.abort(); done(); }, waitMs); });
      running = Promise.race([ask(stop.signal).catch(() => undefined), late]).finally(() => clearTimeout(timer));
    }
    await running;
    return names;
  };
}

function skillCounts(v: unknown, more: string[]): Record<string, number> | null {
  if (!isObj(v)) return null;
  const out: Record<string, number> = {};
  for (const name of new Set([...LISTS.skills, ...more])) {
    const n = Object.hasOwn(v, name) ? v[name] : null;
    if (typeof n === "number" && Number.isInteger(n) && n > 0) out[name] = Math.min(n, 10_000);
  }
  return Object.keys(out).length ? out : null;
}

export function toRow(body: Obj, e: unknown, now: number, more: string[] = []): Obj | null {
  if (!isObj(e)) return null;
  const event = pick("event", e.event);
  const on = day(e.day, now);
  if (!event || !on) return null;
  const row: Obj = {
    day: on,
    tier: body.tier,
    installation_id: body.tier === "community" ? body.id : null,
    event,
    version: str(VERSION_RE, e.version),
    os: pick("os", body.os) ?? "other",
    arch: pick("arch", body.arch) ?? "other",
    ok: null,
    from_version: null,
    to_version: null,
    result: null,
    skill_counts: null,
    test: body.test === true,
  };
  if (event === "install" || event === "update") {
    if (typeof e.ok !== "boolean") return null;
    row.ok = e.ok;
  }
  if (event === "update") {
    row.from_version = str(VERSION_RE, e.from);
    row.to_version = str(VERSION_RE, e.to);
  }
  if (event === "doctor" && !(row.result = pick("result", e.result))) return null;
  if (event === "skills" && !(row.skill_counts = skillCounts(e.counts, more))) return null;
  return row;
}

// Reads the body with a hard limit, so a body sent in pieces can't fill the memory.
async function readBody(req: Request | Response): Promise<string | 400 | 413> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BYTES) return 413;
  if (!req.body) return 400;
  const reader = req.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      total += value.byteLength;
      if (total > MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        return 413;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return 400;
  }
}

const answer = (status: number, body: Obj) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// A name the built-in list doesn't have: the only reason to ask for more names.
const unknownSkill = (e: unknown) => isObj(e) && e.event === "skills" && isObj(e.counts) && Object.keys(e.counts).some((n) => SKILL_RE.test(n) && !LISTS.skills.includes(n));

export async function handle(req: Request, rpc: Rpc, now = Date.now(), moreSkills: () => Promise<string[]> = async () => []): Promise<Response> {
  if (req.method !== "POST") return answer(405, { error: "post_required" });
  const text = await readBody(req);
  if (typeof text === "number") return answer(text, { error: text === 413 ? "payload_too_large" : "invalid_body" });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return answer(400, { error: "invalid_json" });
  }
  if (!isObj(body)) return answer(400, { error: "invalid_body" });

  // gskills telemetry forget
  if ("forget" in body) {
    const id = str(UUID_RE, body.forget);
    if (!id) return answer(400, { error: "invalid_id" });
    const { data, error } = await rpc("gskills_telemetry_forget", { p_installation_id: id });
    return error ? answer(500, { error: "forget_failed" }) : answer(200, { forgotten: true, deleted: data ?? 0 });
  }

  if (body.v !== 1 || !pick("tier", body.tier) || !Array.isArray(body.events)) return answer(400, { error: "invalid_body" });
  if (body.tier === "community" && !str(UUID_RE, body.id)) return answer(400, { error: "invalid_id" });
  if (body.events.length > MAX_EVENTS) return answer(400, { error: "too_many_events" });
  const more = body.events.some(unknownSkill) ? await moreSkills() : [];
  const rows = body.events.map((e) => toRow(body as Obj, e, now, more)).filter((r) => r !== null);
  if (!rows.length) return answer(200, { accepted: 0 });
  const { data, error } = await rpc("gskills_telemetry_ingest", { p_rows: rows, p_max_requests: MAX_REQUESTS_PER_DAY, p_max_rows: MAX_ROWS_PER_DAY });
  if (error || typeof data !== "number") return answer(500, { error: "insert_failed" });
  return data < 0 ? answer(429, { error: "daily_ceiling" }) : answer(200, { accepted: data });
}
