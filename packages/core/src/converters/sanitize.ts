import { basename } from 'node:path';

export function sanitizeOriginalFilename(raw?: string): string {
  if (!raw || typeof raw !== 'string') return 'document';
  const base = basename(raw.replace(/\\/g, '/'));
  const clean = base.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!clean || clean === '.' || clean === '..') return 'document';
  return clean.slice(0, 255);
}

const RESERVED_GBRAIN_FENCE_RE =
  /\bgbrain:(facts|takes|materialized|skills|skillpack|compiled-context|owner-card|brain-first|skill-pins|ambient-writeback|writeback-contract)\b/gi;

const GBRAIN_COMMENT_RE = /<!(-{2,})(\s*gbrain\b[\s\S]*?)(-{2,})>/gi;

export function neutralizeExtractedMarkdownBody(rawBody: string): string {
  let body = rawBody.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  body = body.replace(GBRAIN_COMMENT_RE, (_m, open, inner, close) => {
    const safeInner = String(inner).replace(/gbrain:/gi, 'gbrain\\:');
    return `&lt;!${open}${safeInner}${close}&gt;`;
  });

  body = body.replace(RESERVED_GBRAIN_FENCE_RE, 'gbrain\\:$1');

  body = body.replace(/^([ \t]*)(---+|\.\.\.)([ \t]*(?:\n|$))/, '$1\\$2$3');

  return body;
}

export function hasActiveStructuredFence(markdown: string): boolean {
  GBRAIN_COMMENT_RE.lastIndex = 0;
  RESERVED_GBRAIN_FENCE_RE.lastIndex = 0;
  return GBRAIN_COMMENT_RE.test(markdown) || RESERVED_GBRAIN_FENCE_RE.test(markdown);
}
