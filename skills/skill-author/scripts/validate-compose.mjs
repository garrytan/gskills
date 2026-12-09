#!/usr/bin/env node
// Deterministic offline validator for composable skills (composes:).
// Zero third-party dependencies; runs on Node.js 20.11+ or Bun 1.4+.
// Dynamically loads canonical lib/compose-check.mjs when inside a gskills repo
// or install, and falls back honestly with canonical_engine: "unavailable"
// when executed outside a gskills installation.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_FILE);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const QUALIFIED_SLUG_RE = /^(?:[a-z0-9][a-z0-9._-]{0,63}:)?[a-z0-9]+(?:-[a-z0-9]+)*$/;
const OPEN_NOFOLLOW = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
const SYSTEM_ROOT_SYMLINKS = new Set(['/tmp', '/var', '/etc']);
const TRANSITIVE_REQUIRED_CODES = new Set([
  'composes/dangling',
  'composes/deprecated',
  'composes/section-missing',
  'composes/audience-closure',
  'composes/trust-boundary',
  'composes/schema',
  'composes/duplicate',
]);

const USAGE = [
  'Usage:',
  '  node validate-compose.mjs <skill-or-skills-dir> [options]',
  '',
  'Options:',
  '  --skills-root <dir>     Additional root folder of sibling/target skills',
  '  --sets <file>           Path to sets.json for set-closure validation',
  '  --brain-modes <file>    Path to brain-modes.json for brain-mode closure validation',
  '  --strict-alias          Treat deprecated uses: frontmatter key as an error',
  '  --no-canonical          Force portable fallback mode (for offline testing)',
  '  --json                  Emit structured JSON output',
  '  --help, -h              Show this usage text',
].join('\n');

function isAllowedOsSystemSymlink(cur) {
  if (SYSTEM_ROOT_SYMLINKS.has(cur)) {
    try {
      if (fs.realpathSync(cur) === '/private' + cur) return true;
    } catch {}
  }
  try {
    const tmpAbs = path.resolve(os.tmpdir());
    if (tmpAbs === cur || tmpAbs.startsWith(cur + path.sep)) {
      const tmpReal = fs.realpathSync(tmpAbs);
      const curReal = fs.realpathSync(cur);
      if (tmpReal === curReal || tmpReal.startsWith(curReal + path.sep)) return true;
    }
  } catch {}
  return false;
}

function hasSymlinkComponent(targetPath) {
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  const rel = path.relative(root, resolved);
  if (!rel) return null;
  let cur = root;
  for (const part of rel.split(path.sep)) {
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isSymbolicLink() && !isAllowedOsSystemSymlink(cur)) return cur;
  }
  return null;
}

function readRegularFileBounded(filePath, maxBytes = MAX_FILE_BYTES) {
  let fd;
  try {
    fd = fs.openSync(filePath, OPEN_NOFOLLOW);
  } catch (err) {
    return { ok: false, error: 'Cannot open regular file: ' + filePath + ' (' + (err?.code || err?.message || 'error') + ')' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, error: 'Path is not a regular file: ' + filePath };
    if (st.size > maxBytes) return { ok: false, error: 'File exceeds ' + maxBytes + '-byte cap: ' + filePath };
    const buf = Buffer.allocUnsafe(Math.min(65536, Math.max(1, maxBytes + 1)));
    const chunks = [];
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, error: 'File exceeded ' + maxBytes + '-byte cap while reading: ' + filePath };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { ok: true, text: Buffer.concat(chunks, total).toString('utf8') };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function sanitizeTraceText(text) {
  return String(text ?? '')
    .replace(/(?:sk|ghp|gho|github_pat|xoxb|xoxp|AKIA)[A-Za-z0-9_-]{8,}/g, '[REDACTED_TOKEN]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]');
}

function writeInternalErrorTrace(err) {
  const dirs = [
    path.join(os.homedir(), '.gskills', 'logs'),
    os.tmpdir(),
  ];
  const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex');
  const body = sanitizeTraceText(
    'skill-author validate-compose internal error\n' +
    'timestamp: ' + new Date().toISOString() + '\n' +
    'message: ' + (err?.message || String(err)) + '\n' +
    'stack:\n' + (err?.stack || '') + '\n',
  );
  for (const dir of dirs) {
    try {
      const sym = hasSymlinkComponent(dir);
      if (sym) continue;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tracePath = path.join(dir, 'skill-author-trace-' + stamp + '.log');
      fs.writeFileSync(tracePath, body, { mode: 0o600, flag: 'wx' });
      return tracePath;
    } catch {}
  }
  return null;
}

function isVerifiedGskillsRoot(appRoot) {
  // Only trust a canonical lib/compose-check.mjs inside a real gskills repo or
  // installed application root (never an arbitrary sibling lib/ in a shared skills dir).
  if (hasSymlinkComponent(appRoot)) return false;
  const pkgPath = path.join(appRoot, 'package.json');
  const pkgSt = fs.lstatSync(pkgPath, { throwIfNoEntry: false });
  if (pkgSt?.isFile() && !pkgSt.isSymbolicLink()) {
    const pkgRead = readRegularFileBounded(pkgPath, 128 * 1024);
    if (pkgRead.ok) {
      try {
        const parsed = JSON.parse(pkgRead.text);
        if (parsed?.name === 'gskills' || parsed?.name === '@garrytan/gskills') return true;
      } catch {}
    }
  }
  const setsPath = path.join(appRoot, 'sets.json');
  const mainPath = path.join(appRoot, 'lib', 'install', 'main.mjs');
  const setsSt = fs.lstatSync(setsPath, { throwIfNoEntry: false });
  const mainSt = fs.lstatSync(mainPath, { throwIfNoEntry: false });
  return Boolean(setsSt?.isFile() && !setsSt.isSymbolicLink() && mainSt?.isFile() && !mainSt.isSymbolicLink());
}

async function loadCanonicalEngine(forceUnavailable = false) {
  if (forceUnavailable) return null;
  const appRoot = path.resolve(SCRIPT_DIR, '..', '..', '..');
  if (!isVerifiedGskillsRoot(appRoot)) return null;
  const candidate = path.join(appRoot, 'lib', 'compose-check.mjs');
  if (hasSymlinkComponent(candidate)) return null;
  const st = fs.lstatSync(candidate, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  try {
    const mod = await import(pathToFileURL(candidate).href);
    if (typeof mod.validateComposeGraph === 'function' && typeof mod.loadSkillsFromDirs === 'function') {
      return mod;
    }
  } catch {}
  return null;
}

function stripYamlInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\' && inDouble) { esc = true; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function unquoteYamlScalar(raw) {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) || (s.startsWith("'") && s.endsWith("'") && s.length >= 2)) {
    return s.slice(1, -1);
  }
  return s;
}

