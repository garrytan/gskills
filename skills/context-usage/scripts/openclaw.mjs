// Reads what OpenClaw puts before the first message, from the report it keeps with each conversation. Changes nothing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { Uses, eachLine, familyOf, list, missingPointers, parse, readJson, readText, skillFiles, tokensOf, toolExtra } from './shared.mjs';

// The characters around each tool definition that OpenClaw's own counts leave out.
const PER_TOOL = 55;
const SIDE = /:(cron|subagent|hook|heartbeat|acp|dreaming)[:-]/;
const CORE = new Set([undefined, null, '', 'core']);

async function open(file) {
  let sqlite;
  try { sqlite = await import('node:sqlite'); } catch { throw new Error('OpenClaw keeps its history in SQLite: run this with Node.js 22.13 or newer'); }
  let temp = null;
  let target = file;
  if (fs.existsSync(`${file}-wal`)) {
    // Without its -shm file SQLite would have to create one, so read a copy instead.
    if (!fs.existsSync(`${file}-shm`)) {
      temp = fs.mkdtempSync(path.join(os.tmpdir(), 'context-usage-'));
      target = path.join(temp, 'copy.sqlite');
      fs.copyFileSync(file, target);
      fs.copyFileSync(`${file}-wal`, `${target}-wal`);
    }
  } else {
    const url = pathToFileURL(file);
    url.searchParams.set('immutable', '1');
    target = url.href;
  }
  const db = new sqlite.DatabaseSync(target, { readOnly: true });
  return { db, has: (table) => db.prepare("select 1 from sqlite_master where type='table' and name=?").get(table) !== undefined, close() { db.close(); if (temp) fs.rmSync(temp, { recursive: true, force: true }); } };
}

const unpack = (row) => (row.event_json ? parse(row.event_json) : row.event_zstd && zlib.zstdDecompressSync ? parse(zlib.zstdDecompressSync(row.event_zstd).toString('utf8')) : null);

function* storedEvents(store, where, value) {
  if (store.has('transcript_events')) for (const row of store.db.prepare(`select * from transcript_events where ${where} order by session_id, seq`).iterate(value)) yield { session: row.session_id, event: unpack(row) };
}

function* archivedEvents(store, since) {
  if (!store.has('session_transcript_archives')) return;
  for (const a of store.db.prepare('select session_id, encoding, archive_blob from session_transcript_archives where created_at >= ?').iterate(since)) {
    if (a.encoding === 'zstd' && !zlib.zstdDecompressSync) continue;
    const text = Buffer.from(a.encoding === 'zstd' ? zlib.zstdDecompressSync(a.archive_blob) : a.archive_blob).toString('utf8');
    for (const line of text.split('\n')) if (line) yield { session: a.session_id, event: parse(line) };
  }
}

// Newer versions keep the report in a table of its own, older ones with the conversation, and the oldest in a file.
function reportsOf(store, dir) {
  const found = [];
  const put = (key, report, skills) => { if (report?.systemPrompt) found.push({ key, report, skills }); };
  if (store?.has('session_entry_snapshots')) {
    const rows = Map.groupBy(store.db.prepare("select session_key, field, value_json from session_entry_snapshots where field in ('systemPromptReport', 'skillsSnapshot')").all(), (r) => r.session_key);
    for (const [key, fields] of rows) put(key, parse(fields.find((f) => f.field === 'systemPromptReport')?.value_json ?? ''), parse(fields.find((f) => f.field === 'skillsSnapshot')?.value_json ?? ''));
  }
  for (const table of ['session_nodes', 'session_entries']) {
    if (found.length || !store?.has(table)) continue;
    for (const r of store.db.prepare(`select session_key, entry_json from ${table}`).iterate()) { const e = parse(r.entry_json); put(r.session_key, e?.systemPromptReport, e?.skillsSnapshot); }
  }
  if (!found.length) for (const [key, e] of Object.entries(readJson(path.join(dir, 'sessions', 'sessions.json')) ?? {})) put(key, e?.systemPromptReport, e?.skillsSnapshot);
  return found;
}

const promptOf = (event) => { const u = event?.message?.role === 'assistant' ? event.message.usage : null; return u ? (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) : 0; };

