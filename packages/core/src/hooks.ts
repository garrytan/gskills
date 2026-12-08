import { codexTrustPrefix } from './util/codex-inventory.js';
import { tokenize } from './util/hook-toml.js';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { writeFileDurable } from './resolver/fsutil.js';
import { noteActivated } from './dormancy.js';
export { noteActivated };
export { resolveClaudeSkillActivation, type ClaudeActivationEvent, type ClaudeActivationOptions, type ClaudeActivationResult } from './resolver/compose.js';
import { HOOK_FIELD_CAP, readHookFields } from './resolver/hook-input.js';
import { dispatcherScript } from './util/lane-identity.js';
import { shellWords } from './util/shell-words.js';
import { validateCodexHooks } from './util/codex-schema.js';
export { validateCodexHooks };
export * from './util/lane-identity.js';
export { HOOK_FIELD_CAP, readHookFields };
export * from './util/hermes-yaml.js';
export * from './util/hermes-allowlist.js';

type Carrier = 'codex' | 'claude-code' | 'hermes';
type Item = { type?: string; command?: string; timeout?: number; _gskills?: string };
type Group = { matcher?: string | null; hooks?: Item[] };
type Doc = { hooks?: Record<string, Group[]> };
export interface HookInstall {
  stateRoot?: string;
  home: string;
  app: string;
  bun: string;
}
const events = { UserPromptSubmit: 'user-prompt', SessionStart: 'session-start', PostToolUse: 'post-tool-use' };
const matcher = (event: string) => (event === 'PostToolUse' ? 'Skill' : '');
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
function command(target: HookInstall, sub: string, harness: Carrier) {
  return (
    'env ' +
    [
      'GSKILLS_HOME=' + target.home,
      ...(target.stateRoot ? ['GSKILLS_STATE_ROOT=' + target.stateRoot] : []),
      target.bun,
      '--no-env-file',
      '--config=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
      join(target.app, 'hooks', 'gskills-hook.mjs'),
      sub,
      '--harness',
      harness,
    ]
      .map(quote)
      .join(' ')
  );
}
function owned(item: Item, sub: string, harness: Carrier, target: HookInstall) {
  if (item?.type !== 'command' || typeof item.command !== 'string') return false;
  const words = shellWords(item.command);
  if (!words) return false;
  return dispatcherScript(words,sub,harness) === join(target.app,'hooks','gskills-hook.mjs');
}

export function hooksWired(file: string, harness: Carrier, target: HookInstall): boolean {
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    if (harness === 'codex') validateCodexHooks(doc);
    return Object.entries(events).every(([event, sub]) => (harness === 'codex' && event === 'PostToolUse') ||
      doc.hooks?.[event]?.some((g: Group) => (g.matcher ?? '') === matcher(event) && g.hooks?.some((h) => {
        if (!owned(h, sub, harness, target)) return false;
        const words = shellWords(h.command!)!;
        const flag = words.indexOf('--no-env-file');
        return flag > 0 && existsSync(words[flag - 1]);
      })));
  } catch { return false; }
}

