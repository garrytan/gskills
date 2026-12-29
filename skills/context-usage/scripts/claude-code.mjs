// Reads what Claude Code puts before the first message, from the session files and settings it keeps. Changes nothing.
import fs from 'node:fs';
import path from 'node:path';
import { Uses, commandName, commandsIn, eachLine, familyOf, list, missingInCommand, missingPointers, parseSkillList, readJson, readText, skillFiles, tokensOf, toolExtra } from './shared.mjs';

const USE = /"tool_use"|<command-name>/;
const START = new Set(['SessionStart', 'Setup']);
const FILES = { AutoMem: 'memory', TeamMem: 'memory' };

const sessionFiles = (root) => list(root).filter((d) => d.isDirectory()).flatMap((d) => list(path.join(root, d.name)).filter((f) => f.name.endsWith('.jsonl')).map((f) => path.join(root, d.name, f.name)));
const helperFiles = (file) => { try { return fs.readdirSync(path.join(file.slice(0, -6), 'subagents'), { recursive: true }).map(String).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(file.slice(0, -6), 'subagents', f)); } catch { return []; } };
const flat = (x) => (typeof x === 'string' ? x : Array.isArray(x) ? x.map(flat).join('\n') : flat(x?.content ?? x?.text ?? ''));
const textIn = (line) => (line.rendered ? flat(line.rendered) : '');
const promptOf = (u) => (u ? (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) : 0);

// Everything the log holds of the first request of one session. Null when nothing was sent.
async function firstRequest(file) {
  const s = { file, lines: [], tools: null, prompt: null, reported: 0, requests: 0, cwd: null, at: 0 };
  let ids = new Set();
  const lines = new Set();
  await eachLine(file, (line) => {
    if (line.isSidechain) return;
    // A conversation that was shortened, or whose beginning is gone, has no first request to read.
    if (!s.reported && (line.subtype === 'compact_boundary' || line.isCompactSummary || (line.parentUuid && !lines.has(line.parentUuid)))) return false;
    if (line.uuid) lines.add(line.uuid);
    s.cwd ??= line.cwd ?? null;
    s.version ??= line.version ?? null;
    if (line.type === 'attachment') {
      const a = line.attachment ?? {};
      if (a.type === 'prompt_snapshot') { s.prompt ??= a.systemPrompt; if (a.tools?.length) s.tools ??= a.tools; } else if (!s.reported) s.lines.push({ a, text: textIn(line) });
    } else if (line.type === 'assistant' && line.message?.model !== '<synthetic>' && promptOf(line.message?.usage)) {
      if (!s.reported) { s.reported = promptOf(line.message.usage); s.model = line.message.model; s.at = Date.parse(line.timestamp); }
      ids.add(line.message.id);
      // The list of tools follows the first answer, so a little more is read before stopping.
      if (s.tools || ids.size > 3) return false;
    }
    return undefined;
  });
  return s.reported ? s : null;
}