function readUses(event, uses) {
  if (event?.type !== 'message' || event.message?.role !== 'assistant' || !Array.isArray(event.message.content)) return;
  const at = Date.parse(event.timestamp);
  for (const c of event.message.content) {
    if (c.type !== 'toolCall') continue;
    const args = c.arguments ?? {};
    const name = c.name === 'dispatch_action' && args.id ? args.id : c.name;
    uses.add(`tool ${name}`, at, c.id);
    if (name === 'gskills_read' || name === 'skills_read') uses.add(`file ${(args.args ?? args).id ?? ''}`, at, c.id);
    for (const s of skillFiles(JSON.stringify(args))) uses.add(`file ${s}`, at, c.id);
  }
}

export async function readOpenClaw({ dir, home, since, now, agent }) {
  const agents = list(path.join(dir, 'agents')).filter((a) => a.isDirectory()).map((a) => a.name);
  if (!agents.length) return null;
  const stores = new Map();
  try {
    let best = null;
    let others = 0;
    for (const name of agents) {
      const base = path.join(dir, 'agents', name);
      const file = path.join(base, 'agent', 'openclaw-agent.sqlite');
      const store = fs.existsSync(file) ? await open(file) : null;
      stores.set(name, store);
      const reports = reportsOf(store, base).filter((r) => !SIDE.test(r.key)).sort((a, b) => (b.report.generatedAt ?? 0) - (a.report.generatedAt ?? 0));
      if (!reports.length) continue;
      if (agent && name !== agent) { others += 1; continue; }
      if (!best || reports[0].report.generatedAt > best.report.generatedAt) { if (best) others += 1; best = { ...reports[0], name, base, store }; } else others += 1;
    }
    if (!best) return { program: 'OpenClaw', empty: agent ? 'that agent has no conversation with a report of its first request' : 'it keeps no report of a first request here yet' };

    const uses = new Uses();
    const history = { sessions: 0, first: now };
    const seen = new Set();
    const count = ({ session, event }) => {
      readUses(event, uses);
      const at = Date.parse(event?.timestamp);
      if (event?.message?.role === 'assistant' && at >= since) { seen.add(session); history.first = Math.min(history.first, at); }
    };
    let reported = 0;
    if (best.store) {
      for (const { event } of storedEvents(best.store, 'session_id = ?', best.report.sessionId)) { reported = promptOf(event); if (reported) break; }
      for (const row of storedEvents(best.store, 'created_at >= ?', since)) count(row);
      for (const row of archivedEvents(best.store, since)) count(row);
    }
    for (const f of list(path.join(best.base, 'sessions')).filter((e) => e.name.endsWith('.jsonl') && !e.name.includes('.trajectory'))) {
      const file = path.join(best.base, 'sessions', f.name);
      const wanted = f.name.startsWith(best.report.sessionId);
      if (!wanted && fs.statSync(file).mtimeMs < since) continue;
      await eachLine(file, (event) => { if (wanted && !reported) reported = promptOf(event); if (Date.parse(event.timestamp) >= since) count({ session: f.name, event }); });
    }
    history.sessions = seen.size;
    const stateFile = path.join(dir, 'state', 'openclaw.sqlite');
    if (fs.existsSync(stateFile)) {
      const state = await open(stateFile);
      try { if (state.has('skill_usage')) for (const r of state.db.prepare('select skill_name, use_count from skill_usage where last_used_at_ms >= ?').all(since)) uses.atLeast(`file ${r.skill_name}`, 1); } finally { state.close(); }
    }
    return measure(best, { dir, home, uses, history, reported, others });
  } finally { for (const s of stores.values()) s?.close(); }
}

// The plugins the person put in. The others come with OpenClaw.
function addedPlugins(dir) {
  const settings = readJson(path.join(dir, 'openclaw.json')) ?? {};
  const names = [...list(path.join(dir, 'extensions')), ...list(path.join(dir, 'npm', 'projects')), ...list(path.join(dir, 'git'))].map((e) => e.name).concat((settings.plugins?.load?.paths ?? []).map((p) => path.basename(p)));
  return (name) => names.some((n) => n.includes(name));
}