function splitYamlFlowItems(inner) {
  const items = [];
  let cur = '';
  let depthBracket = 0;
  let depthBrace = 0;
  let inSingle = false;
  let inDouble = false;
  let esc = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === '\\' && inDouble) { cur += ch; esc = true; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; cur += ch; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; cur += ch; continue; }
    if (!inSingle && !inDouble) {
      if (ch === '[') depthBracket++;
      else if (ch === ']') depthBracket--;
      else if (ch === '{') depthBrace++;
      else if (ch === '}') depthBrace--;
      else if (ch === ',' && depthBracket === 0 && depthBrace === 0) {
        items.push(cur.trim());
        cur = '';
        continue;
      }
      if (depthBracket < 0 || depthBrace < 0) return { ok: false, error: 'unbalanced brackets in flow sequence' };
    }
    cur += ch;
  }
  if (inSingle || inDouble || depthBracket !== 0 || depthBrace !== 0) {
    return { ok: false, error: 'unclosed quote or bracket in flow sequence' };
  }
  if (cur.trim().length > 0) items.push(cur.trim());
  return { ok: true, items };
}

function parseInlineFlowSections(raw) {
  const s = stripYamlInlineComment(raw);
  if (!s.startsWith('[') || !s.endsWith(']')) {
    return { ok: false, error: 'inline sections must be a YAML flow list like ["§1", "§2"]' };
  }
  const inner = s.slice(1, -1).trim();
  if (!inner) return { ok: true, items: [] };
  const split = splitYamlFlowItems(inner);
  if (!split.ok) return split;
  const out = [];
  for (const part of split.items) {
    const v = unquoteYamlScalar(part);
    if (!v) return { ok: false, error: 'empty section entry in inline sections list' };
    out.push(v);
  }
  return { ok: true, items: out };
}

function parseInlineFlowComposes(raw, keyName) {
  const s = stripYamlInlineComment(raw);
  if (!s.startsWith('[') || !s.endsWith(']')) {
    return { ok: false, entries: [], error: keyName + ': must be a YAML list of dependency entries (invalid inline value ' + JSON.stringify(s) + ')' };
  }
  const inner = s.slice(1, -1).trim();
  if (!inner) return { ok: true, entries: [], error: null };
  const split = splitYamlFlowItems(inner);
  if (!split.ok) return { ok: false, entries: [], error: keyName + ': ' + split.error };
  const entries = [];
  for (const item of split.items) {
    if (!item) return { ok: false, entries: [], error: keyName + ': empty entry in flow list' };
    if (item.startsWith('{') && item.endsWith('}')) {
      const mSplit = splitYamlFlowItems(item.slice(1, -1).trim());
      if (!mSplit.ok) return { ok: false, entries: [], error: keyName + ': invalid inline mapping (' + mSplit.error + ')' };
      const obj = { skill: '', mode: 'required', sections: [] };
      for (const pair of mSplit.items) {
        const ci = pair.indexOf(':');
        if (ci <= 0) return { ok: false, entries: [], error: keyName + ': invalid key/value pair ' + JSON.stringify(pair) + ' in inline mapping' };
        const pk = pair.slice(0, ci).trim();
        const pv = pair.slice(ci + 1).trim();
        if (pk === 'skill') obj.skill = unquoteYamlScalar(pv);
        else if (pk === 'mode') obj.mode = unquoteYamlScalar(pv);
        else if (pk === 'role') obj.role = unquoteYamlScalar(pv);
        else if (pk === 'sections') {
          const sec = parseInlineFlowSections(pv);
          if (!sec.ok) return { ok: false, entries: [], error: keyName + ': ' + sec.error };
          obj.sections = sec.items;
        }
      }
      if (!obj.skill) return { ok: false, entries: [], error: keyName + ': inline object entry is missing required "skill" field' };
      entries.push(obj);
    } else if (item.startsWith('[') || item.startsWith('{')) {
      return { ok: false, entries: [], error: keyName + ': unsupported nested value ' + JSON.stringify(item) };
    } else {
      entries.push({ skill: unquoteYamlScalar(item), mode: 'required', sections: [] });
    }
  }
  return { ok: true, entries, error: null };
}

