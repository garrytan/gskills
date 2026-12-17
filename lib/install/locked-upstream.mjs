// Upstream-locked GBrain-origin skills (disposition: "move", maintained outside
// gskills). Keep in parity with coverage/gbrain-skills.json.
export const LOCKED_UPSTREAM_GBRAIN_SKILLS = Object.freeze([
  'academic-verify',
  'archive-crawler',
  'article-enrichment',
  'ask-user',
  'blog-ingest',
  'brain-pdf',
  'briefing',
  'bulk-ingestion',
  'citation-graph-ingest',
  'cold-start',
  'company-brainify',
  'conversation-archive',
  'cron-scheduler',
  'cross-modal-review',
  'daily-task-manager',
  'daily-task-prep',
  'fact-check',
  'meeting-ingestion',
  'perplexity-research',
  'reports',
  'research-compendium',
  'strategic-reading',
  'two-tier-extraction',
  'voice-note-ingest',
  'webhook-transforms',
]);

export const LOCKED_UPSTREAM_GBRAIN_SET = new Set(LOCKED_UPSTREAM_GBRAIN_SKILLS);
export const GBRAIN_ISSUES_URL = 'https://github.com/garrytan/gbrain/issues/new';

export function isLockedUpstreamGbrainSkill(slug) {
  return typeof slug === 'string' && LOCKED_UPSTREAM_GBRAIN_SET.has(slug);
}