type Moves = Map<string, string | null>;
function edit(doc: Doc, harness: Carrier, target: HookInstall, remove: boolean) {
  const changed = new Set<string>();
  const moves: Moves = new Map();
  if (
    !doc ||
    typeof doc !== 'object' ||
    Array.isArray(doc) ||
    (doc.hooks !== undefined && (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks)))
  )
    throw new Error('Invalid hooks object.');
  for (const [event, sub] of Object.entries(events)) {
    if (harness === 'codex' && event === 'PostToolUse') continue;
    const state = event.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
    const groups = doc.hooks?.[event] ?? [];
    if (!Array.isArray(groups)) throw new Error('Invalid hook groups.');
    let kept = false;
    const out: Group[] = [];
    groups.forEach((g, gi) => {
      if (!g || typeof g !== 'object' || Array.isArray(g) || (g.hooks !== undefined && !Array.isArray(g.hooks)))
        throw new Error('Invalid hook group.');
      if (!g.hooks?.length) {
        out.push(g);
        return;
      }
      const items: Item[] = [];
      g.hooks.forEach((h, hi) => {
        const key = state + ':' + gi + ':' + hi;
        if ((g.matcher ?? '') === matcher(event) && owned(h, sub, harness, target)) {
          if (remove || kept) {
            moves.set(key, null);
            return;
          }
          kept = true;
          const next = { ...h, command: command(target, sub, harness) };
          delete next._gskills;
          if (next.command !== h.command) changed.add(state + ':' + out.length + ':' + items.length);
          items.push(next);
        } else items.push(h);
        moves.set(key, state + ':' + out.length + ':' + (items.length - 1));
      });
      if (items.length) out.push({ ...g, hooks: items });
    });
    if (!remove && !kept) {
      changed.add(state + ':' + out.length + ':0');
      out.push({
        ...(matcher(event) ? { matcher: matcher(event) } : {}),
        hooks: [{ type: 'command', command: command(target, sub, harness), timeout: harness === 'codex' ? 15 : 5 }],
      });
    }
    if (out.length) (doc.hooks ??= {})[event] = out;
    else if (doc.hooks) delete doc.hooks[event];
  }
  return { moves, changed };
}
const contents = (path: string) => {
  try {
    return readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
};
function destination(p: string) {
  try {
    lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return join(realpathSync(dirname(p)), basename(p));
    throw e;
  }
  return realpathSync(p);
}
function withLock<T>(p: string, fn: () => T): T {
  const lock = p + '.lock',
    token = JSON.stringify({ host: hostname(), pid: process.pid, id: randomUUID() });
  const acquire = () => writeFileSync(lock, token, { flag: 'wx', mode: 0o600 });
  try {
    acquire();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || !lstatSync(lock).isFile()) throw e;
    const raw = contents(lock),
      old = JSON.parse(raw ?? 'null');
    if (old?.host !== hostname() || !Number.isSafeInteger(old.pid) || old.pid <= 0 || !/^[\da-f-]{36}$/.test(old.id))
      throw e;
    try {
      process.kill(old.pid, 0);
      throw e;
    } catch (probe) {
      if ((probe as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
    }
    const reap = lock + '.reap-' + old.id;
    writeFileSync(reap, '', { flag: 'wx', mode: 0o600 });
    try {
      if (contents(lock) === raw) unlinkSync(lock);
      acquire();
    } finally {
      unlinkSync(reap);
    }
  }
  try {
    return fn();
  } finally {
    if (contents(lock) === token) unlinkSync(lock);
  }
}
export function editClaudeHooks(settings: string, target: HookInstall, remove = false) {
  mkdirSync(dirname(settings), { recursive: true, mode: 0o700 });
  const p = destination(settings);
  withLock(p, () => {
    const old = contents(p),
      doc = JSON.parse(old ?? '{}'),
      before = JSON.stringify(doc);
    edit(doc, 'claude-code', target, remove);
    if (JSON.stringify(doc) !== before) writeFileDurable(p, JSON.stringify(doc, null, 2) + '\n');
  });
}
const CLAUDE_SKILL_ID_RE = /^[\w.-]+(?::[\w.-]+)?$/;
const CLAUDE_SESSION_ID_RE = /^[\x21-\x7e]{1,256}$/;

export interface ClaudeSkillActivation {
  id: string;
  session_id?: string;
  cwd?: string;
  agent_id?: string;
}

/**
 * Pure single-pass reader for Claude Code `PostToolUse:Skill` hook stdin.
 * Returns validated `{ id, session_id?, cwd?, agent_id? }` without mutating
 * dormancy files or emitting output, so callers can decouple dormancy writes
 * from policy-gated composition injection.
 */
export async function claudeSkillActivation(
  stream: Parameters<typeof readHookFields>[0],
): Promise<ClaudeSkillActivation | null> {
  const f = (
    await readHookFields(
      stream,
      { strings: ['hook_event_name', 'tool_name', 'tool_input.skill', 'session_id', 'cwd', 'agent_id', 'subagent_id'] },
      512,
    )
  )?.strings;
  const id = f?.['tool_input.skill'];
  if (f?.hook_event_name !== 'PostToolUse' || f.tool_name !== 'Skill' || !id || !CLAUDE_SKILL_ID_RE.test(id)) {
    return null;
  }
  const session_id = f.session_id && CLAUDE_SESSION_ID_RE.test(f.session_id) ? f.session_id : undefined;
  const cwd = f.cwd ? f.cwd : undefined;
  const rawAgent = f.agent_id || f.subagent_id;
  const agent_id = rawAgent && CLAUDE_SESSION_ID_RE.test(rawAgent) ? rawAgent : undefined;
  return { id, ...(session_id ? { session_id } : {}), ...(cwd ? { cwd } : {}), ...(agent_id ? { agent_id } : {}) };
}

export async function recordClaudeActivation(
  home: string,
  stream: Parameters<typeof readHookFields>[0],
  now = new Date(),
): Promise<boolean> {
  const ev = await claudeSkillActivation(stream);
  return Boolean(ev && (await noteActivated(home, ev.id, 'claude-code', now)));
}
export { codexTrustPrefix } from './util/codex-inventory.js';
function shiftTables(text: string, prefixes: Set<string>, { moves, changed }: { moves: Moves; changed: Set<string> }) {
  if (!text || (!changed.size && ![...moves].some(([k, v]) => k !== v))) return text;
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const seen = new Set<string>();
  let table: string[] = [],
    drop = false,
    untrust = false;
  for (const st of tokenize(text)) {
    if (st.type === 'header') {
      table = st.path;
      drop = false;
      untrust = false;
      if (table[0] !== 'hooks' || table[1] !== 'state') continue;
      if (st.array || table.length !== 3) throw new Error('Unsupported hook state table spelling.');
      const parts = /^(.*):([a-z_]+:\d+:\d+)$/.exec(table[2]);
      if (!parts || !prefixes.has(parts[1])) continue;
      const dest = moves.has(parts[2]) ? moves.get(parts[2]) : parts[2];
      if ((dest === null || changed.has(dest!)) && lines[st.start - 1]?.trimEnd() === '# gskills: trusts its own hook below; gskills rewrites or removes this table') lines[st.start - 1] = '';
      if (dest === null) {
        drop = true;
        lines[st.start] = '';
        if (lines[st.start - 1] === '' && lines[st.start - 2]?.trim() === '') lines[st.start - 2] = '';
        continue;
      }
      const newKey = parts[1] + ':' + dest;
      if (seen.has(newKey)) throw new Error('Conflicting hook state entries.');
      seen.add(newKey);
      untrust = changed.has(dest!);
      if (dest !== parts[2]) {
        const line = lines[st.start],
          next = line.replace(/:([a-z_]+:\d+:\d+)(["']\s*\])/, (_m, _k, tail) => ':' + dest + tail);
        if (line === next) throw new Error('Cannot safely move an escaped hook position.');
        lines[st.start] = next;
      }
    } else {
      const full = [...table, ...st.key];
      if (full[0] === 'hooks' && (full.length === 1 || (full[1] === 'state' && table.length !== 3)))
        throw new Error('Unsupported inline hook state.');
      if (drop || (untrust && st.key[0] === 'trusted_hash')) for (let i = st.start; i <= st.end; i++) lines[i] = '';
    }
  }
  return lines.join('');
}

type Pair = [string | null, string | null];
function publish(p: string, text: string | null) {
  if (text === null) {
    if (existsSync(p)) unlinkSync(p);
  } else writeFileDurable(p, text, existsSync(p) ? statSync(p).mode & 0o777 : 0o600);
}
export function editCodexHooks(hooks: string, config: string, target: HookInstall, remove = false) {
  mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(hooks), { recursive: true, mode: 0o700 });
  const p = destination(hooks),
    c = destination(config),
    journal = c + '.gskills-hook-journal';
  if (p === c) throw new Error('The Codex hook and config files must differ.');
  withLock(p, () => {
    function recover() {
      const raw = contents(journal);
      if (raw === null) return;
      const j = JSON.parse(raw);
      const valid = (pair: unknown): pair is Pair =>
        Array.isArray(pair) && pair.length === 2 && pair.every((x) => typeof x === 'string' || x === null);
      if (j.hooks !== p || j.config !== c || !valid(j.old) || !valid(j.next))
        throw new Error('Unrecognized hook transaction journal.');
      const files = [p, c];
      const disk = files.map(contents);
      if (disk.some((t, i) => t !== j.old[i] && t !== j.next[i]))
        throw new Error('Hook files changed during recovery; leaving both untouched.');
      for (const [i, file] of files.entries()) if (disk[i] !== j.old[i]) publish(file, j.old[i]);
      unlinkSync(journal);
    }
    recover();
    const old: Pair = [contents(p), contents(c)],
      doc = JSON.parse(old[0] ?? '{}');
    validateCodexHooks(doc);
    const before = JSON.stringify(doc),
      moves = edit(doc, 'codex', target, remove);
    validateCodexHooks(doc);
    if (before === JSON.stringify(doc)) return;
    const toml = shiftTables(
      old[1] ?? '',
      new Set([resolve(hooks), codexTrustPrefix(hooks, { CODEX_HOME: 'set' })]),
      moves,
    );
    const next: Pair = [JSON.stringify(doc, null, 2) + '\n', toml === (old[1] ?? '') ? old[1] : toml];
    writeFileDurable(journal, JSON.stringify({ hooks: p, config: c, old, next }));
    try {
      publish(p, next[0]);
      if (next[1] !== old[1]) publish(c, next[1]);
      unlinkSync(journal);
    } catch (e) {
      recover();
      throw e;
    }
  });
}

export { scanRouterCarriers } from './util/carriers.js';

export const HERMES_POST_TOOL_FIELDS = {
  strings: ['hook_event_name', 'session_id', 'tool_name', 'tool_input.name', 'tool_input.path', 'tool_input.file_path', 'extra.status', 'extra.result'],
};

/** Build gskills' canonical shell-hook command string for Hermes (reusing the shared env + bun dialect). */
export function hermesHookCommand(target: HookInstall, sub: 'pre-llm-call' | 'post-tool-call'): string {
  return command(target, sub, 'hermes');
}

export interface HermesPostToolEvent {
  hookEventName?: string;
  sessionId?: string;
  toolName?: string;
  skillName?: string;
  filePath?: string;
  status?: string;
  result?: string;
}

function isHermesSkillViewError(status?: string, result?: string): boolean {
  if (status && /^(?:error|failed|denied|blocked)$/i.test(status.trim())) return true;
  if (!result) return false;
  const trimmed = result.trim();
  if (/^(?:error:|skill not found)/i.test(trimmed)) return true;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed.success === false || parsed.ok === false || parsed.found === false) return true;
      if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) return true;
    } catch { /* truncated JSON past HOOK_FIELD_CAP: check leading keys */
      if (/"success"\s*:\s*false|"error"\s*:\s*"/.test(trimmed)) return true;
    }
  }
  return false;
}

function extractHermesReadFileSkill(
  filePath: string | undefined,
  skillRoots: readonly string[] | undefined,
  homeDir: string,
): string | null {
  if (!filePath || !skillRoots?.length) return null;
  let trimmed = filePath.trim();
  if (!trimmed) return null;
  if (trimmed === '~') trimmed = homeDir;
  else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) trimmed = join(homeDir, trimmed.slice(2));
  const absPath = resolve(trimmed);
  for (const rawRoot of skillRoots) {
    if (!rawRoot) continue;
    const absRoot = resolve(rawRoot);
    const rel = relative(absRoot, absPath);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)[/\\]SKILL\.md$/.exec(rel);
    if (m) return m[1]!;
  }
  return null;
}