function parsePortableYamlList(text) {
  const clean = text.startsWith('\ufeff') ? text.slice(1) : text;
  if (!clean.startsWith('---\n') && !clean.startsWith('---\r\n')) {
    return { hasFrontmatter: false, name: null, hasComposes: false, hasUses: false, entries: [], schemaErrors: [], body: clean, headings: [] };
  }
  const lines = clean.replace(/\r\n/g, '\n').split('\n');
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') { end = i; break; }
  }
  if (end < 0) {
    return { hasFrontmatter: false, name: null, hasComposes: false, hasUses: false, entries: [], schemaErrors: [], body: '', headings: [], error: 'unclosed frontmatter fence' };
  }
  const fmLines = lines.slice(1, end);
  let name = null;
  let hasComposes = false;
  let hasUses = false;
  const entries = [];
  const schemaErrors = [];
  let inComposes = false;
  let curObj = null;
  let inSections = false;
  let sectionsKeyIndent = -1;

  for (const line of fmLines) {
    const topKey = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (topKey) {
      if (curObj) { entries.push(curObj); curObj = null; }
      inSections = false;
      sectionsKeyIndent = -1;
      const [, k, v] = topKey;
      const valClean = stripYamlInlineComment(v);
      if (k === 'name') name = unquoteYamlScalar(valClean);
      if (k === 'composes' || k === 'uses') {
        if (k === 'composes') hasComposes = true;
        if (k === 'uses') hasUses = true;
        if (valClean.length > 0) {
          const parsedInline = parseInlineFlowComposes(valClean, k);
          if (!parsedInline.ok) {
            schemaErrors.push(parsedInline.error);
          } else {
            entries.push(...parsedInline.entries);
          }
          inComposes = false;
        } else {
          inComposes = true;
        }
      } else {
        inComposes = false;
      }
      continue;
    }
    if (!inComposes) continue;
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
    const itemSkill = /^(\s*)-\s+skill:\s*(.+)$/.exec(line);
    if (itemSkill) {
      if (curObj) entries.push(curObj);
      inSections = false;
      sectionsKeyIndent = -1;
      curObj = { skill: unquoteYamlScalar(stripYamlInlineComment(itemSkill[2])), mode: 'required', sections: [] };
      continue;
    }
    const bareItem = /^(\s*)-\s+([^:\s][^\n]*)$/.exec(line);
    if (bareItem) {
      const indent = bareItem[1].length;
      const val = unquoteYamlScalar(stripYamlInlineComment(bareItem[2]));
      if (inSections && curObj && indent >= sectionsKeyIndent) {
        curObj.sections.push(val);
      } else {
        if (curObj) { entries.push(curObj); curObj = null; }
        inSections = false;
        sectionsKeyIndent = -1;
        entries.push({ skill: val, mode: 'required', sections: [] });
      }
      continue;
    }
    if (curObj) {
      const subKey = /^(\s+)(mode|role|sections):\s*(.*)$/.exec(line);
      if (subKey) {
        const [, indentStr, sk, sv] = subKey;
        const svClean = stripYamlInlineComment(sv);
        if (sk === 'mode') { curObj.mode = unquoteYamlScalar(svClean); inSections = false; sectionsKeyIndent = -1; }
        else if (sk === 'role') { curObj.role = unquoteYamlScalar(svClean); inSections = false; sectionsKeyIndent = -1; }
        else if (sk === 'sections') {
          if (svClean.length > 0) {
            const sec = parseInlineFlowSections(svClean);
            if (!sec.ok) schemaErrors.push('sections: ' + sec.error);
            else curObj.sections.push(...sec.items);
            inSections = false;
            sectionsKeyIndent = -1;
          } else {
            inSections = true;
            sectionsKeyIndent = indentStr.length;
          }
        }
      }
    }
  }
  if (curObj) entries.push(curObj);
  const body = lines.slice(end + 1).join('\n');
  const headings = [];
  let inFence = false;
  for (const l of body.split('\n')) {
    if (/^ {0,3}(?:`{3,}|~{3,})/.test(l)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const hm = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(l);
    if (hm) headings.push(hm[1].trim());
  }
  return { hasFrontmatter: true, name, hasComposes, hasUses, entries, schemaErrors, body, headings };
}

function runPortableValidation(targetRecords, allRecords, { aliasMode = 'warn' } = {}) {
  const bySlug = new Map(allRecords.map((r) => [r.slug, { ...r, meta: parsePortableYamlList(r.text) }]));
  const findings = [];
  for (const rec of targetRecords) {
    const node = bySlug.get(rec.slug);
    const m = node.meta;
    if (m.error) {
      findings.push({ code: 'composes/schema', severity: 'error', path: rec.path, line: 1, skill: rec.slug, message: m.error, fix: 'Fix YAML frontmatter fence in ' + rec.path });
      continue;
    }
    for (const se of m.schemaErrors ?? []) {
      findings.push({ code: 'composes/schema', severity: 'error', path: rec.path, line: 1, skill: rec.slug, message: se, fix: 'Declare composes: as a valid YAML list of skill slugs or { skill, mode, sections } entries in ' + rec.path });
    }
    if (m.hasUses) {
      findings.push({
        code: 'composes/alias-uses',
        severity: aliasMode === 'error' ? 'error' : 'warning',
        path: rec.path,
        line: 1,
        skill: rec.slug,
        message: 'deprecated frontmatter key "uses:" used instead of canonical "composes:"',
        fix: 'rename uses: to composes:',
      });
    }
    const seen = new Set();
    for (const e of m.entries) {
      if (!QUALIFIED_SLUG_RE.test(e.skill)) {
        findings.push({ code: 'composes/schema', severity: 'error', path: rec.path, line: 1, skill: rec.slug, message: 'invalid skill slug "' + e.skill + '"', fix: 'use lowercase kebab-case slug in composes:' });
        continue;
      }
      if (e.mode !== 'required' && e.mode !== 'optional') {
        findings.push({ code: 'composes/schema', severity: 'error', path: rec.path, line: 1, skill: rec.slug, message: 'invalid mode "' + e.mode + '"', fix: 'use mode: required or mode: optional' });
      }
      if (seen.has(e.skill)) {
        findings.push({ code: 'composes/duplicate', severity: 'error', path: rec.path, line: 1, skill: rec.slug, child: e.skill, message: 'duplicate target "' + e.skill + '" in composes:', fix: 'remove duplicate entry' });
        continue;
      }
      seen.add(e.skill);
      const bare = e.skill.startsWith('gsk:') ? e.skill.slice(4) : e.skill;
      if (bare === rec.slug) {
        findings.push({ code: 'composes/cycle', severity: 'error', path: rec.path, line: 1, skill: rec.slug, child: bare, message: 'self-dependency cycle detected: ' + rec.slug + ' -> ' + bare, fix: 'remove self-reference from composes:' });
        continue;
      }
      const target = bySlug.get(e.skill) ?? bySlug.get(bare);
      if (!target) {
        findings.push({ code: 'composes/dangling', severity: 'error', path: rec.path, line: 1, skill: rec.slug, child: e.skill, message: 'composed target "' + e.skill + '" does not exist', fix: 'create or install "' + e.skill + '" or pass --skills-root' });
        continue;
      }
      if (Array.isArray(e.sections) && e.sections.length > 0) {
        const heads = target.meta.headings ?? [];
        const cleanHeading = (s) => String(s).replace(/[`*_~]/g, '').trim();
        const escapeRe = (s) => s.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
        const matchesAnchor = (heading, anchor) => {
          const h = cleanHeading(heading);
          const a = cleanHeading(anchor);
          if (!a) return false;
          if (h.toLowerCase() === a.toLowerCase()) return true;
          const symMatch = /^§\s*(\d+(?:\.\d+)*)$/.exec(a);
          if (symMatch) {
            const re = new RegExp('(?:^|[\\s(\\[])§\\s*' + escapeRe(symMatch[1]) + '(?:\\.(?!\\d)|(?=$|[\\s:,;—–)\\]]))', 'i');
            return re.test(h);
          }
          const slugify = (x) => x.toLowerCase().replace(/[^a-z0-9§]+/g, '-').replace(/^-+|-+$/g, '');
          return slugify(h) === slugify(a);
        };
        for (const sec of e.sections) {
          const matched = heads.some((h) => matchesAnchor(h, sec));
          if (!matched) {
            findings.push({
              code: 'composes/section-missing',
              severity: 'error',
              path: rec.path,
              line: 1,
              skill: rec.slug,
              child: e.skill,
              message: 'section anchor "' + sec + '" not found in target "' + e.skill + '"',
              fix: 'update sections: to match an existing heading in ' + target.path,
            });
          }
        }
      }
    }
  }
  // Multi-hop cycle detection (3-color DFS) across all loaded nodes reachable from targets.
  const reportedCycles = new Set();
  for (const rec of targetRecords) {
    const state = new Map(); // 1 = visiting, 2 = done
    const stack = [];
    const dfs = (slug) => {
      state.set(slug, 1);
      stack.push(slug);
      const node = bySlug.get(slug);
      if (node && !node.meta.error) {
        for (const e of node.meta.entries) {
          const bare = e.skill.startsWith('gsk:') ? e.skill.slice(4) : e.skill;
          if (bare === slug) continue; // direct self-loop already reported above
          const target = bySlug.get(e.skill) ?? bySlug.get(bare);
          if (!target) continue;
          const nextSlug = target.slug;
          const st = state.get(nextSlug) ?? 0;
          if (st === 1) {
            const idx = stack.indexOf(nextSlug);
            const chain = [...stack.slice(idx), nextSlug].join(' -> ');
            const key = rec.slug + '\0' + chain;
            if (!reportedCycles.has(key)) {
              reportedCycles.add(key);
              findings.push({
                code: 'composes/cycle',
                severity: 'error',
                path: rec.path,
                line: 1,
                skill: rec.slug,
                child: nextSlug,
                message: 'dependency cycle detected: ' + chain,
                fix: 'break the composes: cycle (' + chain + ') so skills form an acyclic DAG',
              });
            }
          } else if (st === 0) {
            dfs(nextSlug);
          }
        }
      }
      stack.pop();
      state.set(slug, 2);
    };
    dfs(rec.slug);
  }

  const errors = findings.filter((f) => f.severity === 'error');
  const warnings = findings.filter((f) => f.severity !== 'error');
  return {
    ok: errors.length === 0,
    findings,
    errors,
    warnings,
    graphs: {},
  };
}

