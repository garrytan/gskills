// Reads what OpenClaw puts before the first message, from the report it keeps with each conversation. Changes nothing.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { eventsFrom, hasTable, openStore, seqSince, sessionsSince } from '../../../lib/openclaw-runs.mjs';
import { Uses, eachLine, familyOf, list, missingPointers, parse, readJson, readText, skillFiles, tokensOf, toolExtra } from './shared.mjs';

// The characters around each tool definition that OpenClaw's own counts leave out.
const PER_TOOL = 55;
const SIDE = /:(cron|subagent|hook|heartbeat|acp|dreaming)[:-]/;
const CORE = new Set([undefined, null, '', 'core']);

// OpenClaw packs a conversation it clears into one block. One is unpacked at a time.
function* archivedEvents(store, since) {
  if (!hasTable(store, 'session_transcript_archives')) return;
  for (const a of store.sql('select rowid as id, session_id, encoding from session_transcript_archives where created_at >= ?').all(since)) {
    if (a.encoding === 'zstd' && !zlib.zstdDecompressSync) continue;
    const { archive_blob: blob } = store.sql('select archive_blob from session_transcript_archives where rowid = ?').get(a.id) ?? {};
    if (!blob) continue;
    const text = Buffer.from(a.encoding === 'zstd' ? zlib.zstdDecompressSync(blob) : blob);
    for (let from = 0, to; from < text.length; from = to + 1) {
      to = text.indexOf(10, from);
      if (to < 0) to = text.length;
      if (to > from) yield { session: a.session_id, event: parse(text.toString('utf8', from, to)) };
    }
  }
}

// Newer versions keep the report of the latest request in a table of its own, older ones with the conversation, and the oldest in a file.
// Thousands of reports are too much to hold, so this gives only when each was made, and `load` for the one that is wanted.
const PLACES = [['session_entry_snapshots', 'value_json', "field = 'systemPromptReport'", '$'], ['session_nodes', 'entry_json', '1', '$.systemPromptReport'], ['session_entries', 'entry_json', '1', '$.systemPromptReport']];
function reportsOf(store, base) {
  for (const [table, column, only, at] of PLACES) {
    if (!store || !hasTable(store, table)) continue;
    const facts = store.sql(`select json_type(${column}, '${at}.systemPrompt') as found, json_extract(${column}, '${at}.generatedAt') as made, json_extract(${column}, '${at}.sessionId') as session from ${table} where session_key = ? and ${only} and json_valid(${column})`);
    const load = (key) => {
      const field = (name) => parse(store.sql('select value_json from session_entry_snapshots where session_key = ? and field = ?').get(key, name)?.value_json ?? '');
      if (table === 'session_entry_snapshots') return { report: field('systemPromptReport'), skills: field('skillsSnapshot') };
      const entry = parse(store.sql(`select entry_json from ${table} where session_key = ?`).get(key)?.entry_json ?? '');
      return { report: entry?.systemPromptReport, skills: entry?.skillsSnapshot };
    };
    const found = store.sql(`select session_key from ${table} where ${only}`).all().filter((r) => !SIDE.test(r.session_key)).map((r) => ({ key: r.session_key, ...facts.get(r.session_key) })).filter((r) => r.found);
    if (found.length) return found.map((r) => ({ made: r.made ?? 0, session: r.session, load: () => load(r.key) }));
  }
  return Object.entries(readJson(path.join(base, 'sessions', 'sessions.json')) ?? {}).filter(([key, e]) => !SIDE.test(key) && e?.systemPromptReport?.systemPrompt)
    .map(([, e]) => ({ made: e.systemPromptReport.generatedAt ?? 0, session: e.systemPromptReport.sessionId, load: () => ({ report: e.systemPromptReport, skills: e.skillsSnapshot }) }));
}

// The tokens of one request. 0 when the log has none, or only the sum of all requests of a turn, as for programs OpenClaw starts itself.
function promptOf({ usage: u, api, provider }) {
  const sum = (u?.input ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0);
  const one = u?.contextUsage?.promptTokens;
  if (u?.contextUsage?.state === 'unavailable' || (one !== undefined && one !== sum)) return 0;
  return one === undefined && (api === 'cli' || /-cli$/.test(provider ?? '')) ? 0 : sum;
}

