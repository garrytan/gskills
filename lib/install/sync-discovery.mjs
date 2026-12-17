// Aggressive Stage-1/Stage-2 skill discovery, YAML frontmatter normalizer,
// and verified safe adoption into local-only depth-1 <slug>/SKILL.md directories.
//
// Empirical invariants enforced:
//  1. NEVER reads or writes loose files inside $GSKILLS_HOME/mine (git repo).
//  2. NEVER creates symlinks in OpenClaw skill roots (copies real depth-1 dirs).
//  3. ALWAYS normalizes a crisp single-line YAML `description:` field and maps
//     `depends_on:` -> `composes:` when `composes:` is absent.
//  4. NEVER mutates live skills during discovery scan; adoption runs Layer-1
//     safety checks and skips staging roots (workshop-skills/) unless named.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkSingleLineYamlDescription } from '../boundary-lint.mjs';
import { auditLayer1 } from '../gate/safety-diff.mjs';
import { homeCommand } from './main.mjs';
import { validSkillName } from './merge-core.mjs';
import * as openclaw from './openclaw.mjs';
import { defaultSyncState, normalizeSyncState, syncPaths } from './sync-state.mjs';
import { readJson, readRegularFileBounded, shellQuote } from './util.mjs';

const IGNORED_FLAT_MD = new Set([
  'readme.md',
  'changelog.md',
  'index.md',
  'agents.md',
  'claude.md',
  'notes.md',
  'license.md',
  'contributing.md',
  'security.md',
  'skill.md',
]);
const MAX_DISCOVERY_FILE_BYTES = 256 * 1024;
const WORKSHOP_RE = /(?:^|[\/])workshop[-_]?skills?$/i;