function collectSkillsFromDirPortable(rootDir, budget = { totalBytes: 0, maxTotalBytes: MAX_TOTAL_BYTES, truncated: false, skippedCount: 0, skippedFiles: [] }) {
  const out = [];
  const cap = budget.maxTotalBytes ?? MAX_TOTAL_BYTES;
  if (!Array.isArray(budget.skippedFiles)) budget.skippedFiles = [];
  const recordSkip = (mdPath, reason, isCap = false) => {
    if (isCap) budget.truncated = true;
    budget.skippedCount = (budget.skippedCount ?? 0) + 1;
    budget.skippedFiles.push({ path: mdPath, reason });
  };
  const loadOne = (slug, mdPath) => {
    const mst = fs.lstatSync(mdPath, { throwIfNoEntry: false });
    if (!mst) return;
    if (mst.isSymbolicLink() || !mst.isFile()) {
      recordSkip(mdPath, mst.isSymbolicLink() ? 'symlinked SKILL.md refused' : 'non-regular SKILL.md refused', false);
      return;
    }
    const remaining = cap - budget.totalBytes;
    if (remaining <= 0) {
      recordSkip(mdPath, 'aggregate scan byte cap exceeded', true);
      return;
    }
    const r = readRegularFileBounded(mdPath, Math.min(MAX_FILE_BYTES, remaining));
    if (r.ok) {
      budget.totalBytes += Buffer.byteLength(r.text, 'utf8');
      out.push({ slug, path: mdPath, text: r.text });
    } else {
      const hitAggregateCap = remaining < MAX_FILE_BYTES && /exceeds|exceeded/i.test(r.error || '');
      recordSkip(mdPath, r.error || 'unreadable SKILL.md', hitAggregateCap);
    }
  };
  const directMd = path.join(rootDir, 'SKILL.md');
  const directSt = fs.lstatSync(directMd, { throwIfNoEntry: false });
  if (directSt) {
    loadOne(path.basename(rootDir), directMd);
    return out;
  }
  const entries = fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.name === 'conventions' || ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    const sub = path.join(rootDir, ent.name);
    const st = fs.lstatSync(sub, { throwIfNoEntry: false });
    if (!st?.isDirectory() || st.isSymbolicLink()) continue;
    const md = path.join(sub, 'SKILL.md');
    loadOne(ent.name, md);
  }
  return out;
}