function readUses(line, uses) {
  const at = Date.parse(line.timestamp);
  const content = line.message?.content;
  if (line.type === 'assistant') {
    for (const c of Array.isArray(content) ? content : []) {
      if (c.type !== 'tool_use') continue;
      if (c.name === 'Skill') uses.add(`skill ${c.input?.skill}`, at, c.id);
      else if (c.name === 'Agent' || c.name === 'Task') uses.add(`agent ${c.input?.subagent_type ?? 'general-purpose'}`, at, c.id);
      else if (c.name.startsWith('mcp__')) uses.add(c.name, at, c.id);
      else for (const name of skillFiles(JSON.stringify(c.input ?? {}))) uses.add(`file ${name}`, at, c.id);
    }
  } else if (line.type === 'user' && !line.isMeta) {
    const text = typeof content === 'string' ? content : (Array.isArray(content) ? content : []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    for (const [, name] of text.matchAll(/<command-name>\/?([^<\s]+)<\/command-name>/g)) uses.add(`skill ${name}`, at, line.uuid);
  }
}

// Where the skills in the person's own folders come from. A pack keeps its skills together in one folder, and links or copies them.
function ownSkills(dir, cwd) {
  const found = new Map();
  const broken = [];
  const roots = [path.join(dir, 'skills'), path.join(dir, 'commands')];
  for (let d = cwd; d; d = path.dirname(d) === d ? null : path.dirname(d)) roots.push(path.join(d, '.claude', 'skills'), path.join(d, '.claude', 'commands'));
  for (const root of new Set(roots)) {
    const packs = [];
    const put = (name, pack) => { if (!found.has(name)) found.set(name, pack); };
    for (const e of list(root)) {
      const at = path.join(root, e.name);
      if (e.isSymbolicLink() && !fs.existsSync(at)) { broken.push(at); continue; }
      if (e.name.endsWith('.md')) { put(e.name.slice(0, -3), null); continue; }
      const text = readText(path.join(at, 'SKILL.md'));
      if (text === null) continue;
      put(text.match(/^name:\s*["']?([^"'\n]+?)["']?\s*$/m)?.[1] ?? e.name, null);
      put(e.name, null);
      const inner = list(at).filter((x) => fs.existsSync(path.join(at, x.name, 'SKILL.md'))).map((x) => x.name);
      if (inner.length > 3) packs.push([e.name, new Set(inner)]);
    }
    for (const [pack, inner] of packs) for (const name of found.keys()) if (name === pack || inner.has(name) || inner.has(name.replace(new RegExp(`^${pack}-`), '')) || name.startsWith(`${pack}-`)) found.set(name, pack);
  }
  return { found, broken: broken.sort() };
}

export async function readClaudeCode({ dir, home, folder, since, now, pinned }) {
  const root = path.join(dir, 'projects');
  if (!fs.existsSync(root)) return null;
  const files = sessionFiles(root).map((file) => ({ file, at: fs.statSync(file).mtimeMs })).sort((a, b) => b.at - a.at);
  const wanted = folder.replace(/[^a-zA-Z0-9]/g, '-');
  const here = files.filter((f) => path.basename(path.dirname(f.file)) === wanted);
  const session = await newest(here) ?? (pinned ? null : await newest(files.slice(0, 40)));
  if (!session) return { program: 'Claude Code', empty: pinned && !here.length ? 'it has no session of that folder in its logs' : files.length ? 'its logs hold no first request that this script can read' : 'it has no session in its logs yet' };

  const uses = new Uses();
  const history = { sessions: 0, first: now };
  for (const { file } of files.filter((f) => f.at >= since)) {
    let from = null;
    let answered = false;
    for (const f of [file, ...helperFiles(file)]) {
      await eachLine(f, (line) => {
        const at = Date.parse(line.timestamp);
        if (!(at >= since)) return;
        from = Math.min(from ?? at, at);
        if (line.type === 'assistant') answered = true;
        readUses(line, uses);
      }, (line) => USE.test(line) || line.includes('"type":"assistant"'));
    }
    if (answered) { history.sessions += 1; history.first = Math.min(history.first, from); }
  }
  // Claude Code also keeps a count of its own, which outlives the logs it cleans up.
  const state = readJson(path.join(dir, '.claude.json')) ?? readJson(path.join(path.dirname(dir), '.claude.json')) ?? {};
  for (const [name, u] of Object.entries(state.skillUsage ?? {})) if (u?.lastUsedAt >= since) uses.atLeast(`skill ${name}`, 1);

  return measure(session, { dir, home, uses, history });

  async function newest(candidates) {
    for (const { file } of candidates) { const s = await firstRequest(file); if (s) return s; }
    return null;
  }
}

function measure(session, { dir, home, uses, history }) {
  const cwd = session.cwd ?? home;
  const where = { home, cwd };
  const family = familyOf(session.model);
  const tokens = (chars, kind = 'text') => tokensOf(chars, kind, family);
  const parts = [];
  const texts = [];
  const problems = [];
  const add = (part, text) => { parts.push(part); if (text) texts.push({ part, text }); return part; };
  const of = (type) => session.lines.filter((l) => l.a.type === type);
  let own = tokens((session.prompt ?? []).join('').length, 'prompt');
  const settings = [path.join(dir, 'settings.json'), path.join(cwd, '.claude/settings.json'), path.join(cwd, '.claude/settings.local.json')].map((f) => readJson(f) ?? {});

  // Tools: Claude Code's own, and those of servers whose definitions are sent in full.
  const servers = new Map();
  const server = (name) => { if (!servers.has(name)) servers.set(name, { chars: 0, defs: 0, tools: 0, text: '' }); return servers.get(name); };
  const serverOf = (tool) => tool.match(/^mcp__(.+?)__/)?.[1];
  for (const t of session.tools ?? []) {
    // The log keeps a tool as it was sent under "schema"; an older one keeps only its input there.
    const chars = JSON.stringify(t.schema?.input_schema ? t.schema : { name: t.name, description: t.description, input_schema: t.schema }).length;
    if (serverOf(t.name)) { const s = server(serverOf(t.name)); s.defs += chars; s.tools += 1; } else own += tokens(chars, 'tools');
  }
  if (session.tools) own += toolExtra(family);

  const skills = of('skill_listing')[0];
  // The parts below are counted by name. What Claude Code writes around them, and its own notes, belong to the program.
  const named = { skill_listing: (a) => a.content, instructions: (a) => (a.files ?? []).map((f) => f.content), hook_success: () => null, hook_additional_context: (a) => a.content, mcp_instructions_delta: (a) => a.addedBlocks, agent_listing_delta: (a) => a.addedLines, deferred_tools_delta: (a) => a.addedLines };
  for (const { a, text } of session.lines) own += tokens(Math.max(0, text.length - (named[a.type] ? flat(named[a.type](a) ?? '').length : 0)));

  for (const { a } of of('deferred_tools_delta')) {
    for (const [i, name] of (a.addedNames ?? []).entries()) {
      const chars = (a.addedLines?.[i] ?? name).length + 1;
      if (serverOf(name)) { const s = server(serverOf(name)); s.chars += chars; s.tools += 1; } else own += tokens(chars);
    }
  }
  for (const { a } of of('mcp_instructions_delta')) for (const [i, name] of (a.addedNames ?? []).entries()) { const s = server(name.replace(/[^\w-]/g, '_')); s.text = a.addedBlocks?.[i] ?? ''; s.chars += s.text.length + 1; }
  for (const [name, s] of servers) add({ kind: 'server', name, tokens: tokens(s.chars) + tokens(s.defs, 'tools'), tools: s.tools, uses: uses.countAll(`mcp__${name}__`) }, s.text);

  const mine = [];
  for (const { a } of of('agent_listing_delta')) for (const [i, name] of (a.addedTypes ?? []).entries()) {
    const chars = (a.addedLines?.[i] ?? name).length + 1;
    if ((a.builtInTypes ?? []).includes(name)) own += tokens(chars); else mine.push({ name, tokens: tokens(chars), uses: uses.count(`agent ${name}`) });
  }
  if (mine.length) add({ kind: 'agents', tokens: mine.reduce((n, m) => n + m.tokens, 0), items: mine });

  for (const { a } of of('instructions')) for (const f of a.files ?? []) {
    const part = add({ kind: FILES[f.type] ?? 'instructions', name: f.path, tokens: tokens(f.content?.length ?? 0) }, f.content);
    Object.assign(part, missingPointers(f.content ?? '', f.path, where));
  }

  if (skills) {
    const { found, broken } = ownSkills(dir, cwd);
    if (broken.length) problems.push({ type: 'links', files: broken });
    const settled = Object.assign({}, ...settings.map((s) => s.skillOverrides ?? {}));
    const groups = new Map();
    const items = parseSkillList(skills.a.content ?? '', skills.a.names);
    for (const it of items) {
      const plugin = it.name.includes(':') ? it.name.split(':')[0] : null;
      const source = plugin ? `plugin ${plugin}` : found.has(it.name) ? (found.get(it.name) ? `pack ${found.get(it.name)}` : 'own') : 'program';
      const short = it.name.split(':').at(-1);
      const alone = short !== it.name && !items.some((x) => x.name === short) ? uses.count(`skill ${short}`) : 0;
      if (!groups.has(source)) groups.set(source, []);
      groups.get(source).push({ name: it.name, tokens: tokens(it.chars, 'skills'), uses: uses.count(`skill ${it.name}`) + alone + uses.count(`file ${short}`), description: it.description,
        dropped: !it.description && settled[it.name] !== 'name-only', cut: it.description.endsWith('…') });
    }
    for (const [source, list] of groups) {
      const [type, name] = source.split(/ (.*)/s);
      add({ kind: 'skills', source: type, name, tokens: list.reduce((n, i) => n + i.tokens, 0), items: list });
    }
  }

  const commands = settings.flatMap((s) => commandsIn(s.hooks));
  const hookText = { start: [], message: [] };
  for (const { a } of session.lines) {
    const body = a.type === 'hook_additional_context' ? flat(a.content ?? '') : a.type === 'hook_success' && ['SessionStart', 'UserPromptSubmit'].includes(a.hookEvent) && typeof a.content === 'string' ? a.content : '';
    if (body) hookText[START.has(a.hookEvent) ? 'start' : 'message'].push(body);
  }
  for (const [when, bodies] of Object.entries(hookText)) {
    if (!bodies.length) continue;
    const events = when === 'start' ? ['SessionStart', 'Setup'] : ['UserPromptSubmit'];
    add({ kind: 'hooks', when, from: [...new Set(commands.filter((c) => events.includes(c.event)).map((c) => commandName(c.command)))], tokens: tokens(bodies.join('\n').length) }, bodies.join('\n'));
  }
  const gone = [...new Set(commands.flatMap((c) => missingInCommand(c.command, where)))];
  if (gone.length) problems.push({ type: 'hooks', files: gone });

  add({ kind: 'program', tokens: own });
  return { program: 'Claude Code', version: session.version, model: session.model, at: session.at, cwd, reported: session.reported, parts, texts, problems, history,
    resolverFits: !commands.some((c) => /gbrain/.test(c.command)) };
}
