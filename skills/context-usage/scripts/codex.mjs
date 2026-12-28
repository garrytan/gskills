// Reads what Codex puts before the first message, from the session files it keeps. Changes nothing.
import fs from 'node:fs';
import path from 'node:path';
import { Uses, commandName, commandsIn, eachLine, familyOf, list, missingInCommand, missingPointers, readJson, readText, skillFiles, tokensOf, toolExtra } from './shared.mjs';

function sessionFiles(root) {
  const found = [];
  const walk = (dir, depth) => { for (const e of list(dir)) { const at = path.join(dir, e.name); if (e.isDirectory() && depth < 4) walk(at, depth + 1); else if (/^rollout-.*\.jsonl$/.test(e.name)) found.push(at); } };
  walk(root, 0);
  return found.map((file) => ({ file, at: fs.statSync(file).mtimeMs })).sort((a, b) => b.at - a.at);
}

async function firstRequest(file) {
  const s = { file, items: [], reported: 0, tools: false };
  await eachLine(file, (line) => {
    const p = line.payload ?? {};
    // A conversation that goes on from another one, or was shortened, begins with what was said before.
    if (line.type === 'compacted' || (line.type === 'session_meta' && p.forked_from_id)) return false;
    if (line.type === 'session_meta') { s.cwd = p.cwd; s.version = p.cli_version; s.helper = p.thread_source === 'subagent' || Boolean(p.source?.subagent); s.base = typeof p.base_instructions === 'string' ? p.base_instructions : p.base_instructions?.text; }
    if (line.type === 'turn_context') { s.model ??= p.model; s.cwd = p.cwd ?? s.cwd; }
    if (line.type === 'response_item' && p.type === 'additional_tools') { s.tools = true; s.items.push({ tools: p.tools ?? [] }); }
    if (line.type === 'response_item' && p.type === 'message' && ['developer', 'user', 'system'].includes(p.role)) {
      const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds ?? [];
      for (const [i, c] of (p.content ?? []).entries()) if (typeof c.text === 'string') s.items.push({ role: p.role, text: c.text, kind: kinds[i] ?? guess(c.text) });
    }
    const used = line.type === 'token_usage_record' ? p.usage : p.type === 'token_count' ? p.info?.last_token_usage : null;
    if (used?.input_tokens) { s.reported = used.input_tokens; s.at = Date.parse(line.timestamp); return false; }
    return undefined;
  });
  return s.reported && !s.helper ? s : null;
}

