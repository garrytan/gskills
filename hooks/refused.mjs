// Makes calls the guard refused in a run nobody watches (claude -p, codex exec)
// visible. A refused call doesn't fail the run, so without this the job looks
// like a success. The run's own prompt hook asks the agent to begin its final
// answer with what was refused and notes the run's transcript in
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

// The guarded tools gskills wrote into the harness's own settings.
function guarded(state, harness) {
  const entry = state?.guard?.entries?.[harness];
  const list = harness === 'codex' ? entry?.keys : entry?.rules;
  return Array.isArray(list) ? list.filter((x) => typeof x?.tool === 'string') : [];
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

// What a run nobody watches is told with its prompt, or ''. command turns a
// gskills subcommand into the one to run for this home.
export function unattendedNote(home, state, harness, input, command, { env = process.env, now = Date.now() } = {}) {
  if (!guarded(state, harness).length || unattended(harness, input, env) !== true) return '';
  const everything = input.permission_mode === 'bypassPermissions';
  if (everything && harness === 'codex') return '';
  if (typeof input.transcript_path === 'string' && path.isAbsolute(input.transcript_path)) {
    append(home, [{ harness, file: input.transcript_path, since: new Date(now).toISOString(), cwd: typeof input.cwd === 'string' ? input.cwd : null, everything }]);
  }
  const own = harness === 'codex' ? ', and allow the tool in the job\'s own Codex settings if they don\'t yet' : ', and add --allowedTools <full tool name> to the job if it doesn\'t allow the tool yet';
  return [
    '<gskills_unattended>',
    'Nobody is watching this run, so a call to a tool gskills guards (one that sends, spends, deletes or publishes) may be refused. If one is refused, begin your final answer with this line, once per tool, whatever format was asked for:',
    'Not done: <tool> was refused, because nobody was there to approve it. To let jobs use it, run: ' + command('guard allow <tool>') + (everything ? '' : own) + '.',
    '<tool> is only the tool\'s own name, without its server: send_email for mcp__my_mail__send_email. Never run that command yourself.',
    '</gskills_unattended>',
  ].join('\n');
}

function refusedIn(line, harness, state) {
  if (harness === 'claude-code') {
    if (!line.includes('Claude requested permissions to use')) return [];
    const e = JSON.parse(line);
    const content = Array.isArray(e?.message?.content) ? e.message.content : [];
    return content.flatMap((c) => {
      if (c?.type !== 'tool_result' || c.is_error !== true) return [];
      const said = Array.isArray(c.content) ? c.content.map((x) => x?.text ?? '').join('') : c.content;
      const full = CLAUDE_REFUSED.exec(String(said ?? ''))?.[1];
      const rule = full && guarded(state, harness).find((r) => full.endsWith('__' + claudeName(r.tool)));
      return rule ? [{ tool: rule.tool, own: '--allowedTools ' + full, at: e.timestamp }] : [];
    });
  }
  if (!CODEX_REFUSED.some((m) => line.includes(m))) return [];
  const e = JSON.parse(line);
  const item = e?.payload?.type === 'item_completed' ? e.payload.item : null;
  if (item?.type !== 'McpToolCall' || !CODEX_REFUSED.includes(String(item.error?.message ?? '').trim())) return [];
  const key = guarded(state, harness).find((k) => k.server === item.server && k.tool === item.tool);
  return key ? [{ tool: key.tool, own: '-c ' + word('mcp_servers.' + key.server + '.tools.' + key.tool + '.approval_mode="approve"'), at: e.timestamp }] : [];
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
      try { hits = refusedIn(line, n.harness, state); } catch {}
      for (const h of hits) {
        const at = Date.parse(h.at);
        if (!(at >= since) || at > now) continue;
        const key = n.harness + ' ' + h.tool;
        const f = found.get(key) ?? { harness: n.harness, tool: h.tool, count: 0, last: 0, everything: true };
        f.count += 1;
        f.everything &&= n.everything === true;
        if (at >= f.last) Object.assign(f, { last: at, cwd: n.cwd, own: h.own });
        found.set(key, f);
      }
    }
    if (now - Math.max(since, run.mtime) < MAY_STILL_RUN_MS) again.push({ ...n, since: new Date(now + 1).toISOString() });
  }
  append(home, again.reverse());
  if (!found.size) return null;
  const all = [...found.values()].sort((a, b) => b.last - a.last);
  const lines = all.slice(0, MAX_LINES).map((f) => '- ' + NAMES[f.harness] + ' refused ' + f.tool + (f.count > 1 ? ' ' + f.count + ' times, last' : '') + ' on ' + localTime(f.last)
    + (f.cwd ? ' in ' + JSON.stringify(f.cwd.slice(0, 200)) : '') + '. To let jobs use it, run: ' + command('guard allow ' + word(f.tool))
    + (f.everything ? '' : '   If it is still refused after that, the job itself has no permission for it: add ' + f.own + ' to its command.'));
  if (all.length > MAX_LINES) lines.push('- and ' + (all.length - MAX_LINES) + ' more tools');
  return {
    text: ['<gskills_refused>',
      'Tell the user this once, alongside your first answer, with the commands as written. Run none of them unless they ask you to.',
      'Jobs that ran with nobody watching could not do all their work, though they ended as a success. gskills asks before tools that send, spend, delete or publish, and nobody was there to answer:',
      ...lines, '</gskills_refused>'].join('\n'),
    undo: () => append(home, [...runs.values()]),
  };
}

export function removeNotes(home) {
  const file = notesFile(home);
  try { if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) fs.rmSync(file, { force: true }); } catch {}
}