/**
 * Record a Hermes skill activation in dormancy tracking ONLY when:
 * - session_id is not Hermes's synthetic 'test-session' doctor dry-run
 * - tool_name === 'skill_view', OR tool_name === 'read_file' targeting <skillRoot>/<skill>/SKILL.md
 * - extra.status and extra.result do not report an error/not-found payload
 * - skillName is in installedSet (if provided), NOT in shadowSet, and NOT in disabledSet.
 */
export async function recordHermesActivation(
  stateRoot: string,
  eventOrStream: HermesPostToolEvent | Parameters<typeof readHookFields>[0],
  opts: {
    shadowSet?: ReadonlySet<string>;
    installedSet?: ReadonlySet<string>;
    disabledSet?: ReadonlySet<string>;
    skillRoots?: readonly string[];
    homeDir?: string;
    now?: Date;
  } = {},
): Promise<boolean> {
  let ev: HermesPostToolEvent;
  if (eventOrStream && typeof eventOrStream === 'object' && Symbol.asyncIterator in eventOrStream) {
    const f = (await readHookFields(eventOrStream as Parameters<typeof readHookFields>[0], HERMES_POST_TOOL_FIELDS, HOOK_FIELD_CAP))?.strings;
    if (!f) return false;
    ev = {
      hookEventName: f.hook_event_name,
      sessionId: f.session_id,
      toolName: f.tool_name,
      skillName: f['tool_input.name'],
      filePath: f['tool_input.path'] || f['tool_input.file_path'],
      status: f['extra.status'],
      result: f['extra.result'],
    };
  } else {
    ev = (eventOrStream ?? {}) as HermesPostToolEvent;
  }
  if (ev.sessionId === 'test-session') return false;
  let rawName = '';
  if (ev.toolName === 'skill_view') {
    rawName = (ev.skillName ?? '').trim();
  } else if (ev.toolName === 'read_file') {
    rawName = extractHermesReadFileSkill(ev.filePath, opts.skillRoots, opts.homeDir ?? homedir()) ?? '';
  } else {
    return false;
  }
  if (!rawName || !/^[\w.-]+(?::[\w.-]+)?$/.test(rawName)) return false;
  if (isHermesSkillViewError(ev.status, ev.result)) return false;
  if (opts.installedSet && !opts.installedSet.has(rawName)) return false;
  if (opts.shadowSet?.has(rawName)) return false;
  if (opts.disabledSet?.has(rawName)) return false;
  return await noteActivated(stateRoot, rawName, 'hermes', opts.now ?? new Date());
}