export async function validateComposePath(targetPath, options = {}) {
  const absTarget = path.resolve(targetPath);
  const sym = hasSymlinkComponent(absTarget);
  if (sym) {
    return {
      ok: false,
      code: 'SA_PATH_UNSAFE',
      canonical_engine: 'skipped',
      errors: [{ code: 'SA_PATH_UNSAFE', severity: 'error', path: sym, message: 'Refusing symlinked target path: ' + sym, fix: 'Pass a plain local skill directory without symlinks.' }],
      warnings: [],
      findings: [],
    };
  }
  const st = fs.lstatSync(absTarget, { throwIfNoEntry: false });
  if (!st || !st.isDirectory()) {
    return {
      ok: false,
      code: 'SA_NOT_FOUND',
      canonical_engine: 'skipped',
      errors: [{ code: 'SA_NOT_FOUND', severity: 'error', path: absTarget, message: 'Target directory does not exist: ' + absTarget, fix: 'Pass an existing skill folder or skills root directory.' }],
      warnings: [],
      findings: [],
    };
  }

  let sets = null;
  if (options.setsPath) {
    const setsAbs = path.resolve(options.setsPath);
    if (hasSymlinkComponent(setsAbs)) {
      return { ok: false, code: 'SA_PATH_UNSAFE', canonical_engine: 'skipped', errors: [{ code: 'SA_PATH_UNSAFE', severity: 'error', path: setsAbs, message: 'Refusing symlinked --sets path.', fix: 'Use a regular local sets.json file.' }], warnings: [], findings: [] };
    }
    const r = readRegularFileBounded(setsAbs);
    if (!r.ok) return { ok: false, code: 'SA_READ_ERROR', canonical_engine: 'skipped', errors: [{ code: 'SA_READ_ERROR', severity: 'error', path: setsAbs, message: r.error, fix: 'Check --sets path.' }], warnings: [], findings: [] };
    try { sets = JSON.parse(r.text)?.sets ?? null; } catch (e) {
      return { ok: false, code: 'SA_INVALID_JSON', canonical_engine: 'skipped', errors: [{ code: 'SA_INVALID_JSON', severity: 'error', path: setsAbs, message: 'Invalid JSON in --sets: ' + e.message, fix: 'Fix sets.json syntax.' }], warnings: [], findings: [] };
    }
  }

  let brainModes = null;
  if (options.brainModesPath) {
    const bmAbs = path.resolve(options.brainModesPath);
    if (hasSymlinkComponent(bmAbs)) {
      return { ok: false, code: 'SA_PATH_UNSAFE', canonical_engine: 'skipped', errors: [{ code: 'SA_PATH_UNSAFE', severity: 'error', path: bmAbs, message: 'Refusing symlinked --brain-modes path.', fix: 'Use a regular local brain-modes.json file.' }], warnings: [], findings: [] };
    }
    const r = readRegularFileBounded(bmAbs);
    if (!r.ok) return { ok: false, code: 'SA_READ_ERROR', canonical_engine: 'skipped', errors: [{ code: 'SA_READ_ERROR', severity: 'error', path: bmAbs, message: r.error, fix: 'Check --brain-modes path.' }], warnings: [], findings: [] };
    try { brainModes = JSON.parse(r.text)?.skills ?? null; } catch (e) {
      return { ok: false, code: 'SA_INVALID_JSON', canonical_engine: 'skipped', errors: [{ code: 'SA_INVALID_JSON', severity: 'error', path: bmAbs, message: 'Invalid JSON in --brain-modes: ' + e.message, fix: 'Fix brain-modes.json syntax.' }], warnings: [], findings: [] };
    }
  }

  const rootDirs = [];
  if (options.skillsRoot) {
    const rootAbs = path.resolve(options.skillsRoot);
    if (hasSymlinkComponent(rootAbs)) {
      return { ok: false, code: 'SA_PATH_UNSAFE', canonical_engine: 'skipped', errors: [{ code: 'SA_PATH_UNSAFE', severity: 'error', path: rootAbs, message: 'Refusing symlinked --skills-root path.', fix: 'Use a plain local skills directory.' }], warnings: [], findings: [] };
    }
    rootDirs.push(rootAbs);
  }

  const directMd = path.join(absTarget, 'SKILL.md');
  const isSingleSkill = Boolean(fs.lstatSync(directMd, { throwIfNoEntry: false })?.isFile());
  if (isSingleSkill && !options.skillsRoot) {
    const parentDir = path.dirname(absTarget);
    if (!hasSymlinkComponent(parentDir)) rootDirs.push(parentDir);
  }

  const engine = await loadCanonicalEngine(Boolean(options.noCanonical));
  const aliasMode = options.strictAlias ? 'error' : 'warn';

  if (engine) {
    const primarySkipped = [];
    const primaryRecords = engine.loadSkillsFromDirs([absTarget], {
      rootDir: options.skillsRoot ? path.resolve(options.skillsRoot) : path.dirname(absTarget),
      skipped: primarySkipped,
      ...(options.maxTotalBytes !== undefined ? { maxBytes: options.maxTotalBytes } : {}),
    });
    if (primaryRecords.length === 0) {
      const errors = primarySkipped.length > 0
        ? primarySkipped.map((sk) => ({
            code: 'SA_SCAN_INCOMPLETE',
            severity: 'error',
            path: sk.path,
            line: 1,
            message: 'Target skill file was skipped (' + sk.reason + '); validation is incomplete.',
            fix: 'Ensure every SKILL.md is a readable regular file under 1 MiB and within the 32 MiB scan cap.',
          }))
        : [{ code: 'SA_NO_SKILLS', severity: 'error', path: absTarget, message: 'No readable SKILL.md found under ' + absTarget, fix: 'Point at a skill folder containing SKILL.md or a directory of skill folders.' }];
      return {
        ok: false,
        code: primarySkipped.length > 0 ? 'SA_SCAN_INCOMPLETE' : 'SA_NO_SKILLS',
        canonical_engine: 'in-repo',
        errors,
        warnings: [],
        findings: errors,
      };
    }
    const primarySlugs = new Set(primaryRecords.map((r) => r.slug));
    const externalSkipped = [];
    const externalTargets = rootDirs.length
      ? engine.loadSkillsFromDirs(rootDirs, { rootDir: rootDirs[0], skipped: externalSkipped }).filter((r) => !primarySlugs.has(r.slug))
      : [];
    const res = engine.validateComposeGraph(primaryRecords, {
      externalTargets,
      targetSlugs: [...primarySlugs],
      aliasMode,
      sets,
      brainModes,
    });

    const allFindings = [...res.findings];
    const seenSkipped = new Set();
    for (const sk of primarySkipped) {
      seenSkipped.add(sk.path);
      allFindings.push({
        code: 'SA_SCAN_INCOMPLETE',
        severity: 'error',
        path: sk.path,
        line: 1,
        message: 'Target skill file was skipped (' + sk.reason + '); validation is incomplete.',
        fix: 'Ensure every SKILL.md is a readable regular file under 1 MiB and within the 32 MiB scan cap.',
      });
    }
    for (const sk of externalSkipped) {
      if (seenSkipped.has(sk.path)) continue;
      seenSkipped.add(sk.path);
      allFindings.push({
        code: 'SA_SCAN_INCOMPLETE',
        severity: 'warning',
        path: sk.path,
        line: 1,
        message: 'Sibling skill file was skipped (' + sk.reason + '); composed references to it cannot be verified.',
        fix: 'Ensure sibling SKILL.md files under --skills-root are readable regular files within size caps.',
      });
    }
    // Mirror canonical mine-lint's second pass: attribute reachable required-edge errors
    // on transitive descendants outside primarySlugs (e.g. parent -> child -> missing).
    const reqDescSet = new Set();
    for (const slug of primarySlugs) {
      for (const d of res.graphs[slug]?.descendants ?? []) {
        if (d.effectiveMode === 'required' && !primarySlugs.has(d.slug)) {
          reqDescSet.add(d.slug);
        }
      }
    }
    if (reqDescSet.size > 0) {
      const transRes = engine.validateComposeGraph(primaryRecords, {
        externalTargets,
        targetSlugs: [...reqDescSet],
        aliasMode,
        sets,
        brainModes,
        checkDuplication: false,
      });
      const seenTrans = new Set();
      for (const tf of transRes.findings) {
        if (tf.severity !== 'error' || !TRANSITIVE_REQUIRED_CODES.has(tf.code)) continue;
        if (tf.mode === 'optional') continue;
        const tKey = [tf.code, tf.skill, tf.child ?? '', tf.section ?? ''].join('\0');
        if (seenTrans.has(tKey)) continue;
        seenTrans.add(tKey);
        allFindings.push({
          ...tf,
          via: tf.skill,
          message: 'Transitive required dependency "' + tf.skill + '": ' + tf.message,
        });
      }
    }

    const errors = allFindings.filter((f) => f.severity === 'error');
    const warnings = allFindings.filter((f) => f.severity !== 'error');
    const ok = errors.length === 0;

    const authoringNotes = [];
    for (const slug of primarySlugs) {
      const node = res.skills.get(slug);
      if (!node) continue;
      if (node.composes.length > 0 && !node.composedSkillsSection) {
        authoringNotes.push({
          skill: slug,
          note: 'Parent skill declares composes: without a "## Composed Skills" fallback section for hookless harnesses.',
        });
      }
      if (node.composes.length === 0 && !node.hasComposabilityContract && node.bodyTokens >= 300) {
        authoringNotes.push({
          skill: slug,
          note: 'Leaf skill (>= 300 tokens) has no "## Composability Contract" heading; add one if other skills will compose it.',
        });
      }
    }

    const graphsSummary = {};
    for (const [slug, g] of Object.entries(res.graphs)) {
      graphsSummary[slug] = {
        own_tokens: g.ownTokens,
        required_closure_tokens: g.requiredClosureTokens,
        total_closure_tokens: g.totalClosureTokens,
        token_budget: g.tokenBudget,
        max_depth: g.maxDepth,
        descendants: g.descendants.map((d) => ({ slug: d.slug, depth: d.depth, effective_mode: d.effectiveMode, sections: d.sections })),
        cycles: g.cycles,
      };
    }

    return {
      ok,
      code: ok ? 'OK' : 'SA_COMPOSE_FAILED',
      canonical_engine: 'in-repo',
      checked_skills: [...primarySlugs].sort(),
      error_count: errors.length,
      warning_count: warnings.length,
      errors,
      warnings,
      findings: allFindings,
      graphs: graphsSummary,
      authoring_notes: authoringNotes,
    };
  }

  // Honest portable fallback when run outside a gskills install.
  const scanBudget = { totalBytes: 0, maxTotalBytes: options.maxTotalBytes ?? MAX_TOTAL_BYTES, truncated: false, skippedCount: 0, skippedFiles: [] };
  const primaryRecords = collectSkillsFromDirPortable(absTarget, scanBudget);
  const primarySkippedPortable = [...scanBudget.skippedFiles];
  if (primaryRecords.length === 0) {
    const errors = primarySkippedPortable.length > 0
      ? primarySkippedPortable.map((sk) => ({
          code: scanBudget.truncated ? 'SA_SCAN_TRUNCATED' : 'SA_SCAN_INCOMPLETE',
          severity: 'error',
          path: sk.path,
          line: 1,
          message: 'Target skill file was skipped (' + sk.reason + '); validation is incomplete.',
          fix: 'Ensure every SKILL.md is a readable regular file under 1 MiB and within the aggregate byte cap.',
        }))
      : [{ code: 'SA_NO_SKILLS', severity: 'error', path: absTarget, message: 'No readable SKILL.md found under ' + absTarget, fix: 'Point at a skill folder containing SKILL.md or a directory of skill folders.' }];
    return {
      ok: false,
      code: primarySkippedPortable.length > 0 ? (scanBudget.truncated ? 'SA_SCAN_TRUNCATED' : 'SA_SCAN_INCOMPLETE') : 'SA_NO_SKILLS',
      canonical_engine: 'unavailable',
      errors,
      warnings: [],
      findings: errors,
    };
  }
  const primarySkipCount = scanBudget.skippedFiles.length;
  const externalRecords = rootDirs.flatMap((d) => collectSkillsFromDirPortable(d, scanBudget));
  const externalSkippedPortable = scanBudget.skippedFiles.slice(primarySkipCount);
  const seen = new Set(primaryRecords.map((r) => r.slug));
  const allRecords = [...primaryRecords, ...externalRecords.filter((r) => !seen.has(r.slug))];
  const portRes = runPortableValidation(primaryRecords, allRecords, { aliasMode });
  if (scanBudget.truncated) {
    const truncFinding = {
      code: 'SA_SCAN_TRUNCATED',
      severity: 'error',
      path: absTarget,
      line: 1,
      message: 'Portable directory scan hit the ' + scanBudget.maxTotalBytes + '-byte aggregate cap (' + scanBudget.skippedCount + ' skill file(s) skipped); validation is incomplete.',
      fix: 'Point validate-compose.mjs at a narrower skill directory or run inside a gskills install.',
    };
    portRes.findings.push(truncFinding);
    portRes.errors.push(truncFinding);
    portRes.ok = false;
  } else {
    const seenSkipped = new Set();
    if (primarySkippedPortable.length > 0) {
      for (const sk of primarySkippedPortable) {
        seenSkipped.add(sk.path);
        const skFinding = {
          code: 'SA_SCAN_INCOMPLETE',
          severity: 'error',
          path: sk.path,
          line: 1,
          message: 'Target skill file was skipped (' + sk.reason + '); validation is incomplete.',
          fix: 'Ensure every SKILL.md is a readable regular file under 1 MiB.',
        };
        portRes.findings.push(skFinding);
        portRes.errors.push(skFinding);
      }
      portRes.ok = false;
    }
    for (const sk of externalSkippedPortable) {
      if (seenSkipped.has(sk.path)) continue;
      seenSkipped.add(sk.path);
      const skWarn = {
        code: 'SA_SCAN_INCOMPLETE',
        severity: 'warning',
        path: sk.path,
        line: 1,
        message: 'Sibling skill file was skipped (' + sk.reason + '); composed references to it cannot be verified.',
        fix: 'Ensure sibling SKILL.md files under --skills-root are readable regular files within size caps.',
      };
      portRes.findings.push(skWarn);
      portRes.warnings.push(skWarn);
    }
  }
  return {
    ok: portRes.ok,
    code: portRes.ok ? 'OK' : 'SA_COMPOSE_FAILED',
    canonical_engine: 'unavailable',
    checked_skills: primaryRecords.map((r) => r.slug).sort(),
    error_count: portRes.errors.length,
    warning_count: portRes.warnings.length,
    errors: portRes.errors,
    warnings: portRes.warnings,
    findings: portRes.findings,
    graphs: {},
    authoring_notes: [{
      skill: null,
      note: 'Canonical lib/compose-check.mjs is unavailable outside a gskills install; ran portable syntax/dangling/cycle subset only. Run gskills mine lint and gskills skills resolve on a machine with gskills installed.',
    }],
  };
}

