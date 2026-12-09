import fs from 'node:fs';
import path from 'node:path';
import * as claude from './claude.mjs';
import { installedPackageDigest, PLUGIN, realPathOrResolve } from './plugin-bundle.mjs';
import { cleanVersion, inTestedRange, readJson, run, which, writeFileAtomic } from './util.mjs';

export const HARNESS_ID = 'grok';
export const LABEL = 'Grok Build';
export const TESTED_RANGE = '>=1.0.104 <2.0.0';
export { PLUGIN };

function parseDottedKey(raw) {
  const s = raw.trim();
  if (!s) return null;
  const parts = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) return null;
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      let seg = '';
      let closed = false;
      while (i < s.length) {
        const c = s[i++];
        if (q === '"' && c === '\\') {
          if (i >= s.length) return null;
          seg += s[i++];
          continue;
        }
        if (c === q) { closed = true; break; }
        seg += c;
      }
      if (!closed) return null;
      parts.push(seg);
    } else {
      const start = i;
      while (i < s.length && /[A-Za-z0-9_-]/.test(s[i])) i++;
      if (i === start) return null;
      parts.push(s.slice(start, i));
    }
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i < s.length) {
      if (s[i] !== '.') return null;
      i++;
    }
  }
  return parts;
}

function stripCommentAware(line, openTriple) {
  let q = openTriple;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q === '"""' || q === "'''") {
      if (q === '"""' && !esc && ch === '\\') { esc = true; continue; }
      if (esc) { esc = false; continue; }
      if (line.slice(i, i + 3) === q) { q = null; i += 2; continue; }
      continue;
    }
    if (esc) { esc = false; continue; }
    if (q === '"' && ch === '\\') { esc = true; continue; }
    if (q) { if (ch === q) q = null; continue; }
    if (line.slice(i, i + 3) === '"""' || line.slice(i, i + 3) === "'''") {
      q = line.slice(i, i + 3);
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === '#') return { text: line.slice(0, i), openTriple: null };
  }
  if (q === '"' || q === "'") return { error: 'unterminated string' };
  return { text: line, openTriple: q };
}

function splitKeyValue(line) {
  let q = null;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (esc) { esc = false; continue; }
    if (q === '"' && ch === '\\') { esc = true; continue; }
    if (q) { if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === '=') return [line.slice(0, i), line.slice(i + 1)];
  }
  return null;
}

function parseTomlString(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return { ok: true, value: JSON.parse(s) }; } catch { return { ok: false, error: 'invalid double-quoted string' }; }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return { ok: true, value: s.slice(1, -1) };
  }
  return { ok: false, error: 'expected string literal' };
}