function measure({ report, skills }, { dir, home, uses, history, reported, others }) {
  const family = familyOf(`${report.provider} ${report.model}`);
  const tokens = (chars, kind = 'text') => tokensOf(chars, kind, family);
  const cwd = report.workspaceDir ?? home;
  const parts = [];
  const texts = [];
  let own = tokens(Math.max(0, (report.systemPrompt.nonProjectContextChars ?? 0) - (report.skills?.promptChars ?? 0)));
  let inFiles = 0;

  for (const f of report.injectedWorkspaceFiles ?? []) {
    inFiles += f.injectedChars ?? 0;
    const part = { kind: /^memory\.md$/i.test(f.name) ? 'memory' : 'instructions', name: f.path ?? f.name, tokens: tokens(f.injectedChars ?? 0) };
    if (f.missing) part.absent = true;
    if (f.truncated) part.cutTo = [f.injectedChars, f.rawChars];
    const content = f.missing ? null : readText(part.name);
    if (content) {
      texts.push({ part, text: f.truncated ? content.slice(0, f.injectedChars) : content });
      Object.assign(part, missingPointers(content, part.name, { home, cwd }));
    }
    parts.push(part);
  }
  own += tokens(Math.max(0, (report.systemPrompt.projectContextChars ?? inFiles) - inFiles));

  const places = new Map([...(skills?.prompt ?? '').matchAll(/<name>([^<]+)<\/name>[\s\S]*?<location>([^<]+)<\/location>/g)].map((m) => [m[1], m[2]]));
  for (const s of skills?.skills ?? []) if (s?.source?.filePath) places.set(s.name, s.source.filePath);
  const groups = { program: [], own: [] };
  for (const e of report.skills?.entries ?? []) {
    const at = places.get(e.name) ?? '';
    const shipped = /node_modules[\\/]openclaw[\\/]|[\\/]plugin-skills[\\/]/.test(at);
    groups[shipped ? 'program' : 'own'].push({ name: e.name, tokens: tokens(e.blockChars ?? 0, 'skills'), uses: uses.count(`file ${path.basename(path.dirname(at || `${e.name}/x`))}`), nameOnly: (e.blockChars ?? 0) <= e.name.length + 8 });
  }
  const listed = Object.values(groups).flat().reduce((n, i) => n + i.tokens, 0);
  own += Math.max(0, tokens(report.skills?.promptChars ?? 0, 'skills') - listed);
  for (const [source, items] of Object.entries(groups)) if (items.length) parts.push({ kind: 'skills', source, tokens: items.reduce((n, i) => n + i.tokens, 0), items });

  const installed = addedPlugins(dir);
  const tools = new Map();
  for (const t of report.tools?.entries ?? []) {
    const size = tokens((t.summaryChars ?? 0) + (t.schemaChars ?? 0) + PER_TOOL, 'tools');
    if (t.source !== 'mcp' && CORE.has(t.sourceName)) { own += size; continue; }
    const key = `${t.source === 'mcp' ? 'server' : 'plugin'} ${t.serverName ?? t.sourceName}`;
    const g = tools.get(key) ?? { tokens: 0, tools: 0, uses: 0 };
    tools.set(key, { tokens: g.tokens + size, tools: g.tools + 1, uses: g.uses + uses.count(`tool ${t.name}`) });
  }
  if (report.tools?.entries?.length) own += toolExtra(family);
  for (const [key, g] of tools) { const [kind, name] = key.split(/ (.*)/s); parts.push({ kind, name, ...g, ...(kind === 'plugin' && !installed(name) ? { source: 'program' } : {}) }); }

  const turn = (report.currentTurn?.modelOnlyPromptChars ?? 0) + (report.currentTurn?.runtimeContextChars ?? 0);
  if (turn) parts.push({ kind: 'hooks', when: 'last', from: [], tokens: tokens(turn) });
  parts.push({ kind: 'program', tokens: own });
  return { program: 'OpenClaw', model: `${report.provider}/${report.model}`, at: report.generatedAt, cwd, reported, parts, texts, problems: [], history, others };
}
