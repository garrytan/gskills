import { readFileSync } from 'node:fs';
import { checkBytes as checkPrivacyBytes } from '../../../lib/privacy-check.mjs';
import { CATEGORIES as CONTENT_CATEGORIES, normalise as normalisePolicyText } from '../../../lib/content-policy.mjs';

const EXTRA_PUBLIC_RULES = [
  {
    kind: 'ip-address',
    re: /(?<![\w.])(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?![\w.])/g,
    ok: (m, line, index) =>
      /^(?:127\.|0\.0\.0\.0$|255\.255\.255\.255$|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/.test(m) ||
      /\bv(?:ersion)?\s*$/i.test(line.slice(Math.max(0, index - 9), index)),
  },
  {
    kind: 'private-host',
    re: /\b(?:tail[0-9a-f]{4,}\.ts\.net|[a-z0-9-]+\.(?!your-tailnet\.)[a-z0-9-]+\.ts\.net|(?!host\.docker\.|metadata\.google\.|example\.)[a-z0-9-]+\.(?:corp|intranet))\b/gi,
    ok: () => false,
  },
  {
    kind: 'internal-tracker-code',
    re: /\b(?:[A-Z]{3,4}-\d{1,6})\b/g,
    // Allow benchmark-synthetic domain/policy and standard technical prefixes (BOT-, RLY-, OBS-, LIB-, FMT-, POL-, DIR-, RET-, ESC-, UTF-, ISO-, RFC-, SHA-, HTTP-, ANSI-, MARC-, ISSN-)
    ok: (m) => /^(?:BOT|RLY|OBS|LIB|FMT|POL|DIR|RET|ESC|UTF|ISO|RFC|SHA|HTTP|ANSI|MARC|ISSN)-\d+$/i.test(m),
  },
];

const WHOLE_CONTENT_POLICY = CONTENT_CATEGORIES.map((category) => ({
  id: category.id,
  says: category.says,
  patterns: category.patterns.map((p) => new RegExp(p.source, p.flags.replace(/[gm]/g, '') + 'm')),
}));

/**
 * Clean-room public-privacy and content-policy scrub for text content.
 * Returns { ok, hits } where hits is empty (0 hits) on clean public text.
 */
export function scrubText(label, text) {
  const hits = [];
  const rawText = String(text ?? '');
  const privacyHits = checkPrivacyBytes(label, Buffer.from(rawText, 'utf8'));
  for (const h of privacyHits) {
    hits.push({ file: h.file ?? label, line: h.line, rule: `privacy/${h.kind}` });
  }

  if (rawText.includes('\0')) {
    const firstNulLine = rawText.slice(0, rawText.indexOf('\0')).split(/\r?\n/).length;
    hits.push({ file: label, line: firstNulLine, rule: 'public-firewall/nul-byte' });
  }

  const nulStripped = rawText.replace(/\0/g, '');
  const lines = nulStripped.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of EXTRA_PUBLIC_RULES) {
      rule.re.lastIndex = 0;
      let match;
      while ((match = rule.re.exec(line))) {
        if (!rule.ok(match[0], line, match.index)) {
          hits.push({ file: label, line: i + 1, rule: `public-firewall/${rule.kind}` });
          break;
        }
      }
    }
  }

  const normalised = normalisePolicyText(nulStripped);
  for (const cat of WHOLE_CONTENT_POLICY) {
    if (!cat.patterns.some((p) => p.test(normalised))) continue;
    const normLines = normalised.split(/\r?\n/);
    for (let i = 0; i < normLines.length; i++) {
      if (cat.patterns.some((p) => p.test(normLines[i]))) {
        hits.push({ file: label, line: i + 1, rule: `content-policy/${cat.id}` });
        break;
      }
    }
  }

  return { ok: hits.length === 0, hits };
}

/** Scrub an array of { path, text? } entries (reading from disk when text is omitted). */
export function scrubFiles(entries) {
  const allHits = [];
  for (const entry of entries) {
    const label = typeof entry === 'string' ? entry : entry.label || entry.path;
    const text = typeof entry === 'string'
      ? readFileSync(entry, 'utf8')
      : entry.text ?? readFileSync(entry.path, 'utf8');
    const res = scrubText(label, text);
    allHits.push(...res.hits);
  }
  return { ok: allHits.length === 0, hits: allHits };
}
