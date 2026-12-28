// Reads the newest sessions of Claude Code, Codex and OpenClaw as one plain list of events. Changes nothing.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { hasTable, openStore, parse } from '../../../lib/openclaw-runs.mjs';

const list = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
const linesOf = (file) => fs.readFileSync(file, 'utf8').split('\n').map((line) => (line ? parse(line) : null)).filter(Boolean);
const newest = (files) => files.map((file) => ({ file, at: fs.statSync(file).mtimeMs })).sort((a, b) => b.at - a.at);
const flat = (x) => (typeof x === 'string' ? x : Array.isArray(x) ? x.map(flat).filter(Boolean).join('\n') : x && typeof x === 'object' ? flat(x.text ?? x.content ?? x.output ?? '') : '');

// The exit code a tool wrote into its result, in the wordings of the three programs.
export function exitIn(text) {
  const found = [...text.matchAll(/(?:exit(?:ed)?(?: with)?(?: status)?(?: code)?|"exit_?code"\s*:|exitCode\s*:)\s*[:=]?\s*(\d{1,3})\b/gi)].at(-1);
  return found ? Number(found[1]) : null;
}

const commandOf = (input) => { const c = input?.command ?? input?.cmd ?? input?.script ?? input?.code; return Array.isArray(c) ? c.join(' ') : typeof c === 'string' ? c : ''; };
const fileOf = (input) => input?.file_path ?? input?.path ?? input?.notebook_path ?? input?.filePath ?? '';

class Session {
  constructor(program, file) { Object.assign(this, { program, file, events: [], folder: null, runs: new Map() }); }
  ask(at) { if (this.events.at(-1)?.kind !== 'ask') this.events.push({ kind: 'ask', at }); }
  say(at, text) { if (text.trim()) this.events.push({ kind: 'say', at, text }); }
  run(at, id, name, input) {
    const files = [fileOf(input), ...[...(typeof input === 'string' ? input : input?.patch ?? input?.input ?? '').toString().matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1])].filter((f) => typeof f === 'string' && f);
    const event = { kind: 'run', at, name, command: commandOf(input), files, ok: null, exit: null, result: '' };
    this.events.push(event);
    if (id) this.runs.set(id, event);
  }
  result(at, id, text, failed, exit) {
    const event = this.runs.get(id);
    if (!event) return;
    event.end = at;
    event.result = text;
    event.exit = exit ?? (event.command || failed ? exitIn(text) : null);
    event.ok = event.exit !== null ? event.exit === 0 && !failed : !failed;
  }
  get at() { return this.events.at(-1)?.at ?? 0; }
}

function readClaudeCode(file) {
  const s = new Session('Claude Code', file);
  for (const line of linesOf(file)) {
    if (line.isSidechain || line.isMeta) continue;
    s.folder = line.cwd ?? s.folder;
    const at = Date.parse(line.timestamp);
    const content = line.message?.content;
    if (line.type === 'assistant') for (const c of Array.isArray(content) ? content : []) { if (c.type === 'text') s.say(at, c.text); else if (c.type === 'tool_use') s.run(at, c.id, c.name, c.input); }
    if (line.type !== 'user') continue;
    const results = (Array.isArray(content) ? content : []).filter((c) => c.type === 'tool_result');
    for (const c of results) s.result(at, c.tool_use_id, flat(c.content), Boolean(c.is_error));
    if (!results.length) s.ask(at);
  }
  return s;
}

function readCodex(file) {
  const s = new Session('Codex', file);
  for (const line of linesOf(file)) {
    const p = line.payload ?? {};
    const at = Date.parse(line.timestamp);
    if (line.type === 'session_meta') { s.folder = p.cwd; if (p.thread_source === 'subagent' || p.source?.subagent) return null; }
    if (line.type === 'event_msg' && p.type === 'user_message') s.ask(at);
    if (line.type !== 'response_item') continue;
    if (p.type === 'message' && p.role === 'assistant') s.say(at, flat(p.content));
    else if (p.type === 'function_call') s.run(at, p.call_id, p.name, parse(p.arguments) ?? {});
    else if (p.type === 'custom_tool_call') s.run(at, p.call_id, p.name, p.name === 'apply_patch' ? p.input : { command: p.input });
    else if (p.type === 'local_shell_call') s.run(at, p.call_id, 'shell', p.action);
    else if (/_call_output$/.test(p.type ?? '')) s.result(at, p.call_id, flat(p.output) || JSON.stringify(p.output ?? ''), false, parse(typeof p.output === 'string' ? p.output : '')?.metadata?.exit_code);
  }
  return s;
}