// Older versions of Codex do not say what a text is, but each kind starts in its own way.
function guess(text) {
  if (/^<skills_instructions>|^## Skills/.test(text)) return 'host_skills.instructions';
  if (/^# AGENTS\.md instructions|^<user_instructions>/.test(text)) return 'agents_md.instructions';
  if (/^<tools>\s*Deferred/.test(text)) return 'tools.deferred_namespaces';
  if (/^<[a-z_ ]+>|^You are Codex/i.test(text)) return 'other';
  return 'user.text';
}

function instructionFiles(dir, cwd) {
  const files = [path.join(dir, 'AGENTS.override.md'), path.join(dir, 'AGENTS.md')];
  for (let d = cwd; ; d = path.dirname(d)) { files.push(path.join(d, 'AGENTS.override.md'), path.join(d, 'AGENTS.md')); if (path.dirname(d) === d || fs.existsSync(path.join(d, '.git'))) break; }
  return [...new Set(files)];
}

export async function readCodex({ dir, home, folder, since, now, pinned }) {
  const root = path.join(dir, 'sessions');
  if (!fs.existsSync(root)) return null;
  const files = sessionFiles(root);
  let session = null;
  for (const { file } of files.slice(0, 60)) {
    const s = await firstRequest(file);
    if (s?.cwd === folder) { session = s; break; }
    if (!pinned) session ??= s;
  }
  if (!session) return { program: 'Codex', empty: pinned && files.length ? 'its latest logs hold no first request of that folder' : files.length ? 'its logs hold no first request that this script can read' : 'it has no session in its logs yet' };

  const uses = new Uses();
  const history = { sessions: 0, first: now };
  for (const { file } of files.filter((f) => f.at >= since)) {
    let from = null;
    await eachLine(file, (line) => {
      const at = Date.parse(line.timestamp);
      if (!(at >= since)) return;
      from = Math.min(from ?? at, at);
      const p = line.payload ?? {};
      if (line.type !== 'response_item' || !/_call$/.test(p.type ?? '')) return;
      const text = `${p.name ?? ''} ${p.namespace ?? ''} ${p.input ?? p.arguments ?? JSON.stringify(p.action ?? '')}`;
      const servers = new Set([...text.matchAll(/mcp__([\w-]+?)__/g), ...`${p.namespace ?? ''}`.matchAll(/^mcp__([\w-]+)$/g)].map((m) => m[1]));
      for (const s of servers) uses.add(`mcp ${s}`, at, p.call_id);
      for (const name of skillFiles(text)) uses.add(`file ${name}`, at, p.call_id);
    }, (line) => line.includes('_call"') || line.includes('"turn_context"'));
    if (from !== null) { history.sessions += 1; history.first = Math.min(history.first, from); }
  }
  return measure(session, { dir, home, uses, history });
}

function measure(session, { dir, home, uses, history }) {
  const cwd = session.cwd ?? home;
  const where = { home, cwd };
  const family = familyOf(session.model ?? 'gpt');
  const tokens = (chars, kind = 'text') => tokensOf(chars, kind, family);
  const parts = [];
  const texts = [];
  const problems = [];
  const add = (part, text) => { parts.push(part); if (text) texts.push({ part, text }); return part; };
  const said = session.items.some((i) => i.kind === 'model.base_instructions');
  let own = toolExtra(family) + (said ? 0 : tokens(session.base?.length ?? 0, 'prompt'));
  const servers = new Map();
  const server = (name) => { if (!servers.has(name)) servers.set(name, { chars: 0, defs: 0 }); return servers.get(name); };
  const hookTexts = [];

  for (const item of session.items) {
    if (item.tools) {
      for (const t of item.tools) { const name = t.name?.match(/^mcp__([\w-]+?)(?:__|$)/)?.[1]; const chars = JSON.stringify(t).length; if (name) server(name).defs += chars; else own += tokens(chars, 'tools'); }
    } else if (item.kind === 'model.base_instructions') own += tokens(item.text.length, 'prompt');
    else if (item.kind === 'user.text') { /* what the person typed */ }
    else if (item.kind === 'hooks.additional_context') hookTexts.push(item);
    else if (item.kind === 'host_skills.instructions') {
      const roots = Object.fromEntries([...item.text.matchAll(/^- `(\w+)` = `([^`]+)`/gm)].map((m) => [m[1], m[2]]));
      const groups = { program: [], own: [] };
      let used = 0;
      for (const m of item.text.matchAll(/^- ([^\s:]+(?::[^\s:]+)*):\s*(.*?)\s*\(file: ([^)]+)\)\s*$/gm)) {
        const at = m[3].replace(/^\w+(?=\/)/, (r) => roots[r] ?? r);
        used += m[0].length + 1;
        const short = path.basename(path.dirname(at));
        groups[/[\\/]\.system[\\/]/.test(at) ? 'program' : 'own'].push({ name: m[1], tokens: tokens(m[0].length + 1, 'skills'), uses: uses.count(`file ${short}`), description: m[2], dropped: !m[2], cut: /(…|\.\.\.)$/.test(m[2]) });
      }
      own += tokens(item.text.length - used, 'skills');
      for (const [source, items] of Object.entries(groups)) if (items.length) add({ kind: 'skills', source, tokens: items.reduce((n, i) => n + i.tokens, 0), items });
    } else if (item.kind === 'agents_md.instructions') {
      let rest = item.text;
      for (const file of instructionFiles(dir, cwd)) {
        const content = readText(file)?.trim();
        if (!content || !rest.includes(content)) continue;
        rest = rest.replace(content, () => '');
        const part = add({ kind: 'instructions', name: file, tokens: tokens(content.length) }, content);
        Object.assign(part, missingPointers(content, file, where));
      }
      if (rest.length > 400) add({ kind: 'instructions', name: 'AGENTS.md text whose file changed since', tokens: tokens(rest.length) }, rest); else own += tokens(rest.length);
    } else if (item.kind === 'tools.deferred_namespaces') {
      for (const line of item.text.split('\n')) { const name = line.match(/^- mcp__([\w-]+?):/)?.[1]; if (name) server(name).chars += line.length + 1; else own += tokens(line.length + 1); }
    } else own += tokens(item.text.length);
  }
  for (const [name, s] of servers) add({ kind: 'server', name, tokens: tokens(s.chars) + tokens(s.defs, 'tools'), uses: uses.count(`mcp ${name}`) });

  const commands = commandsIn((readJson(path.join(dir, 'hooks.json')) ?? {}).hooks);
  if (hookTexts.length) {
    const body = hookTexts.map((h) => h.text).join('\n');
    // The log does not say which text came at the start and which with the message.
    add({ kind: 'hooks', when: 'either', from: [...new Set(commands.filter((c) => ['SessionStart', 'UserPromptSubmit'].includes(c.event)).map((c) => commandName(c.command)))], tokens: tokens(body.length) }, body);
  }
  const gone = [...new Set(commands.flatMap((c) => missingInCommand(c.command, where)))];
  if (gone.length) problems.push({ type: 'hooks', files: gone });
  add({ kind: 'program', tokens: own });
  return { program: 'Codex', version: session.version, model: session.model, at: session.at, cwd, reported: session.reported, toolsLogged: session.tools, parts, texts, problems, history };
}
