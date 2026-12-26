// Reads the unattended runs of Claude Code from the session files it writes, without changing them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const NEW_TURN = new Set(['sdk', 'scheduled', 'human', 'host_synthetic']);
const QUIET = /^(NO_REPLY|HEARTBEAT_OK)$/i;

function* sessionFiles(root) {
  for (const project of fs.readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    for (const f of fs.readdirSync(path.join(root, project.name))) if (f.endsWith('.jsonl')) yield path.join(root, project.name, f);
  }
}

function helperFiles(sessionFile) {
  const dir = path.join(sessionFile.slice(0, -'.jsonl'.length), 'subagents');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f));
}

async function eachLine(file, fn) {
  const lines = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  let bad = 0;
  for await (const line of lines) {
    if (!line) continue;
    try { fn(JSON.parse(line)); } catch (e) { if (!(e instanceof SyntaxError)) throw e; bad += 1; }
  }
  return bad;
}

const textOf = (content) => (typeof content === 'string' ? content : (content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('')).trim();

function toCall(line, helper) {
  const u = line.message.usage ?? {};
  return {
    id: line.message.id, at: Date.parse(line.timestamp), model: line.message.model, helper, input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens,
    cacheWrite: u.cache_creation_input_tokens, cacheWrite1h: u.cache_creation?.ephemeral_1h_input_tokens, webSearches: u.server_tool_use?.web_search_requests ?? 0,
    tier: u.service_tier, speed: u.speed, geo: u.inference_geo,
  };
}

function promptKey(cwd, text) {
  const shape = text.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ');
  return crypto.createHash('sha256').update(`${cwd}\n${shape}`).digest('hex').slice(0, 6);
}

export async function readClaudeCode({ dir, since, until, now = Date.now() }) {
  const root = path.join(dir, 'projects');
  if (!fs.existsSync(root)) return null;
  const turns = [];
  const states = [];
  let bad = 0;
  for (const file of sessionFiles(root)) {
    if (fs.statSync(file).mtimeMs < since) continue;
    let turn = null;
    let title = null;
    let last = 0;
    const byPrompt = new Map();
    let open = [];
    let schedules = new Map();
    bad += await eachLine(file, (line) => {
      if (line.timestamp) last = Date.parse(line.timestamp) || last;
      if (turn && line.timestamp) turn.end = Math.max(turn.end, last);
      if (line.type === 'custom-title') { title = line.customTitle; return; }
      if (line.type === 'cost-state') {
        states.push({ file, at: last, start: line.startTime, total: line.totalCostUSD, unknown: line.hasUnknownModelCost === true, turns: open });
        for (const t of open) t.closed = true;
        open = [];
        return;
      }
      if (line.type === 'system' && line.subtype === 'scheduled_task_fire') { schedules.set(line.taskId, line.cron); return; }
      if (line.type === 'system' && line.subtype === 'compact_boundary') { if (turn) turn.compacted = true; return; }
      // Claude Code notes each call before it sends it. If no answer follows, the run was stopped in the middle of that call.
      if (line.type === 'api-request') { if (turn) turn.waiting = true; return; }
      if (line.type === 'user' && !line.isSidechain) {
        if (NEW_TURN.has(line.turnOrigin)) {
          const text = textOf(line.message?.content);
          const openclaw = line.turnOrigin === 'host_synthetic' ? text.match(/\[cron:([0-9a-f-]{36})\b/)?.[1] : null;
          const kind = openclaw ? 'openclaw' : line.turnOrigin === 'scheduled' ? 'loop' : line.turnOrigin === 'sdk' && !line.isMeta ? 'print' : null;
          turn = { file, kind, openclaw, id: line.uuid, start: Date.parse(line.timestamp), end: Date.parse(line.timestamp), cwd: line.cwd ?? '', taskId: line.scheduledTaskId, cron: schedules.get(line.scheduledTaskId),
            prompt: promptKey(line.cwd ?? '', text), title: () => title, calls: new Map(), tools: new Set(), asked: new Map(), text: null, stop: null, error: null };
          turns.push(turn);
          open.push(turn);
          if (line.promptId) byPrompt.set(line.promptId, turn);
        }
        for (const c of Array.isArray(line.message?.content) ? line.message.content : []) {
          if (c.type === 'tool_result' && !c.is_error && turn?.asked.has(c.tool_use_id)) turn.tools.add(turn.asked.get(c.tool_use_id));
        }
        return;
      }
      if (line.type !== 'assistant' || !turn || line.isSidechain) return;
      turn.waiting = false;
      if (line.isApiErrorMessage || line.message.model === '<synthetic>') {
        if (line.isApiErrorMessage) turn.error = line.apiErrorStatus ?? 'unknown';
        return;
      }
      turn.error = null;
      if (!turn.calls.has(line.message.id)) turn.text = '';
      turn.calls.set(line.message.id, toCall(line, false));
      turn.stop = line.message.stop_reason;
      turn.text = `${turn.text ?? ''}${textOf(line.message.content)}`;
      for (const c of line.message.content ?? []) if (c.type === 'tool_use') turn.asked.set(c.id, c.name);
    });
    for (const helper of helperFiles(file)) {
      let owner = null;
      let waiting = false;
      bad += await eachLine(helper, (line) => {
        if (line.type === 'user' && !owner) owner = byPrompt.get(line.promptId);
        if (line.type === 'api-request') waiting = true;
        if (line.type === 'assistant') waiting = false;
        if (line.type !== 'assistant' || line.message.model === '<synthetic>') return;
        owner ??= turns.findLast((t) => t.file === file && t.start <= Date.parse(line.timestamp));
        owner?.calls.set(line.message.id, toCall(line, true));
      });
      if (waiting && owner) owner.waiting = true;
    }
  }

  // A resumed or forked conversation starts with a copy of the earlier one: the first file that has a call keeps it.
  turns.sort((a, b) => a.start - b.start || fileAge(a) - fileAge(b));
  const owned = new Set();
  const seenTurns = new Set();
  const real = [];
  for (const t of turns) {
    if (seenTurns.has(t.id)) { t.copy = true; continue; }
    seenTurns.add(t.id);
    for (const id of [...t.calls.keys()]) if (owned.has(id)) t.calls.delete(id); else owned.add(id);
    real.push(t);
  }
  const loose = addUnlisted(states, since);

  const jobs = new Map();
  const runs = [];
  const external = [];
  let running = 0;
  for (const t of real) {
    if (!t.kind || t.start < since || t.start >= until) continue;
    const calls = [...t.calls.values()];
    if (t.kind === 'openclaw') { external.push({ job: t.openclaw, at: t.start, calls }); continue; }
    const finished = ['end_turn', 'stop_sequence', 'max_tokens'].includes(t.stop);
    if (!t.error && !finished && t.stop !== 'refusal' && !t.closed && now - t.end < 10 * 60_000) { running += 1; continue; }
    const title = t.title();
    const folder = path.basename(t.cwd) || t.cwd;
    const id = t.kind === 'loop' ? `loop:${t.taskId}` : title ? `named:${title}` : `print:${t.prompt}`;
    const name = t.kind === 'loop' ? `loop ${t.taskId}${t.cron ? ` (${t.cron})` : ''}, folder ${folder}` : title ?? `claude -p in folder ${folder}, prompt ${t.prompt}`;
    if (!jobs.has(id)) jobs.set(id, { id, name, short: t.kind === 'loop' ? t.taskId : title ?? t.prompt, unnamed: t.kind === 'print' && !title, noDelivery: true });
    const ok = finished && !t.error;
    runs.push({ program: 'Claude Code', job: id, id: t.id, start: t.start, end: t.end, ok, calls, tools: t.tools, text: t.text, delivered: false, quiet: QUIET.test(t.text ?? ''),
      failure: ok ? null : t.error ? `was refused by the provider (${t.error})` : t.stop === 'refusal' ? 'was declined by the model' : 'stopped before it was finished',
      programTotal: t.programTotal, session: t.session, partial: t.programTotal === undefined && (t.kind === 'loop' || t.session !== undefined || ['WebFetch', 'WebSearch'].some((tool) => t.tools.has(tool))), missing: t.waiting ? 'one of its calls broke off, and the log does not say what it cost' : t.compacted && t.programTotal === undefined ? 'Claude Code shortened the conversation, and this log does not say what that cost' : null });
  }
  const notes = [];
  if (running) notes.push(`${running} Claude Code run(s) still going, not counted.`);
  if (bad) notes.push(`${bad} unreadable line(s) in the Claude Code logs were passed over, so its costs may be too low.`);
  if (loose > 0) notes.push(`$${loose.toFixed(6)} more went to Claude Code calls that belong to no run in its log, such as shortening a conversation. It is not in the table.`);
  notes.push('Claude Code does not write down whether a timer or a person started a `claude -p` run, so every such run is listed.');
  notes.push('Claude Code logs tokens, not dollars. On a Pro or Max plan the amounts are what the same tokens cost through the API, not your bill.');
  return { program: 'Claude Code', where: dir, jobs, runs, external, notes };
}

const ages = new Map();
function fileAge(turn) {
  if (!ages.has(turn.file)) ages.set(turn.file, fs.statSync(turn.file).birthtimeMs);
  return ages.get(turn.file);
}

// Claude Code writes a running total when a `claude -p` or a session ends. It also holds calls the log doesn't list, such as shortening a long conversation.
// For a session of several turns the total can't be split over them, but it shows whether calls are missing.
function addUnlisted(states, since) {
  let loose = 0;
  states.sort((a, b) => a.at - b.at);
  const byStart = new Map();
  for (const s of states) {
    const fresh = s.turns.filter((t) => !t.copy);
    const earlier = byStart.get(s.start) ?? [];
    byStart.set(s.start, [...earlier, s]);
    const before = earlier.findLast((e) => e.file === s.file) ?? earlier.findLast((e) => e.at <= (fresh[0]?.start ?? s.at));
    if (!s.turns.length && s.at >= since && !s.unknown) loose += Math.max(0, s.total - (before?.total ?? 0));
    if (!fresh.length || s.unknown || !Number.isFinite(s.total)) continue;
    const total = Math.max(0, s.total - (before?.total ?? 0));
    if (fresh.length === 1) { fresh[0].programTotal = total; continue; }
    const session = { total, calls: () => fresh.flatMap((t) => [...t.calls.values()]) };
    for (const t of fresh) t.session = session;
  }
  return loose;
}