// OpenClaw clears and packs older messages, so the first answer that is still there need not be the first there was.
// An answer counts only when the log goes back without a gap to where the conversation began: its first line, or a reset that kept nothing.
function firstRequest() {
  let last;
  const s = { at: 0, reported: 0, next(event) {
    if (last === undefined) {
      last = event?.type === 'session' && !event.parentSession ? null : event?.type === 'reset' && !event.firstKeptEntryId ? event.id : undefined;
      return last !== undefined;
    }
    if (!event?.id || (event.parentId ?? null) !== last || ['compaction', 'branch_summary', 'reset'].includes(event.type) || event.message?.role === 'toolResult') return false;
    last = event.id;
    if (event.message?.role !== 'assistant') return true;
    Object.assign(s, { reported: promptOf(event.message), at: Date.parse(event.timestamp) });
    return false;
  } };
  return s;
}

async function findFirst(store, base, session, since) {
  if (store && hasTable(store, 'transcript_events')) {
    const resets = hasTable(store, 'transcript_event_identities') ? store.sql("select seq from transcript_event_identities where session_id = ? and event_type = 'reset' order by seq desc").all(session) : [];
    for (const { seq } of [...resets, { seq: 0 }]) {
      const first = firstRequest();
      for (const event of eventsFrom(store, session, seq)) if (!first.next(event)) break;
      if (first.reported) return first.at >= since ? first : null;
    }
  }
  for (const file of sessionFiles(base).filter((f) => path.basename(f).startsWith(session))) {
    const first = firstRequest();
    await eachLine(file, (event) => first.next(event));
    if (first.reported && first.at >= since) return first;
  }
  return null;
}

const sessionFiles = (base) => list(path.join(base, 'sessions')).filter((e) => e.name.endsWith('.jsonl') && !e.name.includes('.trajectory')).map((e) => path.join(base, 'sessions', e.name));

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
      const store = fs.existsSync(file) ? await openStore(file) : null;
      stores.set(name, store);
      const reports = reportsOf(store, base).sort((a, b) => b.made - a.made);
      if (!reports.length) continue;
      if (agent && name !== agent) { others += 1; continue; }
      if (best) others += 1;
      if (!best || reports[0].made > best.reports[0].made) best = { reports, base, store };
    }
    if (!best) return { program: 'OpenClaw', empty: agent ? 'that agent has no conversation with a report of its first request' : 'it keeps no report of a first request here yet' };
    const { store, base, reports } = best;
    let chosen = reports[0];
    let first = null;
    for (const r of reports) {
      if (r.made < since) break;
      first = await findFirst(store, base, r.session, since);
      if (first) { chosen = r; break; }
    }

    const uses = new Uses();
    const history = { sessions: 0, first: now };
    const seen = new Set();
    const count = (session, event) => {
      const at = Date.parse(event?.timestamp);
      if (!(at >= since)) return;
      readUses(event, uses);
      if (event.message?.role === 'assistant') { seen.add(session); history.first = Math.min(history.first, at); }
    };
    if (store) {
      if (hasTable(store, 'transcript_events')) for (const { id } of sessionsSince(store, since)) for (const event of eventsFrom(store, id, seqSince(store, id, since), { answers: true })) count(id, event);
      for (const { session, event } of archivedEvents(store, since)) count(session, event);
    }
    for (const file of sessionFiles(base)) if (fs.statSync(file).mtimeMs >= since) await eachLine(file, (event) => { count(path.basename(file), event); });
    history.sessions = seen.size;
    const stateFile = path.join(dir, 'state', 'openclaw.sqlite');
    if (fs.existsSync(stateFile)) {
      const state = await openStore(stateFile);
      try { if (hasTable(state, 'skill_usage')) for (const r of state.sql('select skill_name from skill_usage where last_used_at_ms >= ?').all(since)) uses.atLeast(`file ${r.skill_name}`, 1); } finally { state.close(); }
    }
    return measure(chosen.load(), { dir, home, uses, history, first, others });
  } finally { for (const s of stores.values()) s?.close(); }
}

// The plugins the person put in. The others come with OpenClaw.
function addedPlugins(dir) {
  const settings = readJson(path.join(dir, 'openclaw.json')) ?? {};
  const names = [...list(path.join(dir, 'extensions')), ...list(path.join(dir, 'npm', 'projects')), ...list(path.join(dir, 'git'))].map((e) => e.name).concat((settings.plugins?.load?.paths ?? []).map((p) => path.basename(p)));
  return (name) => names.some((n) => n.includes(name));
}

function measure({ report, skills }, { dir, home, uses, history, first, others }) {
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
  return { program: 'OpenClaw', model: `${report.provider}/${report.model}`, at: first?.at ?? report.generatedAt, sizesAt: report.generatedAt, cwd, reported: first?.reported ?? 0, parts, texts, problems: [], history, others };
}