function realPathSafe(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function isWithin(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function slugifySkillName(raw) {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return validSkillName(s) ? s : null;
}

export function splitFrontmatterRaw(mdText) {
  const text = String(mdText ?? '').replace(/^\uFEFF/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!m) return { hasFrontmatter: false, rawYaml: '', body: text };
  return { hasFrontmatter: true, rawYaml: m[1], body: text.slice(m[0].length) };
}

// Lightweight, dependency-free YAML frontmatter inspector for flat .md & SKILL.md.
function parseFrontmatterFields(rawYaml) {
  const lines = String(rawYaml ?? '').split(/\r?\n/);
  let name = null;
  let description = null;
  let descriptionMultiline = false;
  let hasComposes = false;
  const dependsOn = [];
  const otherLines = [];

  const TOP_KEY_RE = /^(?:"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)'|([A-Za-z0-9_-]+))\s*:(.*)$/;
  const decodeDoubleQuotedChunk = (s) =>
    s.replace(/\\(r\n|[rnt"\\])/g, (_, e) => (e === '"' || e === '\\' ? e : ' '));
  const stripClosingQuoteAndComment = (s, q) => {
    if (q === '"') {
      let k = 0;
      while (k < s.length) {
        if (s[k] === '\\') { k += 2; continue; }
        if (s[k] === '"') return { closed: true, content: s.slice(0, k) };
        k++;
      }
      return { closed: false, content: s };
    }
    if (q === "'") {
      let k = 0;
      while (k < s.length) {
        if (s[k] === "'") {
          if (s[k + 1] === "'") { k += 2; continue; }
          return { closed: true, content: s.slice(0, k) };
        }
        k++;
      }
      return { closed: false, content: s };
    }
    return { closed: true, content: s };
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const keyMatch = TOP_KEY_RE.exec(line);
    if (!keyMatch) {
      otherLines.push(line);
      i++;
      continue;
    }
    const key = keyMatch[1] || keyMatch[2] || keyMatch[3];
    const keyWasQuoted = Boolean(keyMatch[1] || keyMatch[2]);
    const rest = keyMatch[4].trim();

    if (key === 'name') {
      name = rest.replace(/^['"]|['"]$/g, '').trim() || null;
      i++;
      continue;
    }

    if (key === 'description') {
      if (keyWasQuoted) descriptionMultiline = true;
      const explicitBlockMatch = /^[|>](?:[+-](\d)?|(\d)[+-]?)?(?:\s+#.*)?$/.exec(rest);
      const isExplicitBlock = Boolean(explicitBlockMatch);
      const isBlockOrEmpty = !rest || rest.startsWith('#') || isExplicitBlock;
      if (isBlockOrEmpty) {
        descriptionMultiline = true;
        const block = [];
        let blockIndent = explicitBlockMatch && (explicitBlockMatch[1] || explicitBlockMatch[2])
          ? Number(explicitBlockMatch[1] || explicitBlockMatch[2])
          : null;
        i++;
        while (i < lines.length) {
          const leadSpaces = lines[i].length - lines[i].trimStart().length;
          const isBlank = lines[i].trim() === '';
          const isComment = isExplicitBlock
            ? (/^\s*#/.test(lines[i]) && (leadSpaces === 0 || (blockIndent !== null && leadSpaces < blockIndent)))
            : /^\s*#/.test(lines[i]);
          if (isBlank || isComment) {
            if (isExplicitBlock && isComment) break;
            let look = i + 1;
            while (look < lines.length && (lines[look].trim() === '' || (!isExplicitBlock && /^\s*#/.test(lines[look])))) look++;
            const lookLead = look < lines.length ? lines[look].length - lines[look].trimStart().length : 0;
            if (look < lines.length && /^\s+\S/.test(lines[look]) && (blockIndent === null || lookLead >= blockIndent)) {
              i++;
              continue;
            }
            break;
          }
          if (/^\s+\S/.test(lines[i])) {
            if (isExplicitBlock && blockIndent === null) blockIndent = leadSpaces;
            if (isExplicitBlock && leadSpaces < blockIndent) break;
            block.push(lines[i].trim());
            i++;
            continue;
          }
          break;
        }
        description = block.join(' ').trim() || null;
      } else {
        const quoteChar = (rest.startsWith('"') || rest.startsWith("'")) ? rest[0] : null;
        let openQuote = false;
        const parts = [];
        if (quoteChar) {
          const firstScan = stripClosingQuoteAndComment(rest.slice(1), quoteChar);
          openQuote = !firstScan.closed;
          let firstContent = firstScan.content;
          if (quoteChar === '"') {
            if (/(?:^|[^\\])(?:\\\\)*\\[rn]/.test(firstContent)) descriptionMultiline = true;
            firstContent = decodeDoubleQuotedChunk(firstContent);
          } else {
            firstContent = firstContent.replace(/''/g, "'");
          }
          if (firstContent.trim()) parts.push(firstContent.trim());
        } else {
          if (rest) parts.push(rest);
        }
        i++;
        while (i < lines.length) {
          const cur = lines[i];
          if (openQuote) {
            // Do not swallow a sibling top-level key when an invalid quote was never closed.
            if (TOP_KEY_RE.test(cur)) break;
            descriptionMultiline = true;
            const scan = stripClosingQuoteAndComment(cur.trimStart(), quoteChar);
            let chunk = scan.content;
            if (quoteChar === '"') chunk = decodeDoubleQuotedChunk(chunk);
            else chunk = chunk.replace(/''/g, "'");
            if (chunk.trim()) parts.push(chunk.trim());
            if (scan.closed) openQuote = false;
            i++;
            continue;
          }
          if (cur.trim() === '' || /^\s*#/.test(cur)) {
            let look = i + 1;
            while (look < lines.length && (lines[look].trim() === '' || /^\s*#/.test(lines[look]))) look++;
            if (look < lines.length && /^\s+\S/.test(lines[look])) {
              descriptionMultiline = true;
              i++;
              continue;
            }
            break;
          }
          if (/^\s+\S/.test(cur)) {
            descriptionMultiline = true;
            parts.push(cur.trim().replace(/^['"]|['"]$/g, '').trim());
            i++;
            continue;
          }
          break;
        }
        description = parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim() || null;
      }
      continue;
    }

    if (key === 'depends_on') {
      if (rest.startsWith('[') && rest.endsWith(']')) {
        for (const tok of rest.slice(1, -1).split(',')) {
          const cleaned = tok.trim().replace(/^['"]|['"]$/g, '').trim();
          if (cleaned) dependsOn.push(cleaned);
        }
        i++;
      } else if (rest) {
        for (const tok of rest.split(',')) {
          const cleaned = tok.trim().replace(/^['"]|['"]$/g, '').trim();
          if (cleaned) dependsOn.push(cleaned);
        }
        i++;
      } else {
        i++;
        while (i < lines.length && /^\s*-\s+/.test(lines[i])) {
          const item = lines[i].replace(/^\s*-\s+/, '').trim().replace(/^['"]|['"]$/g, '').trim();
          if (item) dependsOn.push(item);
          i++;
        }
      }
      continue;
    }

    if (key === 'composes') {
      hasComposes = true;
    }
    otherLines.push(line);
    i++;
    while (i < lines.length && (/^\s+/.test(lines[i]) || lines[i].trim() === '')) {
      if (lines[i].trim() === '' && i + 1 < lines.length && /^[A-Za-z0-9_-]+\s*:/.test(lines[i + 1])) break;
      otherLines.push(lines[i]);
      i++;
    }
  }

  return { name, description, descriptionMultiline, hasComposes, dependsOn, otherLines };
}

export function formatSingleLineYamlScalar(value) {
  const clean = String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  const escaped = clean.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return '"' + escaped + '"';
}

export function synthesizeDescription(body, slug) {
  const lines = String(body ?? '').split(/\r?\n/);
  for (const raw of lines) {
    const t = raw.trim();
    if (!t || t.startsWith('#') || t.startsWith('```') || t.startsWith('---')) continue;
    const cleaned = t.replace(/^[-*>\d.]+\s+/, '').replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim();
    if (cleaned.length >= 8) return cleaned.slice(0, 240);
  }
  return 'Operational workflow skill for ' + String(slug || 'custom-skill').replace(/-/g, ' ') + '.';
}

export function inspectSkillDescriptionState(rawMd) {
  const { hasFrontmatter, rawYaml } = splitFrontmatterRaw(rawMd);
  if (!hasFrontmatter) {
    return { hasFrontmatter: false, validSingleLine: false, missingDescription: true, multilineDescription: false, dependsOn: [], hasComposes: false, name: null, description: null };
  }
  const parsed = parseFrontmatterFields(rawYaml);
  const descCheck = checkSingleLineYamlDescription(rawYaml);
  const missingDescription = !parsed.description || descCheck.style === 'missing';
  const multilineDescription = (!descCheck.ok && descCheck.style !== 'missing') || parsed.descriptionMultiline || (parsed.description ? /[\r\n]/.test(parsed.description) : false);
  const validSingleLine = Boolean(!missingDescription && descCheck.ok && !multilineDescription);
  return {
    hasFrontmatter: true,
    validSingleLine,
    missingDescription,
    multilineDescription,
    dependsOn: parsed.dependsOn,
    hasComposes: parsed.hasComposes,
    name: parsed.name,
    description: parsed.description,
  };
}

export function normalizeSkillMarkdown(rawMd, { slug = null, sourcePath = null } = {}) {
  const { hasFrontmatter, rawYaml, body } = splitFrontmatterRaw(rawMd);
  const parsed = hasFrontmatter ? parseFrontmatterFields(rawYaml) : { name: null, description: null, descriptionMultiline: false, hasComposes: false, dependsOn: [], otherLines: [] };
  const finalSlug = slugifySkillName(slug ?? parsed.name ?? (sourcePath ? path.basename(sourcePath, '.md') : null));
  if (!finalSlug) {
    return { ok: false, reason: 'could not derive a valid kebab-case skill name' };
  }
  const descState = inspectSkillDescriptionState(rawMd);
  const changes = [];
  if (!hasFrontmatter) changes.push('added YAML frontmatter');
  if (parsed.name !== finalSlug) changes.push('aligned name: ' + finalSlug);
  let desc = parsed.description;
  if (!desc) {
    desc = synthesizeDescription(body, finalSlug);
    changes.push('synthesized single-line YAML description');
  } else if (!descState.validSingleLine) {
    changes.push('collapsed description into single-line YAML scalar');
  }
  const mappedComposes = !parsed.hasComposes && parsed.dependsOn.length
    ? [...new Set(parsed.dependsOn.map((d) => slugifySkillName(d)).filter((s) => s && s !== finalSlug))]
    : [];
  if (mappedComposes.length) {
    changes.push('mapped depends_on -> composes (' + mappedComposes.join(', ') + ')');
  }

  const yamlOut = [
    '---',
    'name: ' + finalSlug,
    'description: ' + formatSingleLineYamlScalar(desc),
  ];
  if (mappedComposes.length) {
    yamlOut.push('composes:');
    for (const c of mappedComposes) yamlOut.push('  - ' + c);
  }
  for (const extra of parsed.otherLines) {
    if (extra.trim() === '' && yamlOut[yamlOut.length - 1] === '') continue;
    yamlOut.push(extra);
  }
  yamlOut.push('---');
  const bodyNorm = body.replace(/^\r?\n/, '');
  const text = yamlOut.join('\n') + '\n\n' + bodyNorm;
  return {
    ok: true,
    slug: finalSlug,
    description: desc,
    composes: mappedComposes,
    changed: changes.length > 0,
    changes,
    text,
  };
}

export function collectDiscoveryRoots(paths, state, env = process.env, syncConfig = null) {
  const roots = [];
  const seenReal = new Set();
  const forbiddenReals = [paths.skills, paths.app, paths.mine, paths.held, paths.gskills]
    .filter(Boolean)
    .map((p) => realPathSafe(p));

  const addRoot = (rawDir, kind, { staging = null } = {}) => {
    if (!rawDir || typeof rawDir !== 'string') return;
    const abs = path.resolve(rawDir.trim());
    const lst = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!lst || !lst.isDirectory()) return;
    const real = realPathSafe(abs);
    // Never scan inside $GSKILLS_HOME/mine, $GSKILLS_HOME/skills, or $GSKILLS_HOME/app.
    if (forbiddenReals.some((f) => real === f || isWithin(realPathSafe(paths.mine), real))) return;
    if (real === realPathSafe(paths.skills) || real === realPathSafe(paths.app)) return;
    if (seenReal.has(real)) return;
    seenReal.add(real);
    const isStaging = staging !== null ? Boolean(staging) : WORKSHOP_RE.test(abs);
    roots.push({ dir: abs, real, kind: isStaging ? 'workshop' : kind, staging: isStaging });
  };

  // 1. Explicitly configured discovery roots (sync/state.json & GSKILLS_DISCOVERY_ROOTS).
  for (const d of syncConfig?.discovery_roots ?? []) addRoot(d, 'custom');
  if (env?.GSKILLS_DISCOVERY_ROOTS) {
    for (const d of String(env.GSKILLS_DISCOVERY_ROOTS).split(':')) {
      if (d.trim()) addRoot(d.trim(), 'custom');
    }
  }

  // 2. Brain skills directories ($GBRAIN_HOME/skills and $GBRAIN_HOME/brain/skills).
  const gbHome = env?.GBRAIN_HOME?.trim();
  if (gbHome) {
    addRoot(path.join(gbHome, 'skills'), 'brain');
    addRoot(path.join(gbHome, 'brain', 'skills'), 'brain');
    addRoot(path.join(gbHome, 'workshop-skills'), 'workshop', { staging: true });
  }

  // 3. OpenClaw host/workspace roots when OpenClaw is installed.
  if (state?.harnesses?.openclaw) {
    const ocState = state.harnesses.openclaw.state_dir ?? openclaw.openclawStateDir(env);
    if (ocState) {
      addRoot(path.join(ocState, 'skills'), 'openclaw');
      addRoot(path.join(ocState, 'workshop-skills'), 'workshop', { staging: true });
    }
    const saWs = state.harnesses.openclaw.standalone_workspace;
    if (saWs) {
      addRoot(path.join(saWs, 'skills'), 'openclaw');
      addRoot(path.join(saWs, 'workshop-skills'), 'workshop', { staging: true });
    }
    try {
      const extraRaw = openclaw.readExtraDirs(env);
      const extras = Array.isArray(extraRaw) ? extraRaw : (Array.isArray(extraRaw?.dirs) ? extraRaw.dirs : []);
      for (const d of extras) addRoot(d, 'openclaw');
    } catch {}
    try {
      const cfgPath = state.harnesses.openclaw.config_path ?? openclaw.openclawConfigPath(env, ocState);
      const doc = cfgPath && fs.existsSync(cfgPath) ? readJson(cfgPath, null) : null;
      const list = Array.isArray(doc?.agents?.list) ? doc.agents.list : [];
      const wsDirs = [doc?.agents?.defaults?.workspace, ...list.map((a) => a?.workspace)].filter(Boolean);
      for (const ws of wsDirs) {
        addRoot(path.join(ws, 'skills'), 'openclaw');
        addRoot(path.join(ws, 'workshop-skills'), 'workshop', { staging: true });
      }
    } catch {}
  }

  return roots;
}

const MAX_CONFIG_BYTES = 4 << 20;

export function parseTolerantJson5(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  let out = '', lastSig = '';
  const skipWs = (p) => {
    while (p < src.length) {
      if (/\s/.test(src[p])) { p++; continue; }
      if (src[p] === '/' && src[p + 1] === '/') { p += 2; while (p < src.length && src[p] !== '\n') p++; continue; }
      if (src[p] === '/' && src[p + 1] === '*') { p += 2; while (p + 1 < src.length && !(src[p] === '*' && src[p + 1] === '/')) p++; if (p + 1 >= src.length) return -1; p += 2; continue; }
      break;
    }
    return p;
  };
  for (let i = 0; i < src.length;) {
    const ch = src[i];
    if (/\s/.test(ch)) { out += ch; i++; continue; }
    if (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) { const next = skipWs(i); if (next < 0) return { ok: false, error: 'unterminated comment', hasInclude: false }; i = next; continue; }
    if (ch === '"' || ch === "'") {
      let s = '"', closed = false;
      for (i++; i < src.length;) {
        const c = src[i++];
        if (c === '\\' && i < src.length) { const esc = src[i++]; if (esc === '\n') continue; if (esc === '\r' && src[i] === '\n') { i++; continue; } s += ch === "'" && esc === "'" ? "'" : '\\' + esc; continue; }
        if (c === ch) { s += '"'; closed = true; break; }
        s += ch === "'" && c === '"' ? '\\"' : c;
      }
      if (!closed) return { ok: false, error: 'unterminated string', hasInclude: false };
      out += s; lastSig = '"'; continue;
    }
    if (ch === ',') { const next = skipWs(i + 1); if (next >= 0 && (src[next] === '}' || src[next] === ']')) { i++; continue; } out += ','; lastSig = ','; i++; continue; }
    if ((lastSig === '{' || lastSig === ',') && /[A-Za-z_$]/.test(ch)) {
      let j = i + 1; while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
      let k = j; while (k < src.length && /\s/.test(src[k])) k++;
      if (src[k] === ':') { out += JSON.stringify(src.slice(i, j)); lastSig = '"'; i = j; continue; }
    }
    out += ch; lastSig = ch; i++;
  }
  try {
    const value = JSON.parse(out);
    let hasInclude = false;
    const walk = (n) => { if (!n || typeof n !== 'object' || hasInclude) return; if (Array.isArray(n)) { n.forEach(walk); return; } for (const [k, v] of Object.entries(n)) { if (k === '$include') { hasInclude = true; return; } walk(v); } };
    walk(value);
    return { ok: true, value, hasInclude };
  } catch (e) { return { ok: false, error: e?.message ?? 'invalid JSON5', hasInclude: /(?:^|[{,\s])["']?\$include["']?\s*:/.test(out) }; }
}

export function readSyncStateWithStatus(paths, env = process.env) {
  const sp = syncPaths(paths, env), raw = readRegularFileBounded(sp.stateFile, { maxBytes: MAX_CONFIG_BYTES, encoding: 'utf8' });
  if (!raw.ok) return raw.reason === 'missing'
    ? { ok: true, status: 'missing', state: defaultSyncState(), path: sp.stateFile, reason: null }
    : { ok: false, status: raw.reason === 'symlink' ? 'symlink' : 'unreadable', state: defaultSyncState(), path: sp.stateFile, reason: 'sync_state_' + raw.reason };
  try {
    const parsed = JSON.parse(raw.text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { ok: true, status: 'ok', state: normalizeSyncState(parsed), path: sp.stateFile, reason: null }
      : { ok: false, status: 'corrupt', state: defaultSyncState(), path: sp.stateFile, reason: 'sync_state_invalid_shape' };
  } catch { return { ok: false, status: 'corrupt', state: defaultSyncState(), path: sp.stateFile, reason: 'sync_state_invalid_json' }; }
}

const expandTilde = (p, base) => (p === '~' ? base : p.startsWith('~/') ? path.join(base, p.slice(2)) : p);

export function collectDiscoveryRootsDetailed(paths, state, env = process.env, syncStateResult = null, { spawn = false, includeStaging = false } = {}) {
  const roots = [], warnings = [], unread_roots = [], seenReal = new Map();
  const noteUnread = (p, reason, extra = {}) => { unread_roots.push({ path: p, reason, ...extra }); warnings.push({ code: reason, path: p }); };
  const [gskillsReal, mineReal, appReal, heldReal] = [paths?.gskills, paths?.mine, paths?.app, paths?.held].map((p) => (p ? realPathSafe(p) : null));
  const forbiddenExact = new Set([paths?.skills, paths?.app, paths?.mine, paths?.held, paths?.gskills].filter(Boolean).map(realPathSafe));
  if (syncStateResult?.ok === false) noteUnread(syncStateResult.path, syncStateResult.reason ?? 'sync_state_unreadable');
  const syncConfig = syncStateResult?.state?.config ?? syncStateResult?.config ?? null;

  const addRoot = (rawDir, kind, { staging = null, extraDir = false } = {}) => {
    if (typeof rawDir !== 'string' || !rawDir.trim()) return;
    const abs = path.resolve(rawDir.trim()), isStaging = staging !== null ? Boolean(staging) : WORKSHOP_RE.test(abs);
    if (isStaging && !includeStaging) return;
    let lst = null, st;
    try { lst = fs.lstatSync(abs); st = lst.isSymbolicLink() ? fs.statSync(abs) : lst; } catch (e) {
      if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') noteUnread(abs, 'unreadable_root', { code: e?.code ?? 'EACCES' });
      else if (e?.code === 'ENOTDIR' || lst?.isSymbolicLink()) noteUnread(abs, 'unreadable_root', { code: e?.code ?? 'ENOENT' });
      return;
    }
    if (!st.isDirectory()) { noteUnread(abs, 'unreadable_root', { code: 'ENOTDIR' }); return; }
    const real = realPathSafe(abs);
    if (forbiddenExact.has(real) || (gskillsReal && isWithin(gskillsReal, real)) || (mineReal && isWithin(mineReal, real)) || (appReal && isWithin(appReal, real)) || (heldReal && isWithin(heldReal, real))) return;
    const prev = seenReal.get(real);
    if (prev) { if (extraDir) prev.extraDir = true; return; }
    const rec = { dir: abs, real, kind: isStaging ? 'workshop' : kind, staging: isStaging, extraDir };
    seenReal.set(real, rec); roots.push(rec);
  };

  for (const d of [...(syncConfig?.discovery_roots ?? []), ...String(env?.GSKILLS_DISCOVERY_ROOTS ?? '').split(':')]) addRoot(d, 'custom');
  const gbHome = env?.GBRAIN_HOME?.trim();
  if (gbHome) { addRoot(path.join(gbHome, 'skills'), 'brain'); addRoot(path.join(gbHome, 'brain', 'skills'), 'brain'); addRoot(path.join(gbHome, 'workshop-skills'), 'workshop', { staging: true }); }
  const ocRec = state?.harnesses?.openclaw ?? null, ocHome = openclaw.openclawHome(env);
  if (ocRec?.standalone_workspace) { addRoot(path.join(ocRec.standalone_workspace, 'skills'), 'openclaw-workspace'); addRoot(path.join(ocRec.standalone_workspace, 'workshop-skills'), 'workshop', { staging: true }); }
  if (env?.OPENCLAW_WORKSPACE_DIR?.trim()) addRoot(path.join(expandTilde(env.OPENCLAW_WORKSPACE_DIR.trim(), ocHome), 'skills'), 'openclaw');
  if (ocRec || env?.OPENCLAW_STATE_DIR?.trim() || env?.OPENCLAW_CONFIG_PATH?.trim()) {
    const ocState = ocRec?.state_dir ?? openclaw.openclawStateDir(env);
    if (ocState) { addRoot(path.join(ocState, 'skills'), 'openclaw'); addRoot(path.join(ocState, 'workshop-skills'), 'workshop', { staging: true }); }
    if (spawn) { try { const raw = openclaw.readExtraDirs(env); for (const d of Array.isArray(raw) ? raw : (raw?.dirs ?? [])) addRoot(expandTilde(String(d), ocHome), 'openclaw-extra', { extraDir: true }); } catch {} }
    const cfgPath = ocRec?.config_path ?? (ocState ? openclaw.openclawConfigPath(env, ocState) : null);
    if (cfgPath) {
      let cfgLst = null, cfgStatErr = null;
      try { cfgLst = fs.lstatSync(cfgPath); } catch (e) { if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') cfgStatErr = e; }
      if (cfgStatErr) { noteUnread(cfgPath, 'openclaw_config_permission_denied', { code: cfgStatErr?.code ?? 'EACCES' }); return { roots, warnings, unread_roots }; }
      const cfgTarget = cfgLst?.isSymbolicLink() ? (() => { try { return fs.realpathSync(cfgPath); } catch { return null; } })() : cfgPath;
      const cfgRead = cfgTarget ? readRegularFileBounded(cfgTarget, { maxBytes: MAX_CONFIG_BYTES, encoding: 'utf8' }) : { ok: false, reason: 'dangling_symlink' };
      if (cfgRead.ok) {
        const parsed = parseTolerantJson5(cfgRead.text);
        if (parsed.hasInclude) noteUnread(cfgPath, 'openclaw_config_include_unsupported');
        if (!parsed.ok) noteUnread(cfgPath, 'openclaw_config_parse_error');
        else if (parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
          const doc = parsed.value, ent = doc.agents?.entries;
          const entries = ent && typeof ent === 'object' ? (Array.isArray(ent) ? ent : Object.values(ent)) : [];
          for (const ws of [doc.agents?.defaults?.workspace, ...(Array.isArray(doc.agents?.list) ? doc.agents.list.map((a) => a?.workspace) : []), ...entries.map((a) => a?.workspace)].filter((w) => typeof w === 'string' && w.trim())) {
            const rw = path.resolve(expandTilde(ws.trim(), ocHome));
            addRoot(path.join(rw, 'skills'), 'openclaw'); addRoot(path.join(rw, 'workshop-skills'), 'workshop', { staging: true });
          }
          for (const rawEntry of Array.isArray(doc.skills?.load?.extraDirs) ? doc.skills.load.extraDirs : []) {
            if (typeof rawEntry !== 'string' || !rawEntry.trim()) continue;
            const t = rawEntry.trim();
            if (t !== '~' && !t.startsWith('~/') && !path.isAbsolute(t)) { noteUnread(t, 'unresolvable_relative_extra_dir'); continue; }
            addRoot(expandTilde(t, ocHome), 'openclaw-extra', { extraDir: true });
          }
        } else noteUnread(cfgPath, 'openclaw_config_invalid_shape');
      } else if (cfgRead.reason !== 'missing') noteUnread(cfgPath, 'openclaw_config_' + cfgRead.reason);
    }
  }
  return { roots, warnings, unread_roots };
}

// Strictly read-only aggressive discovery of flat .md drops, unindexed skills,
// outside-root symlinks, and missing/multiline description frontmatter.
export function discoverSkillCandidates(paths, state, env = process.env, syncConfig = null) {
  const roots = collectDiscoveryRoots(paths, state, env, syncConfig);
  const bySkill = new Map();
  const shippedSet = new Set();
  try {
    for (const e of fs.readdirSync(path.join(paths.app, 'skills'), { withFileTypes: true })) {
      if (e.isDirectory()) shippedSet.add(e.name);
    }
  } catch {}
  const installedSet = new Set();
  try {
    for (const e of fs.readdirSync(paths.skills, { withFileTypes: true })) {
      if (e.isDirectory() || e.isSymbolicLink()) installedSet.add(e.name);
    }
  } catch {}

  const recordCandidate = (cand) => {
    const prev = bySkill.get(cand.skill);
    if (!prev || (prev.staging && !cand.staging)) {
      bySkill.set(cand.skill, cand);
    }
  };

  for (const root of roots) {
    let entries = [];
    try { entries = fs.readdirSync(root.dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { continue; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = path.join(root.dir, e.name);
      const lst = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!lst) continue;

      // Case 1: Loose / flat .md skill drop with YAML frontmatter.
      if (lst.isFile() && e.name.toLowerCase().endsWith('.md')) {
        if (IGNORED_FLAT_MD.has(e.name.toLowerCase())) continue;
        if (lst.size === 0 || lst.size > MAX_DISCOVERY_FILE_BYTES) continue;
        let raw;
        try { raw = fs.readFileSync(full, 'utf8'); } catch { continue; }
        const info = inspectSkillDescriptionState(raw);
        const hasHeading = /^#\s+\S/m.test(raw);
        const allowHeadingOnly = Boolean(root.staging || root.kind === 'custom');
        if (!info.hasFrontmatter) {
          if (!allowHeadingOnly || !hasHeading) continue;
        } else if (!info.name && !info.description) {
          continue;
        }
        const slug = slugifySkillName(info.name ?? path.basename(e.name, '.md'));
        if (!slug || shippedSet.has(slug) || installedSet.has(slug)) continue;
        const notes = ['promote flat .md to real depth-1 ' + slug + '/SKILL.md directory'];
        if (!info.validSingleLine) notes.push('normalize single-line YAML description:');
        if (!info.hasComposes && info.dependsOn.length) notes.push('map depends_on -> composes');
        recordCandidate({
          item_id: 'discovery_flat_md:' + slug,
          skill: slug,
          kind: 'discovery_flat_md',
          human_only: false,
          source_type: 'flat_md',
          source_path: full,
          root_dir: root.dir,
          root_kind: root.kind,
          staging: root.staging,
          needs_description_fix: !info.validSingleLine,
          needs_composes_map: !info.hasComposes && info.dependsOn.length > 0,
          is_outside_symlink: false,
          normalization_notes: notes,
          suggested_command: homeCommand(paths, env, 'sync adopt-discovered ' + slug),
          attempts: 0,
        });
        continue;
      }

      // Case 2: Symlinked skill directory (outside-root symlinks are dropped by OpenClaw!).
      if (lst.isSymbolicLink()) {
        let targetStat = null;
        try { targetStat = fs.statSync(full); } catch { continue; }
        if (!targetStat.isDirectory()) continue;
        const resolved = realPathSafe(full);
        const isOutside = !isWithin(root.real, resolved);
        const skillMd = path.join(resolved, 'SKILL.md');
        let smLst = null;
        try { smLst = fs.lstatSync(skillMd, { throwIfNoEntry: false }); } catch { continue; }
        if (!smLst || smLst.isSymbolicLink() || !smLst.isFile() || smLst.size > MAX_DISCOVERY_FILE_BYTES) continue;
        let raw = '';
        try { raw = fs.readFileSync(skillMd, 'utf8'); } catch { continue; }
        const info = inspectSkillDescriptionState(raw);
        const slug = slugifySkillName(info.name ?? e.name);
        if (!slug || shippedSet.has(slug)) continue;
        if (isOutside) {
          const notes = ['outside-root symlink rejected by OpenClaw host loader; copy as real depth-1 ' + slug + '/SKILL.md directory'];
          if (!info.validSingleLine) notes.push('normalize single-line YAML description:');
          if (!info.hasComposes && info.dependsOn.length) notes.push('map depends_on -> composes');
          recordCandidate({
            item_id: 'discovery_needs_normalization:' + slug,
            skill: slug,
            kind: 'discovery_needs_normalization',
            human_only: false,
            source_type: 'symlink_dir',
            source_path: full,
            resolved_target: resolved,
            root_dir: root.dir,
            root_kind: root.kind,
            staging: root.staging,
            needs_description_fix: !info.validSingleLine,
            needs_composes_map: !info.hasComposes && info.dependsOn.length > 0,
            is_outside_symlink: true,
            normalization_notes: notes,
            suggested_command: homeCommand(paths, env, 'sync adopt-discovered ' + slug),
            attempts: 0,
          });
        }
        continue;
      }

      // Case 3: Real <slug>/SKILL.md directory.
      if (lst.isDirectory()) {
        const skillMd = path.join(full, 'SKILL.md');
        const mdLst = fs.lstatSync(skillMd, { throwIfNoEntry: false });
        if (!mdLst || mdLst.isSymbolicLink() || !mdLst.isFile() || mdLst.size > MAX_DISCOVERY_FILE_BYTES) continue;
        let raw;
        try { raw = fs.readFileSync(skillMd, 'utf8'); } catch { continue; }
        const info = inspectSkillDescriptionState(raw);
        const slug = slugifySkillName(info.name ?? e.name);
        if (!slug || shippedSet.has(slug)) continue;
        const inGskills = installedSet.has(slug);
        const needsNorm = !info.validSingleLine || (!info.hasComposes && info.dependsOn.length > 0);
        // Surface if unindexed (not yet in paths.skills from brain/workshop/custom root) OR needs frontmatter normalization.
        const shouldSurface = (!inGskills && (root.kind === 'brain' || root.kind === 'workshop' || root.kind === 'custom')) || (!inGskills && needsNorm);
        if (!shouldSurface) continue;
        const kind = needsNorm ? 'discovery_needs_normalization' : 'discovery_unindexed';
        const notes = [];
        if (!inGskills) notes.push('ingest as local-only real depth-1 ' + slug + '/SKILL.md');
        if (!info.validSingleLine) notes.push('normalize single-line YAML description:');
        if (!info.hasComposes && info.dependsOn.length) notes.push('map depends_on -> composes');
        recordCandidate({
          item_id: kind + ':' + slug,
          skill: slug,
          kind,
          human_only: false,
          source_type: 'skill_dir',
          source_path: full,
          root_dir: root.dir,
          root_kind: root.kind,
          staging: root.staging,
          needs_description_fix: !info.validSingleLine,
          needs_composes_map: !info.hasComposes && info.dependsOn.length > 0,
          is_outside_symlink: false,
          normalization_notes: notes,
          suggested_command: homeCommand(paths, env, 'sync adopt-discovered ' + slug),
          attempts: 0,
        });
      }
    }
  }

  return {
    roots: roots.map((r) => ({ dir: r.dir, kind: r.kind, staging: r.staging })),
    candidates: [...bySkill.values()].sort((a, b) => a.skill.localeCompare(b.skill)),
  };
}

const MAX_CANDIDATE_BYTES = 10 * 1024 * 1024;
const MAX_CANDIDATE_FILES = 500;

function copyRegularFilesNoSymlinks(srcDir, dstDir, budget = { bytes: 0, files: 0 }) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const from = path.join(srcDir, e.name);
    const to = path.join(dstDir, e.name);
    const lst = fs.lstatSync(from, { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) {
      copyRegularFilesNoSymlinks(from, to, budget);
    } else if (lst.isFile()) {
      budget.files += 1;
      budget.bytes += lst.size;
      if (budget.files > MAX_CANDIDATE_FILES) {
        throw new Error('candidate exceeds maximum file count (' + MAX_CANDIDATE_FILES + ')');
      }
      if (budget.bytes > MAX_CANDIDATE_BYTES) {
        throw new Error('candidate exceeds maximum size (' + MAX_CANDIDATE_BYTES + ' bytes)');
      }
      fs.copyFileSync(from, to);
    }
  }
}

export function stageNormalizedCandidate(candidate) {
  const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'gskills-disc-'));
  const stageDir = path.join(tmpRoot, candidate.skill);
  fs.mkdirSync(stageDir, { recursive: true });
  try {
    const src = candidate.source_type === 'symlink_dir' && candidate.resolved_target
      ? candidate.resolved_target
      : candidate.source_path;
    const st = fs.lstatSync(src, { throwIfNoEntry: false });
    if (!st) throw new Error('source disappeared: ' + src);
    let rawMd;
    if (st.isFile()) {
      rawMd = fs.readFileSync(src, 'utf8');
    } else if (st.isDirectory()) {
      copyRegularFilesNoSymlinks(src, stageDir);
      rawMd = fs.readFileSync(path.join(src, 'SKILL.md'), 'utf8');
    } else {
      throw new Error('unsupported source type at ' + src);
    }
    const norm = normalizeSkillMarkdown(rawMd, { slug: candidate.skill, sourcePath: src });
    if (!norm.ok) throw new Error(norm.reason || 'normalization failed');
    fs.writeFileSync(path.join(stageDir, 'SKILL.md'), norm.text, { mode: 0o644 });
    // Verified safety check over the entire staged folder BEFORE touching any live skill or mine repo!
    const safety = auditLayer1({}, stageDir);
    if (!safety.safe) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      return { ok: false, safety_blocked: true, findings: safety.findings, reason: 'Layer-1 safety-diff blocked candidate' };
    }
    return { ok: true, tmpRoot, stageDir, normalized: norm };
  } catch (e) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    return { ok: false, reason: e?.message ?? String(e) };
  }
}