export function parseArgs(argv) {
  const opts = {
    target: null,
    skillsRoot: null,
    setsPath: null,
    brainModesPath: null,
    strictAlias: false,
    noCanonical: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--strict-alias') { opts.strictAlias = true; continue; }
    if (arg === '--no-canonical') { opts.noCanonical = true; continue; }
    if (arg === '--skills-root' || arg === '--sets' || arg === '--brain-modes') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) return { error: 'Flag ' + arg + ' requires a path value.' };
      if (arg === '--skills-root') opts.skillsRoot = next;
      else if (arg === '--sets') opts.setsPath = next;
      else opts.brainModesPath = next;
      continue;
    }
    if (arg.startsWith('-')) return { error: 'Unknown flag: ' + arg };
    if (opts.target !== null) return { error: 'Unexpected extra argument: ' + arg };
    opts.target = arg;
  }
  return { opts };
}

export async function runCli(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    const out = { ok: false, code: 'SA_USAGE', error: parsed.error };
    return { status: 2, stdout: argv.includes('--json') ? JSON.stringify(out, null, 2) + '\n' : '', stderr: argv.includes('--json') ? '' : parsed.error + '\n' + USAGE + '\n' };
  }
  const { opts } = parsed;
  if (opts.help) {
    return { status: 0, stdout: USAGE + '\n', stderr: '' };
  }
  if (!opts.target) {
    const msg = 'Missing required <skill-or-skills-dir> path.';
    return { status: 2, stdout: opts.json ? JSON.stringify({ ok: false, code: 'SA_USAGE', error: msg }, null, 2) + '\n' : '', stderr: opts.json ? '' : msg + '\n' + USAGE + '\n' };
  }
  try {
    const res = await validateComposePath(opts.target, opts);
    if (opts.json) {
      return { status: res.ok ? 0 : 1, stdout: JSON.stringify(res, null, 2) + '\n', stderr: '' };
    }
    const lines = [];
    lines.push((res.ok ? 'PASS' : 'FAIL') + ' (' + res.canonical_engine + '): ' + (res.checked_skills?.length ?? 0) + ' skill(s), ' + (res.error_count ?? res.errors.length) + ' error(s), ' + (res.warning_count ?? res.warnings.length) + ' warning(s)');
    for (const f of res.findings ?? []) {
      lines.push('  [' + f.severity + '] ' + (f.path || '') + (f.line ? ':' + f.line : '') + ' ' + f.code + ': ' + f.message + (f.fix ? ' | fix: ' + f.fix : ''));
    }
    for (const e of (res.findings?.length ? [] : res.errors ?? [])) {
      lines.push('  [error] ' + (e.path || '') + ' ' + e.code + ': ' + e.message + (e.fix ? ' | fix: ' + e.fix : ''));
    }
    for (const n of res.authoring_notes ?? []) {
      lines.push('  [note] ' + (n.skill ? n.skill + ': ' : '') + n.note);
    }
    return { status: res.ok ? 0 : 1, stdout: lines.join('\n') + '\n', stderr: '' };
  } catch (err) {
    const tracePath = writeInternalErrorTrace(err);
    const payload = {
      ok: false,
      code: 'SA_INTERNAL_ERROR',
      message: 'Unexpected internal error while validating composition graph.',
      ...(tracePath ? { trace: tracePath } : {}),
      fix: 'Inspect the local trace file and re-run with valid UTF-8 SKILL.md files.',
    };
    return {
      status: 1,
      stdout: opts.json ? JSON.stringify(payload, null, 2) + '\n' : '',
      stderr: opts.json ? '' : payload.message + (tracePath ? ' Trace written to: ' + tracePath : '') + '\n',
    };
  }
}

function isMainScript() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(SCRIPT_FILE);
  } catch {
    return path.resolve(process.argv[1]) === SCRIPT_FILE;
  }
}

if (isMainScript()) {
  const res = await runCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.status);
}