function parseTomlStringArray(raw) {
  const s = raw.trim();
  if (!s.startsWith('[') || !s.endsWith(']')) return { ok: false, error: 'unclosed array' };
  const body = s.slice(1, -1);
  const items = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (q === '"') {
      cur += ch;
      if (ch === '\\' && i + 1 < body.length) { cur += body[++i]; continue; }
      if (ch === '"') q = null;
      continue;
    }
    if (q === "'") {
      cur += ch;
      if (ch === "'") q = null;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === '[' || ch === ']' || ch === '{' || ch === '}') return { ok: false, error: 'nested structure in string array' };
    if (ch === ',') {
      if (cur.trim()) items.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (q) return { ok: false, error: 'unclosed string in array' };
  if (cur.trim()) items.push(cur.trim());
  const out = [];
  for (const item of items) {
    const parsed = parseTomlString(item);
    if (!parsed.ok) return parsed;
    out.push(parsed.value);
  }
  return { ok: true, value: out };
}

function configEntries(parts, value) {
  if (!value.startsWith('{')) return [[parts, value]];
  if (!value.endsWith('}')) throw new Error('unclosed inline table');
  const body = value.slice(1, -1);
  const entries = [];
  let start = 0, depth = 0, quote = null;
  for (let i = 0; i <= body.length; i++) {
    const c = body[i];
    if (quote) {
      if (quote === '"' && c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
    else if ((c === ',' || i === body.length) && !depth) {
      const field = body.slice(start, i).trim();
      if (!field && !body.trim()) return [];
      const kv = splitKeyValue(field);
      const key = kv && parseDottedKey(kv[0]);
      if (!key || !kv[1].trim()) throw new Error('invalid inline table field');
      entries.push(...configEntries([...parts, ...key], kv[1].trim()));
      start = i + 1;
    }
  }
  if (quote || depth) throw new Error('unclosed inline table field');
  return entries;
}

// Strict-enough TOML reader for ~/.grok/config.toml covering [skills], [plugins],
// and [compat.claude]. Reports { ok: false, error } when syntax is broken so
// check --installed and status never silently pretend a broken config is empty.
export function parseGrokConfig(text) {
  const result = {
    ok: true,
    skillsPaths: [],
    pluginsEnabled: [],
    pluginsDisabled: [],
    compatClaudeHooks: null,
    compatClaudeSkills: null,
    error: null,
  };
  const lines = String(text ?? '').split(/\r?\n/);
  let sectionParts = [];
  for (let i = 0; i < lines.length; i++) {
    const sc = stripCommentAware(lines[i], null);
    if (sc.error) return { ...result, ok: false, error: 'line ' + (i + 1) + ': ' + sc.error };
    const stripped = sc.text.trim();
    if (!stripped) continue;
    if (stripped.startsWith('[')) {
      const isArr = stripped.startsWith('[[') && stripped.endsWith(']]');
      const isTbl = !isArr && stripped.endsWith(']');
      if (!isArr && !isTbl) return { ...result, ok: false, error: 'line ' + (i + 1) + ': invalid TOML section header' };
      const parsedSec = parseDottedKey(isArr ? stripped.slice(2, -2) : stripped.slice(1, -1));
      if (!parsedSec) return { ...result, ok: false, error: 'line ' + (i + 1) + ': invalid TOML section header' };
      sectionParts = parsedSec;
      continue;
    }
    const kv = splitKeyValue(stripped);
    if (!kv) return { ...result, ok: false, error: 'line ' + (i + 1) + ': expected key = value' };
    const keyParts = parseDottedKey(kv[0]);
    if (!keyParts) return { ...result, ok: false, error: 'line ' + (i + 1) + ': invalid key ' + kv[0].trim() };
    let val = kv[1].trim();
    let openTriple = sc.openTriple;
    while (openTriple && i + 1 < lines.length) {
      const next = stripCommentAware(lines[++i], openTriple);
      if (next.error) return { ...result, ok: false, error: 'line ' + (i + 1) + ': ' + next.error };
      val += '\n' + next.text;
      openTriple = next.openTriple;
    }
    if (openTriple) return { ...result, ok: false, error: 'line ' + (i + 1) + ': unterminated multi-line string' };
    if ((val.startsWith('[') && !val.endsWith(']')) || (val.startsWith('{') && !val.endsWith('}'))) {
      const openCh = val[0];
      const closeCh = openCh === '[' ? ']' : '}';
      let depth = 0;
      let q = null;
      const countDepth = (chunk) => {
        for (let k = 0; k < chunk.length; k++) {
          const ch = chunk[k];
          if (q === '"') { if (ch === '\\') { k++; continue; } if (ch === '"') q = null; continue; }
          if (q === "'") { if (ch === "'") q = null; continue; }
          if (ch === '"' || ch === "'") { q = ch; continue; }
          if (ch === openCh) depth++;
          else if (ch === closeCh) depth--;
        }
      };
      countDepth(val);
      while (depth > 0 && i + 1 < lines.length) {
        const next = stripCommentAware(lines[++i], null);
        if (next.error) return { ...result, ok: false, error: 'line ' + (i + 1) + ': ' + next.error };
        const nextChunk = next.text.trim();
        if (!nextChunk) continue;
        val += ' ' + nextChunk;
        countDepth(nextChunk);
      }
      if (depth !== 0) return { ...result, ok: false, error: 'line ' + (i + 1) + ': unclosed ' + (openCh === '[' ? 'array' : 'table') + ' for ' + keyParts.join('.') };
    }
    try {
      for (const [parts, value] of configEntries([...sectionParts, ...keyParts], val)) {
        const [section, key, flag] = parts;
        const field = parts.length !== 2 ? null : section === 'skills' && key === 'paths' ? 'skillsPaths'
          : section === 'plugins' && key === 'enabled' ? 'pluginsEnabled'
          : section === 'plugins' && key === 'disabled' ? 'pluginsDisabled' : null;
        if (field) {
          const parsed = parseTomlStringArray(value);
          if (!parsed.ok) throw new Error(parsed.error);
          result[field] = parsed.value;
        } else if (parts.length === 3 && section === 'compat' && key === 'claude' && ['hooks', 'skills'].includes(flag)) {
          if (!['true', 'false'].includes(value)) throw new Error('expected boolean');
          result[flag === 'hooks' ? 'compatClaudeHooks' : 'compatClaudeSkills'] = value === 'true';
        }
      }
    } catch (e) {
      return { ...result, ok: false, error: 'line ' + (i + 1) + ': ' + e.message };
    }
  }
  return result;
}

export function readGrokConfig(paths) {
  if (!fs.existsSync(paths.grokConfig)) {
    return { exists: false, ok: true, skillsPaths: [], pluginsEnabled: [], pluginsDisabled: [], compatClaudeHooks: null, compatClaudeSkills: null, error: null };
  }
  try {
    const parsed = parseGrokConfig(fs.readFileSync(paths.grokConfig, 'utf8'));
    return { exists: true, ...parsed };
  } catch (e) {
    return { exists: true, ok: false, skillsPaths: [], pluginsEnabled: [], pluginsDisabled: [], compatClaudeHooks: null, compatClaudeSkills: null, error: e.code ?? e.message };
  }
}

export function detectGrok(env = process.env) {
  const bin = which('grok', env);
  if (!bin) return { status: 'missing', version: null, bin: null };
  const r = run(bin, ['--version'], { env, timeout: 10_000 });
  if (r.status !== 0) return { status: 'missing', version: null, bin };
  return { status: 'ok', version: cleanVersion(r.stdout) ?? 'unknown', bin };
}

export function grokVersion(env = process.env) {
  const d = detectGrok(env);
  return d.status === 'ok' ? d.version : null;
}

function splitInlineFields(body) {
  const fields = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i <= body.length; i++) {
    const c = body[i];
    if (quote) {
      if (quote === '"' && c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
    else if ((c === ',' || i === body.length) && !depth) {
      const part = body.slice(start, i).trim();
      if (part) fields.push(part);
      start = i + 1;
    }
  }
  return quote || depth ? null : fields;
}

function pruneInlinePluginsTable(val, plugin) {
  if (!val.startsWith('{') || !val.endsWith('}')) return null;
  const fields = splitInlineFields(val.slice(1, -1));
  if (!fields) return null;
  let changed = false;
  const kept = [];
  for (const field of fields) {
    const kv = splitKeyValue(field);
    const key = kv && parseDottedKey(kv[0]);
    if (key && key.length === 1 && (key[0] === 'enabled' || key[0] === 'disabled')) {
      const parsed = parseTomlStringArray(kv[1].trim());
      if (parsed.ok && parsed.value.includes(plugin)) {
        changed = true;
        const next = parsed.value.filter((x) => x !== plugin);
        if (next.length) kept.push(kv[0].trim() + ' = [' + next.map((x) => JSON.stringify(x)).join(', ') + ']');
        continue;
      }
    }
    kept.push(field);
  }
  if (!changed) return null;
  return kept.length ? '{ ' + kept.join(', ') + ' }' : '';
}

function trailingCommentOf(line) {
  const sc = stripCommentAware(line, null);
  if (sc.error) return '';
  return line.slice(sc.text.length);
}

// Removes a dangling plugin entry (e.g. enabled = ["gsk"]) from ~/.grok/config.toml
// after grok plugin uninstall, preserving comments, other sections, and other plugins.
function scanTomlValueLine(chunk, openTriple, depth) {
  let triple = openTriple;
  let q = null;
  let d = depth;
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i];
    if (triple) {
      if (triple === '"""' && ch === '\\' && i + 1 < chunk.length) { i++; continue; }
      if (chunk.startsWith(triple, i)) { triple = null; i += 2; }
      continue;
    }
    if (q === '"') {
      if (ch === '\\' && i + 1 < chunk.length) { i++; continue; }
      if (ch === '"') q = null;
      continue;
    }
    if (q === "'") {
      if (ch === "'") q = null;
      continue;
    }
    if (ch === '#') break;
    if (chunk.startsWith('"""', i) || chunk.startsWith("'''", i)) {
      triple = chunk.slice(i, i + 3);
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === '[' || ch === '{') d++;
    else if (ch === ']' || ch === '}') d = Math.max(0, d - 1);
  }
  if (q) return { error: 'unterminated string', openTriple: null, depth: d };
  return { error: null, openTriple: triple, depth: d };
}

export function pruneGrokPluginConfig(paths, plugin = PLUGIN, { removeIfEmpty = true } = {}) {
  const file = paths.grokConfig;
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return { changed: false, removed: false };
  const raw = fs.readFileSync(file, 'utf8');
  const parsed = parseGrokConfig(raw);
  if (!parsed.ok) return { changed: false, removed: false };
  if (!parsed.pluginsEnabled.includes(plugin) && !parsed.pluginsDisabled.includes(plugin)) {
    return { changed: false, removed: false };
  }

  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = raw.endsWith('\n');
  const rawLines = raw.split(/\r?\n/);
  const lines = hadTrailingNewline && rawLines[rawLines.length - 1] === '' ? rawLines.slice(0, -1) : rawLines;
  const out = [];
  let sectionParts = [];
  let pluginsHeaderOutIdx = -1;
  let pluginsBodyCount = 0;
  let changed = false;

  const finalizePluginsSection = () => {
    if (pluginsHeaderOutIdx >= 0 && pluginsBodyCount === 0) {
      out[pluginsHeaderOutIdx] = null;
      let j = pluginsHeaderOutIdx + 1;
      while (j < out.length && out[j] !== null && out[j].trim() === '') {
        out[j] = null;
        j++;
      }
      let p = pluginsHeaderOutIdx - 1;
      while (p >= 0 && out[p] === null) p--;
      if (p >= 0 && out[p].trim() === '' && j >= out.length) {
        out[p] = null;
      }
    }
    pluginsHeaderOutIdx = -1;
    pluginsBodyCount = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const sc = stripCommentAware(line, null);
    if (sc.error) return { changed: false, removed: false };
    const stripped = sc.text.trim();
    if (!stripped) {
      if (pluginsHeaderOutIdx >= 0 && line.trim().startsWith('#')) pluginsBodyCount++;
      out.push(line);
      continue;
    }
    if (stripped.startsWith('[')) {
      finalizePluginsSection();
      const isArr = stripped.startsWith('[[') && stripped.endsWith(']]');
      const parsedSec = parseDottedKey(isArr ? stripped.slice(2, -2) : stripped.slice(1, -1));
      if (!parsedSec) return { changed: false, removed: false };
      sectionParts = parsedSec;
      out.push(line);
      if (!isArr && parsedSec.length === 1 && parsedSec[0] === 'plugins') {
        pluginsHeaderOutIdx = out.length - 1;
        pluginsBodyCount = 0;
      }
      continue;
    }

    const kv = splitKeyValue(stripped);
    const keyParts = kv && parseDottedKey(kv[0]);
    if (!kv || !keyParts) {
      return { changed: false, removed: false };
    }

    const fullParts = [...sectionParts, ...keyParts];
    const isPluginArray = fullParts.length === 2 && fullParts[0] === 'plugins' && (fullParts[1] === 'enabled' || fullParts[1] === 'disabled');
    const isPluginInline = fullParts.length === 1 && fullParts[0] === 'plugins' && kv[1].trim().startsWith('{');

    if (!isPluginArray && !isPluginInline) {
      // Preserve untouched TOML value spans verbatim across multiline strings, arrays, and inline tables.
      out.push(line);
      const rawKv = splitKeyValue(line);
      let state = scanTomlValueLine(rawKv ? rawKv[1] : kv[1], null, 0);
      if (state.error) return { changed: false, removed: false };
      while ((state.openTriple || state.depth > 0) && i + 1 < lines.length) {
        const nextLine = lines[++i];
        state = scanTomlValueLine(nextLine, state.openTriple, state.depth);
        if (state.error) return { changed: false, removed: false };
        out.push(nextLine);
      }
      if (state.openTriple || state.depth > 0) return { changed: false, removed: false };
      if (pluginsHeaderOutIdx >= 0) pluginsBodyCount++;
      continue;
    }

    if (sc.openTriple) {
      out.push(line);
      let state = scanTomlValueLine(kv[1], null, 0);
      while (state.openTriple && i + 1 < lines.length) {
        const nextLine = lines[++i];
        state = scanTomlValueLine(nextLine, state.openTriple, state.depth);
        if (state.error) return { changed: false, removed: false };
        out.push(nextLine);
      }
      if (state.openTriple) return { changed: false, removed: false };
      if (pluginsHeaderOutIdx >= 0) pluginsBodyCount++;
      continue;
    }

    let val = kv[1].trim();
    const startIdx = i;
    if ((val.startsWith('[') && !val.endsWith(']')) || (val.startsWith('{') && !val.endsWith('}'))) {
      const openCh = val[0];
      const closeCh = openCh === '[' ? ']' : '}';
      let depth = 0;
      let q = null;
      const countDepth = (chunk) => {
        for (let k = 0; k < chunk.length; k++) {
          const ch = chunk[k];
          if (q === '"') { if (ch === '\\') { k++; continue; } if (ch === '"') q = null; continue; }
          if (q === "'") { if (ch === "'") q = null; continue; }
          if (ch === '"' || ch === "'") { q = ch; continue; }
          if (ch === openCh) depth++;
          else if (ch === closeCh) depth--;
        }
      };
      countDepth(val);
      while (depth > 0 && i + 1 < lines.length) {
        const next = stripCommentAware(lines[++i], null);
        if (next.error || next.openTriple) return { changed: false, removed: false };
        const chunk = next.text.trim();
        if (!chunk) continue;
        val += ' ' + chunk;
        countDepth(chunk);
      }
      if (depth !== 0) return { changed: false, removed: false };
    }

    const indent = line.slice(0, line.length - line.trimStart().length);
    const trail = trailingCommentOf(lines[i]);
    if (isPluginArray) {
      const arr = parseTomlStringArray(val);
      if (arr.ok && arr.value.includes(plugin)) {
        changed = true;
        const next = arr.value.filter((x) => x !== plugin);
        if (next.length) {
          out.push(indent + kv[0].trim() + ' = [' + next.map((x) => JSON.stringify(x)).join(', ') + ']' + trail);
          if (pluginsHeaderOutIdx >= 0) pluginsBodyCount++;
        }
        continue;
      }
    } else if (isPluginInline) {
      const pruned = pruneInlinePluginsTable(val, plugin);
      if (pruned !== null) {
        changed = true;
        if (pruned) out.push(indent + kv[0].trim() + ' = ' + pruned + trail);
        continue;
      }
    }

    for (let k = startIdx; k <= i; k++) out.push(lines[k]);
    if (pluginsHeaderOutIdx >= 0) pluginsBodyCount++;
  }
  finalizePluginsSection();

  if (!changed) return { changed: false, removed: false };
  const kept = out.filter((l) => l !== null);
  if (!kept.some((l) => l.trim().length > 0)) {
    if (removeIfEmpty) {
      fs.rmSync(file, { force: true });
      return { changed: true, removed: true };
    }
    writeFileAtomic(file, '', st.mode & 0o777);
    return { changed: true, removed: false };
  }
  while (kept.length && kept[0].trim() === '') kept.shift();
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  const finalText = kept.join(eol) + eol;
  const check = parseGrokConfig(finalText);
  if (!check.ok || check.pluginsEnabled.includes(plugin) || check.pluginsDisabled.includes(plugin)) {
    return { changed: false, removed: false };
  }
  writeFileAtomic(file, finalText, st.mode & 0o777);
  return { changed: true, removed: false };
}

export function readGrokRegistry(paths, plugin = PLUGIN) {
  const cfg = readGrokConfig(paths);
  if (!fs.existsSync(paths.grokPluginRegistry)) {
    return {
      exists: false,
      readable: cfg.ok,
      error: cfg.ok ? null : 'config.toml: ' + cfg.error,
      entry: null,
      repoKey: null,
      installedPath: null,
      sourcePath: null,
      version: null,
      kindType: null,
      enabled: null,
      config: cfg,
    };
  }
  let doc;
  try {
    doc = readJson(paths.grokPluginRegistry);
  } catch (e) {
    return {
      exists: true,
      readable: false,
      error: paths.grokPluginRegistry + ': ' + (e instanceof SyntaxError ? 'not valid JSON' : e.code ?? e.message),
      entry: null,
      repoKey: null,
      installedPath: null,
      sourcePath: null,
      version: null,
      kindType: null,
      enabled: null,
      config: cfg,
    };
  }
  const repos = doc?.repos && typeof doc.repos === 'object' ? doc.repos : {};
  for (const [repoKey, repo] of Object.entries(repos)) {
    if (!repo?.plugins || !Object.hasOwn(repo.plugins, plugin)) continue;
    const disabled = cfg.ok && cfg.pluginsDisabled.includes(plugin);
    const enabled = !disabled;
    return {
      exists: true,
      readable: cfg.ok,
      error: cfg.ok ? null : 'config.toml: ' + cfg.error,
      entry: repo,
      repoKey,
      installedPath: typeof repo.path === 'string' ? repo.path : null,
      sourcePath: typeof repo.kind?.source_path === 'string' ? repo.kind.source_path : null,
      version: repo.plugins[plugin]?.version ?? null,
      kindType: repo.kind?.type ?? null,
      enabled,
      config: cfg,
    };
  }
  return {
    exists: true,
    readable: cfg.ok,
    error: cfg.ok ? null : 'config.toml: ' + cfg.error,
    entry: null,
    repoKey: null,
    installedPath: null,
    sourcePath: null,
    version: null,
    kindType: null,
    enabled: null,
    config: cfg,
  };
}

export function listGrokInstalledPlugins(paths) {
  if (!fs.existsSync(paths.grokPluginRegistry)) return { ok: true, entries: [], error: null };
  let doc;
  try {
    doc = readJson(paths.grokPluginRegistry);
  } catch (e) {
    return { ok: false, entries: [], error: e instanceof SyntaxError ? 'not valid JSON' : e.code ?? e.message };
  }
  const repos = doc?.repos && typeof doc.repos === 'object' ? doc.repos : {};
  const entries = [];
  for (const [repoKey, repo] of Object.entries(repos)) {
    if (!repo?.plugins || typeof repo.plugins !== 'object') continue;
    for (const [plugin, meta] of Object.entries(repo.plugins)) {
      entries.push({
        repoKey,
        plugin,
        path: typeof repo.path === 'string' ? repo.path : null,
        sourcePath: typeof repo.kind?.source_path === 'string' ? repo.kind.source_path : null,
        version: meta?.version ?? null,
      });
    }
  }
  return { ok: true, entries, error: null };
}

// File-backed check (zero subprocesses): Grok inherits Claude Code's hooks in
// ~/.claude/settings.json whenever Claude hooks are wired and compat.claude.hooks
// is not explicitly turned off.
export function claudeHooksInherited(paths, env = process.env) {
  if (!claude.hooksWired(paths)) return false;
  if (env.GROK_CLAUDE_HOOKS_ENABLED === '0' || env.GROK_CLAUDE_HOOKS_ENABLED === 'false') return false;
  const cfg = readGrokConfig(paths);
  if (cfg.ok && cfg.compatClaudeHooks === false) return false;
  return true;
}

export function grokInspect(env = process.env, timeout = 10_000) {
  const bin = which('grok', env);
  if (!bin) return { ok: false, reason: 'missing', error: 'grok is not on PATH', data: null };
  const r = run(bin, ['inspect', '--json'], { env, cwd: env.HOME, timeout });
  if (r.error?.code === 'ETIMEDOUT' || r.status === -1) return { ok: false, reason: 'timeout', error: 'grok inspect --json timed out', data: null };
  if (r.status !== 0) return { ok: false, reason: 'failed', error: (r.stderr || r.stdout).trim() || 'grok inspect exited ' + r.status, data: null };
  try {
    return { ok: true, reason: null, error: null, data: JSON.parse(r.stdout) };
  } catch {
    return { ok: false, reason: 'invalid_json', error: 'grok inspect --json did not return valid JSON', data: null };
  }
}

export const GROK_SPEC = Object.freeze({
  id: HARNESS_ID,
  label: LABEL,
  binName: 'grok',
  plugin: PLUGIN,
  testedRange: TESTED_RANGE,
  detect: detectGrok,
  readInstalled: readGrokRegistry,
  leftoverPaths: (paths, rec) => [rec?.installed_path, paths.grokPluginRegistry, paths.grokConfig].filter(Boolean),
  validateBundle: (_bin, bundleDir) => {
    const pj = path.join(bundleDir, '.claude-plugin', 'plugin.json');
    if (!fs.existsSync(pj)) return { ok: false, error: 'missing ' + pj };
    return { ok: true };
  },
  installCmd: (bin, bundleDir, env) => ({
    subcommand: 'plugin install <bundle> --trust',
    result: run(bin, ['plugin', 'install', bundleDir, '--trust'], { env, timeout: 120_000 }),
  }),
  updateCmd: (bin, env) => ({
    subcommand: 'plugin update ' + PLUGIN,
    result: run(bin, ['plugin', 'update', PLUGIN], { env, timeout: 120_000 }),
  }),
  uninstallCmd: (bin, env) => ({
    subcommand: 'plugin uninstall ' + PLUGIN,
    result: run(bin, ['plugin', 'uninstall', PLUGIN], { env, timeout: 120_000 }),
  }),
  postUninstall: (paths, opts) => pruneGrokPluginConfig(paths, PLUGIN, opts),
  disableCmd: (bin, env) => ({
    subcommand: 'plugin disable ' + PLUGIN,
    result: run(bin, ['plugin', 'disable', PLUGIN], { env, timeout: 60_000 }),
  }),
  enableCmd: (bin, env) => ({
    subcommand: 'plugin enable ' + PLUGIN,
    result: run(bin, ['plugin', 'enable', PLUGIN], { env, timeout: 60_000 }),
  }),
  doctorInspect(paths, state, env) {
    const rec = state.harnesses?.grok ?? null;
    const warnings = [];
    const inherited = claudeHooksInherited(paths, env);
    const det = detectGrok(env);
    if (det.status !== 'ok') {
      return {
        harness: HARNESS_ID,
        status: 'unverified',
        code: 'GSKILLS_HARNESS_NOT_FOUND',
        cli_version: null,
        tested_range: TESTED_RANGE,
        claude_hooks_inherited: inherited,
        message: 'grok is not on PATH, so Grok Build\'s installed plugin could not be verified.',
        fix: 'Put grok on PATH, then run gskills doctor again.',
        warnings,
      };
    }
    if (!inTestedRange(det.version, TESTED_RANGE)) {
      warnings.push({
        code: 'untested_version',
        message: 'Grok Build ' + det.version + ' is outside the tested range (' + TESTED_RANGE + ').',
      });
    }
    const insp = grokInspect(env, 10_000);
    if (!insp.ok) {
      return {
        harness: HARNESS_ID,
        status: 'unverified',
        code: 'GSKILLS_PLUGIN_INSTALL_FAILED',
        cli_version: det.version,
        tested_range: TESTED_RANGE,
        claude_hooks_inherited: inherited,
        message: 'grok inspect --json failed (' + insp.error + '), so Grok Build\'s active plugin could not be verified.',
        fix: 'Run "grok inspect --json" to see why it failed, then run gskills doctor again.',
        warnings,
      };
    }
    const plugins = Array.isArray(insp.data?.plugins) ? insp.data.plugins : [];
    const active = plugins.find((p) => p?.name === PLUGIN) ?? null;
    if (!active) {
      return {
        harness: HARNESS_ID,
        status: 'mismatch',
        code: 'GSKILLS_DOCTOR_MISMATCH',
        cli_version: det.version,
        tested_range: TESTED_RANGE,
        claude_hooks_inherited: inherited,
        message: 'Grok Build does not list the gskills plugin "' + PLUGIN + '".',
        fix: 'Run install.mjs again from your gskills checkout to reinstall the Grok Build plugin.',
        warnings,
      };
    }
    const activePath = active.path ?? null;
    const reg = readGrokRegistry(paths);
    const winner = activePath && reg.installedPath && realPathOrResolve(activePath) === realPathOrResolve(reg.installedPath)
      ? 'grok-installed-plugin'
      : activePath && realPathOrResolve(activePath).startsWith(realPathOrResolve(paths.marketplace))
        ? 'claude-compat-marketplace'
        : 'other';
    if (winner === 'claude-compat-marketplace') {
      warnings.push({
        code: 'claude_compat_winner',
        message: 'Grok Build is loading gsk from Claude Code\'s marketplace (' + activePath + ') instead of its own installed plugin.',
      });
    }
    const actualDigest = activePath ? installedPackageDigest(activePath) : null;
    const expectedDigest = rec?.package_digest ?? null;
    if (!actualDigest || (expectedDigest && actualDigest !== expectedDigest)) {
      return {
        harness: HARNESS_ID,
        status: 'mismatch',
        code: 'GSKILLS_DOCTOR_MISMATCH',
        cli_version: det.version,
        tested_range: TESTED_RANGE,
        enabled: active.enabled !== false,
        active_path: activePath,
        winner,
        expected_digest: expectedDigest,
        actual_digest: actualDigest,
        claude_hooks_inherited: inherited,
        message: 'Grok Build\'s active plugin copy at ' + (activePath ?? '(unknown)') + ' does not match the bundle this install recorded.',
        fix: 'Run install.mjs again from your gskills checkout to refresh the Grok Build plugin.',
        warnings,
      };
    }
    const expectedSkills = Object.keys(rec?.skill_digests ?? {}).sort();
    const observedSkills = (Array.isArray(insp.data?.skills) ? insp.data.skills : [])
      .filter((s) => s?.source?.type === 'plugin' && s?.source?.plugin_name === PLUGIN)
      .map((s) => s.name)
      .sort();
    if (active.enabled !== false && JSON.stringify(observedSkills) !== JSON.stringify(expectedSkills)) {
      return {
        harness: HARNESS_ID,
        status: 'mismatch',
        code: 'GSKILLS_DOCTOR_MISMATCH',
        cli_version: det.version,
        tested_range: TESTED_RANGE,
        enabled: true,
        active_path: activePath,
        winner,
        expected_skills: expectedSkills.length,
        observed_skills: observedSkills.length,
        claude_hooks_inherited: inherited,
        message: 'Grok Build reports ' + observedSkills.length + ' active gsk skills; expected ' + expectedSkills.length + '.',
        fix: 'Run install.mjs again from your gskills checkout to refresh the Grok Build plugin.',
        warnings,
      };
    }
    return {
      harness: HARNESS_ID,
      status: active.enabled === false ? 'disabled' : 'ok',
      code: null,
      cli_version: det.version,
      tested_range: TESTED_RANGE,
      enabled: active.enabled !== false,
      active_path: activePath,
      winner,
      package_digest: actualDigest,
      skills_count: active.enabled === false ? expectedSkills.length : observedSkills.length,
      claude_hooks_inherited: inherited,
      message: active.enabled === false
        ? 'Grok Build plugin gsk matches its recorded digest (currently disabled by user).'
        : 'Grok Build plugin gsk is active and matches its recorded digest.',
      warnings,
    };
  },
});