function openClawEvent(s, event) {
  if (event?.type === 'session') s.folder = event.cwd ?? s.folder;
  const m = event?.type === 'message' ? event.message : null;
  if (!m) return;
  const at = Date.parse(event.timestamp) || m.timestamp;
  if (m.role === 'user') s.ask(at);
  else if (m.role === 'assistant') for (const c of Array.isArray(m.content) ? m.content : [{ type: 'text', text: flat(m.content) }]) { if (c.type === 'text') s.say(at, c.text ?? ''); else if (c.type === 'toolCall') s.run(at, c.id, c.name, c.arguments); }
  else if (m.role === 'toolResult') s.result(at, m.toolCallId, flat(m.content), Boolean(m.isError) || ['error', 'failed'].includes(m.details?.status), Number.isInteger(m.details?.exitCode) ? m.details.exitCode : null);
}

async function readOpenClaw(dir, since) {
  const found = [];
  for (const agent of list(path.join(dir, 'agents')).filter((a) => a.isDirectory())) {
    const base = path.join(dir, 'agents', agent.name);
    const db = path.join(base, 'agent', 'openclaw-agent.sqlite');
    if (fs.existsSync(db)) {
      const store = await openStore(db);
      try {
        if (hasTable(store, 'transcript_events')) {
          for (const { session_id: id } of store.sql('select session_id, max(created_at) as at from transcript_events group by session_id having at >= ? order by at desc limit 40').all(since)) {
            const s = new Session('OpenClaw', id);
            for (const row of store.sql('select * from transcript_events where session_id = ? order by seq').iterate(id)) openClawEvent(s, row.event_json ? parse(row.event_json) : row.event_zstd && zlib.zstdDecompressSync ? parse(zlib.zstdDecompressSync(row.event_zstd).toString('utf8')) : null);
            found.push(s);
          }
        }
      } finally { store.close(); }
    }
    for (const { file, at } of newest(list(path.join(base, 'sessions')).filter((f) => f.name.endsWith('.jsonl') && !f.name.includes('.trajectory')).map((f) => path.join(base, 'sessions', f.name))).slice(0, 40)) {
      if (at < since) continue;
      const s = new Session('OpenClaw', file);
      for (const line of linesOf(file)) openClawEvent(s, line);
      found.push(s);
    }
  }
  return found;
}

const codexFiles = (dir, depth = 0) => list(dir).flatMap((e) => (e.isDirectory() && depth < 4 ? codexFiles(path.join(dir, e.name), depth + 1) : /^rollout-.*\.jsonl$/.test(e.name) ? [path.join(dir, e.name)] : []));

// The newest sessions first. `notes` says what could not be read.
export async function readSessions({ dirs, since, count, program }) {
  const sessions = [];
  const notes = [];
  const want = (name) => !program || program === name;
  const files = {
    'Claude Code': want('claude-code') ? list(path.join(dirs.claude, 'projects')).filter((d) => d.isDirectory()).flatMap((d) => list(path.join(dirs.claude, 'projects', d.name)).filter((f) => f.name.endsWith('.jsonl')).map((f) => path.join(dirs.claude, 'projects', d.name, f.name))) : [],
    Codex: want('codex') ? codexFiles(path.join(dirs.codex, 'sessions')) : [],
  };
  for (const [name, read] of [['Claude Code', readClaudeCode], ['Codex', readCodex]]) {
    for (const { file } of newest(files[name]).filter((f) => f.at >= since).slice(0, count * 2)) {
      try { const s = read(file); if (s?.events.length) sessions.push(s); } catch { notes.push(`One ${name} session could not be read.`); }
    }
  }
  if (want('openclaw')) try { sessions.push(...await readOpenClaw(dirs.openclaw, since)); } catch (error) { notes.push(`OpenClaw's sessions could not be read: ${error.message}.`); }
  return { sessions: sessions.filter((s) => s.events.some((e) => e.kind === 'say')).sort((a, b) => b.at - a.at).slice(0, count), notes };
}
