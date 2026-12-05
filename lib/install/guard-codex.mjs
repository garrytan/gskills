import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The Codex half of gskills guard: per-tool approval_mode = "prompt" tables in
// Codex's config.toml, under each MCP server the file defines. Codex refuses to
// start when a table names a server it doesn't define, so the file is read as
// source text with one tokenizer, edited line by line (comments, order and
// spacing stay as they were), compared as parsed TOML before and after, and
// loaded by Codex itself in a private temporary folder before gskills writes it.
// Nothing here prints config text: diagnostics carry a path, a line and column
// and an error kind only.
export const MARK = '# gskills guard';
export const VALIDATE_TIMEOUT = 30_000;
const MODES = ['auto', 'prompt', 'writes', 'approve'];
const UNKNOWN_MODE = 'a value Codex does not accept';
const safeMode = (v) => (typeof v === 'string' && MODES.includes(v) ? v : UNKNOWN_MODE);

// A TOML key as gskills writes it: always a basic string, escaped.
export const quoteKey = (s) => '"' + String(s).replace(/[\\"]/g, (c) => '\\' + c).replace(/[\u0000-\u001f\u007f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '"';
const plain = (s) => /^[A-Za-z0-9_.-]+$/.test(s);
export const label = (server, tool) => server + '/' + tool;
export const target = (server, tool) => 'codex:' + label(server, tool);
const shown = (server, tool) => (plain(server) && plain(tool) ? target(server, tool) : 'codex:<server>/<tool>');
export const headerLine = (server, tool) => '[mcp_servers.' + quoteKey(server) + '.tools.' + quoteKey(tool) + '] ' + MARK;
export const keyLine = (server, tool) => 'approval_mode = "prompt" ' + MARK + ': asks first; gskills guard allow ' + shown(server, tool) + ' stops it; gskills guard sync after removing the server';

class TomlError extends Error {
  constructor(kind, line, column) { super(kind); this.kind = kind; this.line = line; this.column = column; }
}

// The statements of a TOML document: each table header and key/value with the
// lines it starts and ends on (0-based), its key path and, for a key/value, its
// raw value. Comments and blank lines are not statements. Throws a TomlError
// (kind, line, column) on text it can't read.
export function tokenize(text) {
  let pos = 0;
  let line = 0;
  let lineStart = 0;
  const err = (kind) => new TomlError(kind, line + 1, pos - lineStart + 1);
  const at = (s) => text.startsWith(s, pos);
  const nl = () => { line++; pos++; lineStart = pos; };
  const ws = () => { while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t' || (text[pos] === '\r' && text[pos + 1] === '\n'))) pos++; };
  const comment = () => { if (text[pos] === '#') while (pos < text.length && text[pos] !== '\n') pos++; };
  const eol = () => {
    ws(); comment();
    if (pos < text.length && text[pos] !== '\n') throw err('unexpected text after a statement');
    if (pos < text.length) nl();
  };
  const basic = () => {
    pos++;
    let out = '';
    while (pos < text.length && text[pos] !== '"') {
      if (text[pos] === '\n') throw err('unterminated string');
      if (text[pos] === '\\') {
        const c = text[pos + 1];
        const simple = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
        if (c in simple) { out += simple[c]; pos += 2; continue; }
        const m = (c === 'u' ? /^[0-9A-Fa-f]{4}/ : c === 'U' ? /^[0-9A-Fa-f]{8}/ : null)?.exec(text.slice(pos + 2));
        if (!m) throw err('invalid escape');
        out += String.fromCodePoint(parseInt(m[0], 16));
        pos += 2 + m[0].length;
        continue;
      }
      out += text[pos++];
    }
    if (pos >= text.length) throw err('unterminated string');
    pos++;
    return out;
  };
  const literal = () => {
    const end = text.indexOf("'", pos + 1);
    const nlAt = text.indexOf('\n', pos + 1);
    if (end < 0 || (nlAt >= 0 && nlAt < end)) throw err('unterminated string');
    const out = text.slice(pos + 1, end);
    pos = end + 1;
    return out;
  };
  const key = () => {
    const segs = [];
    let quotedLiteral = false;
    for (;;) {
      ws();
      if (text[pos] === '"') segs.push(basic());
      else if (text[pos] === "'") { segs.push(literal()); quotedLiteral = true; }
      else {
        const bare = /[A-Za-z0-9_-]+/y;
        bare.lastIndex = pos;
        if (!bare.test(text)) throw err('invalid key');
        segs.push(text.slice(pos, bare.lastIndex));
        pos = bare.lastIndex;
      }
      ws();
      if (text[pos] !== '.') return { segs, literal: quotedLiteral };
      pos++;
    }
  };
  let multiline = false;
  const value = () => {
    if (at('"""') || at("'''")) {
      const q = text.slice(pos, pos + 3);
      pos += 3;
      for (;;) {
        if (pos >= text.length) throw err('unterminated string');
        if (q === '"""' && text[pos] === '\\') { if (text[pos + 1] === '\n') { pos++; nl(); } else pos += 2; continue; }
        if (at(q)) { pos += 3; let extra = 0; while (extra < 2 && text[pos] === q[0]) { pos++; extra++; } return; }
        if (text[pos] === '\n') { multiline = true; nl(); } else pos++;
      }
    }
    if (text[pos] === '"') return void basic();
    if (text[pos] === "'") return void literal();
    if (text[pos] === '[' || text[pos] === '{') {
      const close = text[pos] === '[' ? ']' : '}';
      pos++;
      for (;;) {
        while (pos < text.length && /[ \t\r\n,]/.test(text[pos])) { if (text[pos] === '\n') nl(); else pos++; }
        if (text[pos] === '#') { comment(); continue; }
        if (pos >= text.length) throw err('unterminated ' + (close === ']' ? 'array' : 'inline table'));
        if (text[pos] === close) { pos++; return; }
        if (close === '}') { key(); ws(); if (text[pos] !== '=') throw err('expected ='); pos++; ws(); }
        value();
      }
    }
    const m = /^[^\s#,\]}]+/.exec(text.slice(pos, pos + 256));
    if (!m) throw err('expected a value');
    pos += m[0].length;
  };
  const stmts = [];
  while (pos < text.length) {
    ws();
    if (text[pos] === '\n') { nl(); continue; }
    if (text[pos] === '#') { comment(); continue; }
    if (pos >= text.length) break;
    const start = line;
    if (text[pos] === '[') {
      const array = text[pos + 1] === '[';
      pos += array ? 2 : 1;
      const k = key();
      if (!at(array ? ']]' : ']')) throw err('unterminated table header');
      pos += array ? 2 : 1;
      stmts.push({ type: 'header', path: k.segs, literal: k.literal, array, start, end: line });
      eol();
      continue;
    }
    const k = key();
    if (text[pos] !== '=') throw err('expected =');
    pos++;
    ws();
    const from = pos;
    multiline = false;
    value();
    stmts.push({ type: 'kv', key: k.segs, literal: k.literal, value: text.slice(from, pos), inline: text[from] === '{', multiline, start, end: line });
    eol();
  }
  return stmts;
}

// What the guard needs from config.toml: each server with its table, where its
// body ends and its tools, the servers defined in ways gskills doesn't edit,
// and tool tables whose server isn't defined (which stop Codex starting).
export function readModel(text) {
  let stmts;
  try { stmts = tokenize(text); } catch (e) {
    if (e instanceof TomlError) return { error: { kind: e.kind, line: e.line, column: e.column } };
    throw e;
  }
  const lines = text.split('\n');
  const servers = new Map();
  const inline = new Set();
  let inlineAll = false;
  const server = (id) => {
    if (!servers.has(id)) servers.set(id, { id, header: null, tools: new Map(), end: -1, last: null });
    return servers.get(id);
  };
  const tool = (s, t) => {
    if (!s.tools.has(t)) s.tools.set(t, { header: null, approval: null, kvs: [], end: -1 });
    return s.tools.get(t);
  };
  let ctx = { kind: 'root' };
  for (const st of stmts) {
    if (st.type === 'header') {
      const p = st.path;
      if (p[0] !== 'mcp_servers') { ctx = { kind: 'other' }; continue; }
      if (p.length === 1) ctx = { kind: 'servers' };
      else if (p.length === 2) {
        const s = server(p[1]);
        if (!s.header) { s.header = st; s.end = st.end; s.gbrain = /^# gbrain setup \(/.test((lines[st.start - 1] ?? '').trim()); }
        s.literal ||= st.literal;
        s.array ||= st.array;
        ctx = { kind: 'server', s };
      } else if (p[2] === 'tools' && p.length === 3) ctx = { kind: 'tools', s: server(p[1]) };
      else if (p[2] === 'tools' && p.length === 4) {
        const t = tool(server(p[1]), p[3]);
        t.header ??= st;
        t.literal ||= st.literal;
        t.end = st.end;
        ctx = { kind: 'tool', t };
      } else { server(p[1]); ctx = { kind: 'other' }; }
      continue;
    }
    if (ctx.kind === 'root') {
      if (st.key[0] === 'mcp_servers') { if (st.key.length === 1) inlineAll = true; else inline.add(st.key[1]); }
    } else if (ctx.kind === 'servers') inline.add(st.key[0]);
    else if (ctx.kind === 'server') {
      ctx.s.end = st.end;
      ctx.s.last = st;
      if (st.key[0] === 'tools') ctx.s.inlineTools = true;
      if (st.key.length === 1 && st.key[0] === 'default_tools_approval_mode') ctx.s.defaultMode = unquote(st.value);
    } else if (ctx.kind === 'tools') tool(ctx.s, st.key[0]).inline = true;
    else if (ctx.kind === 'tool') {
      ctx.t.kvs.push(st);
      ctx.t.end = st.end;
      if (st.key.length === 1 && st.key[0] === 'approval_mode') ctx.t.approval = st;
    }
  }
  if (inlineAll) { try { for (const id of Object.keys(Bun.TOML.parse(text).mcp_servers ?? {})) inline.add(id); } catch {} }
  const defined = (id) => inline.has(id) || Boolean(servers.get(id)?.header && !servers.get(id).array);
  return { lines, servers, inline, inlineAll, defined, crlf: text.includes('\r\n') };
}

function unquote(v) {
  const raw = String(v).trim();
  if (!raw.startsWith('"') && !raw.startsWith("'")) return null;
  try {
    const parsed = Bun.TOML.parse('v = ' + raw);
    return typeof parsed.v === 'string' ? parsed.v : null;
  } catch { return null; }
}

export const lineText = (model, i) => (model.lines[i] ?? '').replace(/\r$/, '');

// Why gskills writes nothing under a server, or null when it can.
export function declined(model, s) {
  if (model.inlineAll || model.inline.has(s.id)) return 'it is defined inline, and gskills edits only [mcp_servers.<id>] tables';
  if (s.array) return 'it is defined as an array of tables';
  if (s.literal) return 'its table name is in single quotes, which gskills does not edit';
  if (s.inlineTools) return 'its tools are set inline or as dotted keys, which gskills does not edit';
  if (s.last?.multiline) return 'its table ends in a multi-line string, where gskills does not insert';
  if (s.gbrain) return 'GBrain\'s setup owns its table and refuses to update it once anything is added under it, so gskills leaves it to GBrain';
  return null;
}

// Whether a recorded entry is still in the file exactly as gskills wrote it.
// codex mcp add and remove write the servers back without comments and with
// keys unquoted, so a recorded entry whose tool still has a one-line
// approval_mode = "prompt" with no comment (alone in a table whose header has
// none, for a table entry) counts too. A line with a comment of the person's
// is theirs.
export function present(model, e) {
  const t = model.servers.get(e.server)?.tools.get(e.tool);
  if (!t?.approval || t.approval.start !== t.approval.end || t.inline || t.literal) return false;
  if (lineText(model, t.approval.start) === e.line) return e.shape !== 'table' || Boolean(t.header && lineText(model, t.header.start) === e.header);
  const bare = (i, re) => re.test(lineText(model, i));
  return bare(t.approval.start, /^\s*(?:approval_mode|"approval_mode"|'approval_mode')\s*=\s*(?:"prompt"|'prompt')\s*$/) && (e.shape !== 'table' || Boolean(t.header && t.kvs.length === 1 && bare(t.header.start, /^\s*\[[^#]*\]\s*$/)));
}

// Tool tables gskills recorded whose server is no longer defined. Codex refuses
// to start on them. clean are unchanged and only gskills' (safe to delete);
// left are every other table under an undefined server, named by line.
export function orphans(model, entries) {
  const clean = [];
  const left = [];
  for (const s of model.servers.values()) {
    if (model.defined(s.id)) continue;
    for (const [name, t] of s.tools) {
      const e = entries.find((x) => x.server === s.id && x.tool === name);
      const ours = e && present(model, e) && e.shape === 'table' && t.kvs.length === 1;
      if (ours) clean.push({ entry: e, lines: [t.header.start, t.approval.start] });
      else if (t.header) left.push({ server: s.id, tool: name, lines: [t.header.start, ...t.kvs.map((k) => k.start)].map((i) => i + 1) });
    }
  }
  return { clean, left };
}

// The edit plan for one file. wanted(server) gives the tool names that should
// ask there and takeover(server, tool) whether gskills guard lock asked gskills
// to take over the person's own approval_mode. Recorded entries no longer
// wanted are removed; a taken-over value is put back as it was.
export function planCodex(model, { entries, wanted, takeover }) {
  const ops = [];
  const add = [];
  const remove = [];
  const honoured = [];
  const gaps = [];
  const overrides = [];
  const keep = [];
  const eol = model.crlf ? '\r' : '';
  const insert = (after, lines, server) => ops.push({ after, lines: lines.map((l) => l + eol), server });
  const recorded = (sid, t) => entries.find((e) => e.server === sid && e.tool === t);
  for (const s of model.servers.values()) {
    if (!model.defined(s.id)) continue;
    const want = wanted(s.id);
    const why = declined(model, s);
    if (why) { if (want.length) gaps.push({ reason: why, server: s.id }); continue; }
    if (s.defaultMode === 'approve' || s.defaultMode === 'auto') overrides.push({ server: s.id, mode: s.defaultMode });
    const tail = [];
    for (const name of want) {
      const e = recorded(s.id, name);
      if (e && present(model, e) && (!e.prior || takeover(s.id, name))) { keep.push(e); continue; }
      if (e && present(model, e)) continue;
      const t = s.tools.get(name);
      if (t?.inline || t?.literal) { gaps.push({ reason: 'your own setting, in a shape gskills does not edit', server: s.id, tool: name }); continue; }
      if (t?.approval) {
        const value = unquote(t.approval.value);
        if (t.approval.start !== t.approval.end) {
          if (value === 'prompt') honoured.push({ server: s.id, tool: name, value: 'prompt' });
          else gaps.push({ reason: 'your own setting, in a shape gskills does not edit', server: s.id, tool: name });
          continue;
        }
        if (takeover(s.id, name) && MODES.includes(value) && value !== 'prompt') {
          const entry = { server: s.id, tool: name, shape: 'key', header: null, line: keyLine(s.id, name), prior: lineText(model, t.approval.start) };
          ops.push({ set: t.approval.start, text: entry.line + eol, server: s.id });
          add.push(entry);
        } else honoured.push({ server: s.id, tool: name, value: safeMode(value) });
        continue;
      }
      if (t?.header) {
        const entry = { server: s.id, tool: name, shape: 'key', header: null, line: keyLine(s.id, name), prior: null };
        insert(t.end, [entry.line], s.id);
        add.push(entry);
        continue;
      }
      const entry = { server: s.id, tool: name, shape: 'table', header: headerLine(s.id, name), line: keyLine(s.id, name), prior: null };
      tail.push(entry.header, entry.line);
      add.push(entry);
    }
    if (tail.length) insert(s.end, tail, s.id);
  }
  for (const id of model.inline) if (!model.servers.get(id)?.header && wanted(id).length) gaps.push({ reason: declined(model, { id }), server: id });
  if (model.inlineAll) gaps.push({ reason: 'mcp_servers is set inline, and gskills edits only [mcp_servers.<id>] tables', server: 'mcp_servers' });
  for (const e of entries) {
    if (keep.includes(e) || add.some((a) => a.server === e.server && a.tool === e.tool)) continue;
    if (!present(model, e)) continue;
    if (!model.defined(e.server)) continue;
    if (wanted(e.server).includes(e.tool) && (!e.prior || takeover(e.server, e.tool))) continue;
    const t = model.servers.get(e.server).tools.get(e.tool);
    if (e.prior) ops.push({ set: t.approval.start, text: e.prior + eol });
    else {
      ops.push({ del: t.approval.start });
      if (e.shape === 'table' && t.kvs.length === 1) ops.push({ del: t.header.start });
    }
    remove.push(e);
  }
  return { ops, add, remove, keep, honoured, gaps, overrides };
}

// The text with the planned line edits made: a set replaces a line, a del
// drops it and lines are inserted after the line named.
export function applyOps(text, ops) {
  const lines = text.split('\n');
  const set = new Map();
  const after = new Map();
  for (const op of ops) {
    if (op.del !== undefined) set.set(op.del, null);
    else if (op.set !== undefined) set.set(op.set, op.text);
    else after.set(op.after, [...(after.get(op.after) ?? []), ...op.lines]);
  }
  const out = [];
  const trailing = text.endsWith('\n');
  if (trailing) lines.pop();
  lines.forEach((l, i) => {
    const s = set.has(i) ? set.get(i) : l;
    if (s !== null) out.push(s);
    if (after.has(i)) out.push(...after.get(i));
  });
  return out.join('\n') + (trailing ? '\n' : '');
}

const canonical = (v) => (v === null || typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v) ? '[' + v.map(canonical).join(',') + ']' : '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}');

// Parses both texts and checks they are the same TOML once the planned
// approval_mode keys (and tables or servers left empty without them) are set
// aside, and that each planned key holds what the plan says. Returns null
// when they are, or why not.
export function sameOutside(before, after, { add = [], remove = [], orphaned = [] }) {
  let a; let b;
  try { a = Bun.TOML.parse(before); } catch { return 'the file before the edit is not TOML gskills can read'; }
  try { b = Bun.TOML.parse(after); } catch { return 'the edited file is not TOML gskills can read'; }
  const get = (doc, e) => doc.mcp_servers?.[e.server]?.tools?.[e.tool]?.approval_mode;
  for (const e of add) if (get(b, e) !== 'prompt') return 'the edit did not set ' + label(e.server, e.tool);
  for (const e of remove) if (get(b, e) !== (e.prior ? priorValue(e.prior) : undefined)) return 'the edit did not take out ' + label(e.server, e.tool);
  const keys = [...add, ...remove, ...orphaned];
  const strip = (doc) => {
    for (const e of keys) {
      const servers = doc.mcp_servers;
      const tools = servers?.[e.server]?.tools;
      if (!tools?.[e.tool]) continue;
      delete tools[e.tool].approval_mode;
      if (!Object.keys(tools[e.tool]).length) delete tools[e.tool];
      if (!Object.keys(tools).length) delete servers[e.server].tools;
      if (orphaned.includes(e) && !Object.keys(servers[e.server]).length) delete servers[e.server];
      if (!Object.keys(servers).length) delete doc.mcp_servers;
    }
    return canonical(doc);
  };
  return strip(a) === strip(b) ? null : 'the edit would change more of the file than gskills\' own lines';
}

const priorValue = (line) => { try { return Bun.TOML.parse(line).approval_mode; } catch { return undefined; } };

export function priorMode(line) {
  if (!line) return null;
  const v = priorValue(line);
  return typeof v === 'string' && MODES.includes(v) ? v : null;
}

// Codex's own reading of a candidate config.toml, in a private temporary
// folder holding nothing but that file: codex features list with CODEX_HOME
// and the working folder there, for at most 30 seconds. It loads the whole
// config the way a session does and, unlike codex mcp list, contacts no MCP
// server. Returns { ok: true },
// { ok: false, config: { kind, line, column, key } } when Codex refused the
// file, or { ok: false, unavailable: { kind, codex, elapsed_ms } } when Codex
// couldn't give an answer. Nothing Codex printed is passed on.
export function codexLoads(text, { env = process.env, bin, timeout = VALIDATE_TIMEOUT } = {}) {
  if (!bin) return { ok: false, unavailable: { kind: 'codex is not on PATH', codex: null, elapsed_ms: 0 } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-codex-check-'));
  const started = Date.now();
  try {
    fs.chmodSync(dir, 0o700);
    fs.writeFileSync(path.join(dir, 'config.toml'), text, { mode: 0o600 });
    const r = spawnSync(bin, ['features', 'list'], { env: { ...env, CODEX_HOME: dir }, cwd: dir, encoding: 'utf8', timeout, killSignal: 'SIGKILL', detached: true, input: '' });
    try { if (r.pid) process.kill(-r.pid, 'SIGKILL'); } catch {}
    const elapsed_ms = Date.now() - started;
    const out = (kind) => ({ ok: false, unavailable: { kind, codex: bin, elapsed_ms } });
    if (r.error?.code === 'ENOENT') return out('codex is not on PATH');
    if (r.error?.code === 'ETIMEDOUT' || (r.signal && elapsed_ms >= timeout)) return out('timed out after ' + Math.round(timeout / 1000) + ' seconds');
    if (r.error) return out('could not start (' + (r.error.code ?? 'error') + ')');
    if (r.signal) return out('stopped by ' + r.signal);
    if (r.status === 0) {
      if (/^\S+\s+.*\s(true|false)\s*$/m.test(String(r.stdout ?? ''))) return { ok: true };
      return out('answered in a way gskills does not recognise');
    }
    const diag = String(r.stderr ?? '');
    if (!/failed to load .*configuration|TOML parse error|config\.toml/i.test(diag)) return out('failed in a way gskills does not recognise');
    return { ok: false, config: configError(diag) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const KINDS = [[/invalid transport/, 'invalid transport'], [/unknown variant/, 'unknown variant'], [/unknown field/, 'unknown field'], [/invalid type/, 'invalid type'], [/duplicate key/, 'duplicate key'], [/TOML parse error|expected|invalid TOML/, 'parse error']];

// The error kind, line, column and key path of a Codex config error, read
// from its message, with no text from the file.
export function configError(diag) {
  const kind = KINDS.find(([re]) => re.test(diag))?.[1] ?? 'config error';
  const lc = /config\.toml:(\d+):(\d+)/.exec(diag) ?? /line (\d+), column (\d+)/.exec(diag);
  const key = /in \x60([A-Za-z0-9_.-]+)\x60/.exec(diag)?.[1] ?? null;
  return { kind, line: lc ? Number(lc[1]) : null, column: lc ? Number(lc[2]) : null, key };
}

export const where = (file, c) => file + (c.line ? ':' + c.line + ':' + c.column : '') + ' (' + c.kind + (c.key ? ' in ' + c.key : '') + ')';

// What gskills can see in the files Codex also loads, beyond the servers it
// guards: ChatGPT apps, plugins, Codex's auto-review, profiles and trusted
// projects that set a guarded tool's approval_mode. Reads only.
export function codexSurroundings(text, names) {
  const gaps = [];
  let doc = {};
  try { doc = Bun.TOML.parse(text || ''); } catch { return gaps; }
  if (doc.features?.apps !== false) gaps.push({ reason: 'ChatGPT apps: not guarded (connectors such as Gmail run with Codex\'s own approvals; features.apps = false turns them off)' });
  const plugins = Object.entries(doc.plugins ?? {}).filter(([, p]) => p?.enabled !== false).map(([id]) => id);
  if (plugins.length) gaps.push({ reason: 'servers from plugins are not guarded: ' + plugins.join(', ') });
  if (doc.approvals_reviewer === 'auto_review') gaps.push({ reason: 'approvals are answered by Codex\'s reviewer, not you (approvals_reviewer = "auto_review")' });
  for (const [id, app] of Object.entries(doc.apps ?? {})) if (app?.approvals_reviewer === 'auto_review') gaps.push({ reason: 'the ChatGPT app ' + id + ' has its approvals answered by Codex\'s reviewer, not you' });
  const setsGuarded = (servers) => Object.entries(servers ?? {}).flatMap(([sid, s]) => [
    ...(s?.default_tools_approval_mode === 'approve' ? [sid + ' (every tool approved)'] : []),
    ...Object.entries(s?.tools ?? {}).filter(([t, v]) => names.includes(t) && v && Object.hasOwn(v, 'approval_mode') && v.approval_mode !== 'prompt').map(([t, v]) => label(sid, t) + ' = ' + safeMode(v.approval_mode)),
  ]);
  for (const [p, prof] of Object.entries(doc.profiles ?? {})) {
    const hits = setsGuarded(prof?.mcp_servers);
    if (hits.length) gaps.push({ reason: 'the profile ' + p + ', when a session selects it, sets ' + hits.join(', ') });
  }
  const userServers = new Set(Object.keys(doc.mcp_servers ?? {}));
  for (const [dir, proj] of Object.entries(doc.projects ?? {})) {
    if (proj?.trust_level !== 'trusted') continue;
    let pdoc;
    const pfile = path.join(dir, '.codex', 'config.toml');
    try {
      const st = fs.statSync(pfile);
      if (!st.isFile() || st.size > 1 << 20) continue;
      pdoc = Bun.TOML.parse(fs.readFileSync(pfile, 'utf8'));
    } catch { continue; }
    const extra = Object.keys(pdoc.mcp_servers ?? {}).filter((s) => !userServers.has(s));
    if (extra.length) gaps.push({ reason: 'servers defined in ' + path.join(dir, '.codex', 'config.toml') + ' are not guarded: ' + extra.join(', ') });
    const hits = setsGuarded(pdoc.mcp_servers);
    if (hits.length) gaps.push({ reason: 'partly locked: overridden in ' + path.join(dir, '.codex', 'config.toml') + ' (' + hits.join(', ') + '); take those settings out of that file to guard them there' });
  }
  return gaps;
}

