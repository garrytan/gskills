// Makes connected-tool calls refused in a run nobody watches (claude -p, codex
// exec) visible: the person's own Claude Code or Codex settings wanted an
// approval nobody was there to give. A refused call doesn't fail the run, so
// without this the job looks like a success. The run's own prompt hook asks the
// agent to begin its final answer with what was refused and notes the run's transcript in
// $GSKILLS_HOME/private/unattended-runs.jsonl; the next session with a person
// reads those transcripts and tells them once. It allows nothing by itself.
import fs from 'node:fs';
import path from 'node:path';

const NAMES = { 'claude-code': 'Claude Code', codex: 'Codex' };
const CLAUDE_REFUSED = /^Claude requested permissions to use (mcp__[A-Za-z0-9_-]+), but you haven't granted it yet/;
const CODEX_REFUSED = [
  'MCP tool call cancelled: interactive approval is unavailable in exec mode',
  'MCP tool call requires approval, but approval policy is never',
];
const MAX_NOTES = 256 * 1024;
const MAX_TRANSCRIPT = 8 * 1024 * 1024;
const MAX_LINES = 10;
const LOOK_MS = 1000;
const MAY_STILL_RUN_MS = 60 * 60 * 1000;

const notesFile = (home) => path.join(home, 'private', 'unattended-runs.jsonl');
const claudeName = (tool) => String(tool).replace(/[^A-Za-z0-9_-]/g, '_');
const word = (s) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s) ? s : "'" + String(s).replace(/'/g, "'\\''") + "'");

const isCall = (harness, x, call) => (harness === 'codex' ? x.server === call.server && x.tool === call.tool : call.full.endsWith('__' + claudeName(x.tool)));

// The tool of the person's own gskills guard lock that covers a call, or null.
function ownLock(state, harness, call) {
  const g = state?.guard ?? {};
  const list = harness === 'codex' ? g.entries?.codex?.keys : g.entries?.[harness]?.rules;
  const hit = (Array.isArray(list) ? list : []).find((x) => typeof x?.tool === 'string' && isCall(harness, x, call));
  if (!hit) return null;
  if (g.mode === 'on' || (g.lock ?? []).includes(hit.tool)) return hit.tool;
  return harness === 'codex' && (g.codex?.lock ?? []).some((x) => isCall(harness, x, call)) ? 'codex:' + call.name : null;
}

// True for a call refused before a gskills update took out the entry that
// earlier releases had added for its tool.
function sinceFixed(state, harness, call, at) {
  const t = state?.guard?.taken;
  if (!Array.isArray(t?.tools) || !(at < Date.parse(t.at))) return false;
  return t.tools.some((x) => x?.harness === harness && typeof x.tool === 'string' && (harness === 'codex' ? x.tool === call.name : isCall(harness, x, call)));
}

// True when nobody can answer a question in this run, false when a person can,
// null when the harness doesn't say (a Codex run that keeps no transcript).
export function unattended(harness, input, env = process.env) {
  if (harness === 'claude-code') {
    if (env.CLAUDE_CODE_SESSION_ATTENDED === '0') return true;
    if (env.CLAUDE_CODE_SESSION_ATTENDED === '1') return false;
    return env.CLAUDE_CODE_ENTRYPOINT === 'sdk-cli';
  }
  if (harness !== 'codex' || typeof input?.transcript_path !== 'string') return null;
  try {
    const fd = fs.openSync(input.transcript_path, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const head = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
      const source = /"source":\s*("[^"]*"|\{)/.exec(head)?.[1];
      return head.includes('"session_meta"') && source ? source === '"exec"' : null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

function append(home, notes) {
  if (!notes.length) return;
  try {
    const file = notesFile(home);
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) return;
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && !st.isFile()) return;
    if (st?.size > MAX_NOTES) {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      fs.writeFileSync(file, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n', { mode: 0o600 });
    }
    fs.appendFileSync(file, notes.map((n) => JSON.stringify(n) + '\n').join(''), { mode: 0o600 });
  } catch {}
}

// What a run nobody watches is told with its prompt, or ''.
export function unattendedNote(home, state, harness, input, { env = process.env, now = Date.now() } = {}) {
  if (!(state?.level > 0) || unattended(harness, input, env) !== true) return '';
  const everything = input.permission_mode === 'bypassPermissions';
  if (everything && harness === 'codex') return '';
  if (typeof input.transcript_path === 'string' && path.isAbsolute(input.transcript_path)) {
    append(home, [{ harness, file: input.transcript_path, since: new Date(now).toISOString(), cwd: typeof input.cwd === 'string' ? input.cwd : null, everything }]);
  }
  const fix = harness === 'codex' ? 'set approval_mode = "approve" for it in the Codex settings the job uses' : everything ? 'take out the ask rule for it in the Claude Code settings' : 'add --allowedTools <tool> to its command';
  return [
    '<gskills_unattended>',
    'Nobody is watching this run. Make the tool calls the job needs as usual. If a call is refused because it needs an approval, begin your final answer with this line, once per tool, whatever format was asked for:',
    'Not done: <tool> was refused, because nobody was there to approve it. To let this job use it, ' + fix + '.',
    '<tool> is the tool\'s full name, such as ' + (harness === 'codex' ? 'my_mail/send_email' : 'mcp__my_mail__send_email') + '. Never change those settings yourself.',
    '</gskills_unattended>',
  ].join('\n');
}

function refusedIn(line, harness) {
  if (harness === 'claude-code') {
    if (!line.includes('Claude requested permissions to use')) return [];
    const e = JSON.parse(line);
    const content = Array.isArray(e?.message?.content) ? e.message.content : [];
    return content.flatMap((c) => {
      if (c?.type !== 'tool_result' || c.is_error !== true) return [];
      const said = Array.isArray(c.content) ? c.content.map((x) => x?.text ?? '').join('') : c.content;
      const full = CLAUDE_REFUSED.exec(String(said ?? ''))?.[1];
      return full ? [{ name: full, full, own: '--allowedTools ' + full, at: e.timestamp }] : [];
    });
  }
  if (!CODEX_REFUSED.some((m) => line.includes(m))) return [];
  const e = JSON.parse(line);
  const item = e?.payload?.type === 'item_completed' ? e.payload.item : null;
  if (item?.type !== 'McpToolCall' || !CODEX_REFUSED.includes(String(item.error?.message ?? '').trim())) return [];
  if (![item.server, item.tool].every((s) => typeof s === 'string' && /^[\w. -]{1,128}$/.test(s))) return [];
  return [{ name: item.server + '/' + item.tool, server: item.server, tool: item.tool, own: '-c ' + word('mcp_servers.' + item.server + '.tools.' + item.tool + '.approval_mode="approve"'), at: e.timestamp }];
}

function readTail(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const buf = Buffer.alloc(Math.min(st.size, MAX_TRANSCRIPT));
    const n = fs.readSync(fd, buf, 0, buf.length, st.size - buf.length);
    return { mtime: st.mtimeMs, text: buf.toString('utf8', 0, n) };
  } finally { fs.closeSync(fd); }
}

// A run's transcript and, on Claude Code, those of its subagents.
function readRun(n) {
  const files = [n.file];
  if (n.harness === 'claude-code') {
    const dir = path.join(n.file.replace(/\.jsonl$/, ''), 'subagents');
    try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.jsonl')) files.push(path.join(dir, f)); } catch {}
  }
  const parts = files.flatMap((f) => { try { return readTail(f) ?? []; } catch { return []; } });
  return { mtime: Math.max(0, ...parts.map((p) => p.mtime)), lines: parts.flatMap((p) => p.text.split('\n')) };
}

function localTime(ms) {
  const d = new Date(ms);
  const two = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes());
}

function advice(f, state, command) {
  const lock = ownLock(state, f.harness, f.call);
  const own = f.everything && f.harness === 'claude-code' ? '' : 'add ' + f.call.own + ' to its command';
  const still = own ? ' If it is still refused after that, ' + own + '.' : '';
  if (sinceFixed(state, f.harness, f.call, f.last)) return 'The entry that stopped it has been taken out since, so run the job again if it is still needed.' + still;
  if (lock) return 'It asks first because of a lock you set yourself; to take that off, run: ' + command('guard allow ' + word(lock)) + (own ? '  ' + still : '');
  return own ? 'To let that job use it, ' + own + (f.harness === 'claude-code' ? ', and take out any ask rule for it in your Claude Code settings.' : '.') : 'An ask rule in your Claude Code settings stops it; take that rule out to let jobs use the tool.';
}

// What the noted runs were refused, for a session with a person: { text, undo }
// or null. Runs that may still be going stay noted; undo notes all of them
// again when the text never reached the session.
export function refusedNotice(home, state, harness, input, command, { env = process.env, now = Date.now() } = {}) {
  if (unattended(harness, input, env) !== false) return null;
  const file = notesFile(home);
  const taken = file + '.' + process.pid;
  let raw;
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    fs.renameSync(file, taken);
    raw = fs.readFileSync(taken, 'utf8');
    fs.rmSync(taken, { force: true });
  } catch { return null; }
  const runs = new Map();
  for (const line of raw.split('\n')) {
    let n;
    try { n = JSON.parse(line); } catch { continue; }
    if (!NAMES[n?.harness] || typeof n.file !== 'string' || !Number.isFinite(Date.parse(n.since))) continue;
    const seen = runs.get(n.file);
    runs.set(n.file, seen ? { ...n, since: seen.since, everything: seen.everything && n.everything } : n);
  }
  const found = new Map();
  const again = [];
  const started = Date.now();
  for (const n of [...runs.values()].reverse()) {
    if (Date.now() - started > LOOK_MS) { again.push(n); continue; }
    const since = Date.parse(n.since);
    const run = readRun(n);
    for (const line of run.lines) {
      let hits = [];
      try { hits = refusedIn(line, n.harness); } catch {}
      for (const h of hits) {
        const at = Date.parse(h.at);
        if (!(at >= since) || at > now) continue;
        const key = n.harness + ' ' + h.name;
        const f = found.get(key) ?? { harness: n.harness, call: h, count: 0, last: 0, everything: true };
        f.count += 1;
        f.everything &&= n.everything === true;
        if (at >= f.last) Object.assign(f, { last: at, cwd: n.cwd });
        found.set(key, f);
      }
    }
    if (now - Math.max(since, run.mtime) < MAY_STILL_RUN_MS) again.push({ ...n, since: new Date(now + 1).toISOString() });
  }
  append(home, again.reverse());
  if (!found.size) return null;
  const all = [...found.values()].sort((a, b) => b.last - a.last);
  const lines = all.slice(0, MAX_LINES).map((f) => '- ' + NAMES[f.harness] + ' refused ' + JSON.stringify(f.call.name).slice(1, -1) + (f.count > 1 ? ' ' + f.count + ' times, last' : '') + ' on ' + localTime(f.last)
    + (f.cwd ? ' in ' + JSON.stringify(f.cwd.slice(0, 200)) : '') + '. ' + advice(f, state, command));
  if (all.length > MAX_LINES) lines.push('- and ' + (all.length - MAX_LINES) + ' more tools');
  return {
    text: ['<gskills_refused>',
      'Tell the user this once, alongside your first answer, with the commands as written. Run none of them unless they ask you to.',
      'Jobs that ran with nobody watching could not do all their work, though they ended as a success. Claude Code or Codex wanted an approval for these tools, and nobody was there to give it:',
      ...lines, '</gskills_refused>'].join('\n'),
    undo: () => append(home, [...runs.values()]),
  };
}

export function removeNotes(home) {
  const file = notesFile(home);
  try { if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) fs.rmSync(file, { force: true }); } catch {}
}
