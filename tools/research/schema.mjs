import {
  ALLOWED_LICENSE_CLASSES,
  redactUrlForError,
  scanOutboundText,
  validateSourceLicense,
  validateSourceUrl,
} from './hygiene.mjs';

export const TIERS = Object.freeze(['full', 'pointer']);
export const VALID_CADENCE_DAYS = Object.freeze([90, 180]);

export const LIMITS = Object.freeze({
  full: Object.freeze({ maxLines: 250, maxBytes: 12 * 1024 }),
  pointer: Object.freeze({ maxLines: 30, maxBytes: 2 * 1024 }),
});

export const FULL_REQUIRED_HEADINGS = Object.freeze([
  '## Current State of the Art',
  '## Edge Cases & Failure Modes',
  '## Practical Reference & Guardrails',
  '## Verified Primary Sources',
]);

export const POINTER_REQUIRED_HEADINGS = Object.freeze([
  '## Verified Primary Sources',
]);

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoDate(value) {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false;
  const d = new Date(value + 'T00:00:00.000Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function diffIsoDays(fromIso, toIso) {
  const from = Date.parse(fromIso + 'T00:00:00.000Z');
  const to = Date.parse(toIso + 'T00:00:00.000Z');
  return Math.floor((to - from) / 86400000);
}

function unquoteYamlScalar(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s.startsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return { bad: true };
    }
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) return { bad: true };
    return s.slice(1, -1).replace(/''/g, "'");
  }
  const stripped = s.replace(/\s+#.*$/, '').trim();
  if (/^-?\d+$/.test(stripped)) return Number(stripped);
  return stripped;
}

function parseFlowObject(raw) {
  const inner = raw.trim();
  if (!inner.startsWith('{') || !inner.endsWith('}')) {
    return { error: 'malformed inline source object in sources' };
  }
  const body = inner.slice(1, -1).trim();
  if (!body) return { value: {} };
  const obj = {};
  const seen = new Set();
  let i = 0;
  const len = body.length;
  while (i < len) {
    while (i < len && (body[i] === ' ' || body[i] === ',')) i++;
    if (i >= len) break;
    const keyStart = i;
    while (i < len && /[A-Za-z0-9_-]/.test(body[i])) i++;
    const key = body.slice(keyStart, i).trim();
    if (!key) return { error: 'malformed inline source object in sources' };
    if (seen.has(key)) return { error: `duplicate key "${key}" in source entry` };
    while (i < len && body[i] === ' ') i++;
    if (body[i] !== ':') return { error: 'malformed inline source object in sources' };
    i++;
    while (i < len && body[i] === ' ') i++;
    let rawVal = '';
    if (body[i] === '"') {
      const start = i;
      i++;
      while (i < len) {
        if (body[i] === '\\') { i += 2; continue; }
        if (body[i] === '"') { i++; break; }
        i++;
      }
      rawVal = body.slice(start, i);
    } else if (body[i] === "'") {
      const start = i;
      i++;
      while (i < len) {
        if (body[i] === "'" && body[i + 1] === "'") { i += 2; continue; }
        if (body[i] === "'") { i++; break; }
        i++;
      }
      rawVal = body.slice(start, i);
    } else {
      const start = i;
      while (i < len && body[i] !== ',') i++;
      rawVal = body.slice(start, i).trim();
    }
    const parsed = unquoteYamlScalar(rawVal);
    if (typeof parsed === 'object' && parsed?.bad) {
      return { error: 'malformed inline source object in sources' };
    }
    seen.add(key);
    Object.defineProperty(obj, key, { value: parsed, enumerable: true, writable: true, configurable: true });
  }
  return { value: obj };
}

export function parseResearchFrontmatter(text) {
  if (typeof text !== 'string') {
    return { error: 'RESEARCH.md content must be a string', line: 1 };
  }
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) {
    return { error: 'RESEARCH.md must begin with a YAML frontmatter --- delimiter', line: 1 };
  }
  const lines = text.split(/\r?\n/);
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') {
      end = i;
      break;
    }
  }
  if (end < 0) {
    return { error: 'RESEARCH.md frontmatter is missing a closing --- delimiter', line: 1 };
  }

  const data = {};
  let i = 1;
  while (i < end) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith('#')) {
      i++;
      continue;
    }
    const m = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*))?$/.exec(line);
    if (!m) {
      return { error: 'invalid frontmatter syntax (expected top-level key: value pair)', line: i + 1 };
    }
    const key = m[1];
    const rest = (m[2] ?? '').trim();
    if (Object.hasOwn(data, key)) {
      return { error: `duplicate frontmatter key "${key}"`, line: i + 1 };
    }
    i++;

    if (key === 'sources') {
      if (rest === '[]') {
        data.sources = [];
        continue;
      }
      if (rest !== '') {
        return { error: 'sources must be a YAML list of source objects', line: i };
      }
      const items = [];
      while (i < end) {
        const cur = lines[i];
        if (!cur.trim() || cur.trimStart().startsWith('#')) { i++; continue; }
        if (/^[A-Za-z_]/.test(cur)) break;
        const itemMatch = /^\s+-\s*(.*)$/.exec(cur);
        if (!itemMatch) {
          return { error: 'malformed entry under sources', line: i + 1 };
        }
        const tail = itemMatch[1].trim();
        i++;
        if (tail.startsWith('{')) {
          const flow = parseFlowObject(tail);
          if (flow.error) return { error: flow.error, line: i };
          items.push(flow.value);
          continue;
        }
        const entry = {};
        const seenKeys = new Set();
        if (tail) {
          const kv = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(tail);
          if (!kv) return { error: 'source item must be a key: value mapping', line: i };
          const val = unquoteYamlScalar(kv[2]);
          if (typeof val === 'object' && val?.bad) return { error: 'broken quoting in source entry', line: i };
          seenKeys.add(kv[1]);
          Object.defineProperty(entry, kv[1], { value: val, enumerable: true, writable: true, configurable: true });
        }
        while (i < end) {
          const sub = lines[i];
          if (!sub.trim() || sub.trimStart().startsWith('#')) { i++; continue; }
          if (/^[A-Za-z_]/.test(sub) || /^\s+-\s/.test(sub)) break;
          const skv = /^\s+([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(sub);
          if (!skv) return { error: 'invalid property inside source entry', line: i + 1 };
          if (seenKeys.has(skv[1])) {
            return { error: `duplicate key "${skv[1]}" in source entry`, line: i + 1 };
          }
          const sval = unquoteYamlScalar(skv[2]);
          if (typeof sval === 'object' && sval?.bad) return { error: 'broken quoting in source property', line: i + 1 };
          seenKeys.add(skv[1]);
          Object.defineProperty(entry, skv[1], { value: sval, enumerable: true, writable: true, configurable: true });
          i++;
        }
        items.push(entry);
      }
      data.sources = items;
      continue;
    }

    if (rest === '') {
      data[key] = '';
      continue;
    }
    const parsed = unquoteYamlScalar(rest);
    if (typeof parsed === 'object' && parsed?.bad) {
      return { error: `broken quoting for frontmatter key "${key}"`, line: i };
    }
    data[key] = parsed;
  }

  const body = lines.slice(end + 1).join('\n');
  return { data, body, endLine: end + 1 };
}

export function extractEdgeCases(body) {
  const lines = String(body ?? '').split(/\r?\n/);
  const headingIdx = lines.findIndex((l) => l.trim() === '## Edge Cases & Failure Modes');
  if (headingIdx < 0) return [];
  const section = [];
  for (let i = headingIdx + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) break;
    section.push({ line: i + 1, text: lines[i] });
  }
  const cases = [];
  // Handles titles that contain nested parentheses such as "Timeouts (HTTP 504)" or "Calling foo() twice".
  const ecWithTitle = /^(?:[-*]|\d+\.|###)\s*(?:\*\*)?(EC-(\d+))(?:\*\*)?\s+\((.+?)\)(?:\*\*)?\s*[:\-—]\s*(?:\*\*)?\s*(.+)$/;
  const ecPlain = /^(?:[-*]|\d+\.|###)\s*(?:\*\*)?(EC-(\d+))(?:\*\*)?\s*[:\-—]\s*(?:\*\*)?\s*(.+)$/;
  for (const row of section) {
    const trimmed = row.text.trim();
    let id;
    let num;
    let rawTitle = '';
    let rest;
    const mTitled = ecWithTitle.exec(trimmed);
    if (mTitled) {
      id = mTitled[1];
      num = Number(mTitled[2]);
      rawTitle = mTitled[3].trim();
      rest = mTitled[4].replace(/^\*\*\s*/, '').trim();
    } else {
      const mPlain = ecPlain.exec(trimmed);
      if (!mPlain) continue;
      id = mPlain[1];
      num = Number(mPlain[2]);
      rest = mPlain[3].replace(/^\*\*\s*/, '').trim();
    }
    let title = rawTitle;
    let summary = rest;
    if (!title) {
      const split = /^\*\*([^*]+)\*\*\s*[:\-—]?\s*(.*)$/.exec(rest);
      if (split) {
        title = split[1].trim();
        summary = split[2].trim() || title;
      } else {
        title = rest.split(/[.!?]/)[0].trim().slice(0, 72);
      }
    }
    cases.push({ id, num, title, summary, line: row.line });
  }
  return cases;
}

function extractUrlsFromSourceSection(body) {
  const bodyLines = String(body ?? '').split(/\r?\n/);
  const srcStart = bodyLines.findIndex((l) => l.trim() === '## Verified Primary Sources');
  if (srcStart < 0) return new Set();
  const collected = [];
  for (let i = srcStart + 1; i < bodyLines.length; i++) {
    if (/^##\s+/.test(bodyLines[i])) break;
    collected.push(bodyLines[i]);
  }
  const text = collected.join('\n');
  const urls = new Set();
  for (const m of text.matchAll(/\]\(\s*<?(https?:\/\/(?:[^\s()<>]|\([^\s()<>]*\))+)>?\s*\)/g)) {
    urls.add(m[1]);
  }
  for (const m of text.matchAll(/(?:^|\s)<(https?:\/\/[^\s>]+)>/gm)) {
    urls.add(m[1]);
  }
  for (const m of text.matchAll(/(?:^|\s)(https?:\/\/[^\s)"'<>\]]+)/gm)) {
    urls.add(m[1].replace(/[.,;:]+$/, ''));
  }
  return urls;
}

export function validateResearchDoc(text, { expectedSkill = null, nowDate = null } = {}) {
  const errors = [];
  const push = (code, message, fix) => errors.push({ code, message, fix });

  const normalized = String(text ?? '');
  const lines = normalized.split(/\r?\n/);
  const lineCount = normalized.endsWith('\n') ? lines.length - 1 : lines.length;
  const byteCount = Buffer.byteLength(normalized, 'utf8');

  const parsed = parseResearchFrontmatter(normalized);
  if (parsed.error) {
    push(
      'GSKILLS_RESEARCH_SCHEMA_INVALID',
      `Frontmatter error at line ${parsed.line}: ${parsed.error}`,
      'Ensure RESEARCH.md starts and closes with --- YAML frontmatter.',
    );
    return { ok: false, errors, frontmatter: null, body: '', edgeCases: [], stats: { lines: lineCount, bytes: byteCount } };
  }

  const fm = parsed.data;
  const body = parsed.body;

  if (typeof fm.skill !== 'string' || !SLUG_RE.test(fm.skill)) {
    push('GSKILLS_RESEARCH_SCHEMA_INVALID', 'frontmatter.skill must be a lowercase kebab-case slug', 'Set skill: <slug> matching the skill directory name.');
  } else if (expectedSkill && fm.skill !== expectedSkill) {
    push('GSKILLS_RESEARCH_SCHEMA_INVALID', `frontmatter.skill "${fm.skill}" does not match directory "${expectedSkill}"`, `Set skill: ${expectedSkill}.`);
  }

  const tier = fm.tier;
  if (!TIERS.includes(tier)) {
    push('GSKILLS_RESEARCH_INVALID_TIER', 'frontmatter.tier must be "full" or "pointer"', 'Set tier: full or tier: pointer.');
  }

  const lastResearchedStr = String(fm.last_researched ?? '');
  if (!isValidIsoDate(lastResearchedStr)) {
    push('GSKILLS_RESEARCH_SCHEMA_INVALID', 'frontmatter.last_researched must be a valid YYYY-MM-DD date', 'Set last_researched: YYYY-MM-DD.');
  } else if (nowDate && isValidIsoDate(nowDate) && diffIsoDays(lastResearchedStr, nowDate) < 0) {
    push(
      'GSKILLS_RESEARCH_SCHEMA_INVALID',
      `frontmatter.last_researched (${lastResearchedStr}) is in the future relative to ${nowDate}`,
      `Set last_researched to a real verification date <= ${nowDate}.`,
    );
  }

  const cadence = Number(fm.refresh_cadence_days);
  if (!VALID_CADENCE_DAYS.includes(cadence)) {
    push('GSKILLS_RESEARCH_INVALID_CADENCE', 'frontmatter.refresh_cadence_days must be 90 or 180', 'Set refresh_cadence_days: 90 or 180.');
  }

  if (typeof fm.research_scope !== 'string' || !fm.research_scope.trim()) {
    push('GSKILLS_RESEARCH_SCHEMA_INVALID', 'frontmatter.research_scope must be a non-empty string', 'Add a concise one-line research_scope.');
  } else if (fm.research_scope.trim().length > 240) {
    push('GSKILLS_RESEARCH_SCHEMA_INVALID', 'frontmatter.research_scope exceeds 240 characters', 'Shorten research_scope to one concise sentence.');
  }

  if (!Array.isArray(fm.sources) || fm.sources.length === 0) {
    push('GSKILLS_RESEARCH_NO_SOURCES', 'frontmatter.sources must be a non-empty list of verified primary sources', 'Add at least one verified primary source entry.');
  } else {
    fm.sources.forEach((src, idx) => {
      const label = `sources[${idx}]`;
      const rawUrlStr = typeof src?.url === 'string' ? src.url : '';
      if (rawUrlStr && rawUrlStr !== rawUrlStr.trim()) {
        push('GSKILLS_RESEARCH_URL_INVALID', `${label}.url must not have leading or trailing whitespace`, 'Trim surrounding whitespace from the source URL.');
      }
      const urlRes = validateSourceUrl(src?.url);
      if (!urlRes.ok) {
        push('GSKILLS_RESEARCH_URL_INVALID', `${label}.url (${redactUrlForError(src?.url)}) is invalid: ${urlRes.reason}`, 'Replace with a clean public http(s) URL.');
      }
      if (typeof src?.title !== 'string' || !src.title.trim()) {
        push('GSKILLS_RESEARCH_SCHEMA_INVALID', `${label}.title must be a non-empty string`, 'Add a descriptive title for the source.');
      }
      const checkedStr = String(src?.checked_at ?? '');
      const allowUnverified = tier === 'pointer' && checkedStr === 'unverified';
      if (!allowUnverified && !isValidIsoDate(checkedStr)) {
        push('GSKILLS_RESEARCH_SCHEMA_INVALID', `${label}.checked_at must be a valid YYYY-MM-DD date${tier === 'pointer' ? ' (or "unverified" for offline pointer cards)' : ''}`, 'Set checked_at: YYYY-MM-DD after live URL verification.');
      } else if (isValidIsoDate(checkedStr) && nowDate && isValidIsoDate(nowDate) && diffIsoDays(checkedStr, nowDate) < 0) {
        push(
          'GSKILLS_RESEARCH_SCHEMA_INVALID',
          `${label}.checked_at (${checkedStr}) is in the future relative to ${nowDate}`,
          `Set ${label}.checked_at to a verified date <= ${nowDate}.`,
        );
      }
      const licRes = validateSourceLicense(src);
      if (!licRes.ok) {
        push(
          'GSKILLS_RESEARCH_LICENSE_REJECTED',
          `${label} rejected (${licRes.reason}): ${licRes.detail}`,
          `Use only allowlisted license_class (${ALLOWED_LICENSE_CLASSES.join(', ')}) and permissive SPDX IDs.`,
        );
      }
    });
  }

  if (TIERS.includes(tier)) {
    const cap = LIMITS[tier];
    if (lineCount > cap.maxLines) {
      push(
        'GSKILLS_RESEARCH_CAP_EXCEEDED',
        `RESEARCH.md (${tier}) has ${lineCount} lines, exceeding the ${cap.maxLines}-line cap`,
        `Reduce RESEARCH.md to <= ${cap.maxLines} lines.`,
      );
    }
    if (byteCount > cap.maxBytes) {
      push(
        'GSKILLS_RESEARCH_CAP_EXCEEDED',
        `RESEARCH.md (${tier}) is ${byteCount} bytes, exceeding the ${cap.maxBytes}-byte cap`,
        `Reduce RESEARCH.md to <= ${cap.maxBytes} bytes.`,
      );
    }
  }

  const h2Headings = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('## '));

  let edgeCases = [];
  if (tier === 'full') {
    let lastPos = -1;
    for (const req of FULL_REQUIRED_HEADINGS) {
      const pos = h2Headings.indexOf(req);
      if (pos < 0) {
        push('GSKILLS_RESEARCH_SCHEMA_INVALID', `Missing required heading: ${req}`, `Add the ${req} section.`);
      } else if (pos < lastPos) {
        push('GSKILLS_RESEARCH_SCHEMA_INVALID', `Heading out of canonical order: ${req}`, `Order sections as: ${FULL_REQUIRED_HEADINGS.join(' -> ')}.`);
      } else {
        lastPos = pos;
      }
    }
    edgeCases = extractEdgeCases(body);
    if (edgeCases.length === 0) {
      push(
        'GSKILLS_RESEARCH_SCHEMA_INVALID',
        'Full RESEARCH.md must include at least one numbered edge case (EC-1..EC-N) under ## Edge Cases & Failure Modes',
        'Add numbered edge cases such as "- **EC-1 (Short label):** description".',
      );
    } else {
      const seen = new Set();
      for (let i = 0; i < edgeCases.length; i++) {
        const expectedNum = i + 1;
        if (seen.has(edgeCases[i].id)) {
          push('GSKILLS_RESEARCH_SCHEMA_INVALID', `Duplicate edge case ID ${edgeCases[i].id}`, 'Number edge cases uniquely from EC-1..EC-N.');
        }
        seen.add(edgeCases[i].id);
        if (edgeCases[i].num !== expectedNum) {
          push(
            'GSKILLS_RESEARCH_SCHEMA_INVALID',
            `Edge case IDs must be sequential starting at EC-1 (expected EC-${expectedNum}, found ${edgeCases[i].id})`,
            'Renumber edge cases sequentially as EC-1, EC-2, ...',
          );
        }
      }
    }
  } else if (tier === 'pointer') {
    for (const req of POINTER_REQUIRED_HEADINGS) {
      if (!h2Headings.includes(req)) {
        push('GSKILLS_RESEARCH_SCHEMA_INVALID', `Pointer card missing required heading: ${req}`, `Add ${req}.`);
      }
    }
    if (h2Headings.includes('## Current State of the Art') || h2Headings.includes('## Edge Cases & Failure Modes')) {
      push(
        'GSKILLS_RESEARCH_SCHEMA_INVALID',
        'Pointer cards must contain official-spec/contract links only without synthetic prose sections',
        'Remove synthetic prose sections or switch tier to full.',
      );
    }
  }

  if (Array.isArray(fm.sources) && fm.sources.length > 0) {
    const listedUrls = extractUrlsFromSourceSection(body);
    const declaredUrls = new Set();
    for (const src of fm.sources) {
      const u = typeof src?.url === 'string' ? src.url.trim() : '';
      if (!u) continue;
      declaredUrls.add(u);
      if (!listedUrls.has(u)) {
        push(
          'GSKILLS_RESEARCH_SCHEMA_INVALID',
          `Source URL (${redactUrlForError(u)}) in frontmatter is missing as an exact link in ## Verified Primary Sources`,
          'List every frontmatter source URL verbatim in ## Verified Primary Sources.',
        );
      }
    }
    for (const bodyUrl of listedUrls) {
      if (!declaredUrls.has(bodyUrl)) {
        push(
          'GSKILLS_RESEARCH_SCHEMA_INVALID',
          `Source URL (${redactUrlForError(bodyUrl)}) in ## Verified Primary Sources is not declared in frontmatter.sources`,
          'Declare every published link in frontmatter.sources with checked_at and license_class, or remove undeclared links.',
        );
      }
    }
  }

  const hygiene = scanOutboundText(normalized);
  if (!hygiene.ok) {
    const kinds = [...new Set(hygiene.findings.map((f) => f.kind))].join(', ');
    push(
      'GSKILLS_RESEARCH_SECRET_REFUSED',
      `RESEARCH.md contains sensitive or restricted data (${kinds})`,
      'Remove credentials, private contact info, private hosts, or sealed markers.',
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    frontmatter: fm,
    body,
    edgeCases,
    stats: { lines: lineCount, bytes: byteCount },
  };
}

function yamlQuote(s) {
  return JSON.stringify(String(s ?? '').replace(/[\r\n]+/g, ' ').trim());
}

export function renderResearchDoc({
  skill,
  tier,
  lastResearched,
  cadenceDays,
  scope,
  sources,
  stateOfTheArt = [],
  edgeCases = [],
  guardrails = [],
}) {
  const fmLines = [
    '---',
    `skill: ${skill}`,
    `tier: ${tier}`,
    `last_researched: ${lastResearched}`,
    `refresh_cadence_days: ${cadenceDays}`,
    `research_scope: ${yamlQuote(scope)}`,
    'sources:',
  ];

  if (tier === 'pointer') {
    for (const s of sources) {
      const parts = [
        `url: ${yamlQuote(s.url)}`,
        `title: ${yamlQuote(s.title)}`,
        `checked_at: ${yamlQuote(s.checked_at)}`,
        `license_class: ${yamlQuote(s.license_class)}`,
      ];
      if (s.spdx) parts.push(`spdx: ${yamlQuote(s.spdx)}`);
      fmLines.push(`  - { ${parts.join(', ')} }`);
    }
    fmLines.push('---', '');
    const bodyLines = [
      `# ${skill} — Official References`,
      '',
      '## Verified Primary Sources',
      '',
      ...sources.map((s) => {
        const statusText = s.checked_at === 'unverified' ? 'unverified offline' : `checked ${s.checked_at}`;
        return `- [${s.title}](${s.url}) (${s.license_class}, ${statusText})`;
      }),
      '',
    ];
    return [...fmLines, ...bodyLines].join('\n');
  }

  for (const s of sources) {
    fmLines.push(`  - url: ${yamlQuote(s.url)}`);
    fmLines.push(`    title: ${yamlQuote(s.title)}`);
    fmLines.push(`    checked_at: ${s.checked_at}`);
    fmLines.push(`    license_class: ${s.license_class}`);
    if (s.spdx) fmLines.push(`    spdx: ${s.spdx}`);
  }
  fmLines.push('---', '');

  const sotaLines = stateOfTheArt.length
    ? stateOfTheArt.map((item) => `- ${item}`)
    : ['- Primary documentation verified on the date above; see Verified Primary Sources for canonical specifications.'];

  const ecLines = edgeCases.map(
    (ec, idx) => `- **EC-${idx + 1} (${ec.title}):** ${ec.summary}`,
  );

  const guardrailLines = guardrails.length
    ? guardrails.map((g) => `- ${g}`)
    : ['- Consult the linked primary specifications before changing flags, defaults, or schema contracts.'];

  const sourceLines = sources.map((s) => {
    const spdxTag = s.spdx ? `, ${s.spdx}` : '';
    return `- [${s.title}](${s.url}) — ${s.license_class}${spdxTag}, verified ${s.checked_at}`;
  });

  const bodyLines = [
    `# ${skill} — Research Notes`,
    '',
    '## Current State of the Art',
    '',
    ...sotaLines,
    '',
    '## Edge Cases & Failure Modes',
    '',
    ...ecLines,
    '',
    '## Practical Reference & Guardrails',
    '',
    ...guardrailLines,
    '',
    '## Verified Primary Sources',
    '',
    ...sourceLines,
    '',
  ];

  return [...fmLines, ...bodyLines].join('\n');
}
