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
import { noteActivated, observable } from './dormancy.js';
export { noteActivated };
import { catalogSkills } from './resolver/pinned-block.js';
import { canonicalPluginSkillId, expandStockSkillIds } from './resolver/sources.js';
import { lookupTrustedMandatoryCheck, recordMandatoryCheckTelemetry } from './resolver/applicability.js';
import { confirmSessionTaskRead, sessionKey } from './resolver/session.js';
import { readResolverSettings } from './resolver/config.js';
import { readReceipt } from './resolver/catalog-files.js';
import type { SkillMeta } from './resolver/index-format.js';
import { isHostShadowedId, isMarketplaceDisambiguatedRecord, isTrustedHostShadowedSkill, isUnreceiptedProjectCatalog } from './resolver/host-shadowed.js';
export { resolveClaudeSkillActivation, type ClaudeActivationEvent, type ClaudeActivationOptions, type ClaudeActivationResult } from './resolver/compose.js';
import { HOOK_FIELD_CAP, readHookFields } from './resolver/hook-input.js';
import { dispatcherScript } from './util/lane-identity.js';
import { shellWords } from './util/shell-words.js';
import { validateCodexHooks } from './util/codex-schema.js';
export { validateCodexHooks };
export * from './util/lane-identity.js';
export { shellWords };
export { HOOK_FIELD_CAP, readHookFields };
export * from './util/hermes-yaml.js';
export * from './util/hermes-allowlist.js';

type Carrier = 'codex' | 'claude-code' | 'hermes' | 'gemini' | 'muse';
type Item = { type?: string; command?: string; timeout?: number; _gskills?: string; [k: string]: unknown };
type Group = { matcher?: string | null; hooks?: Item[]; [k: string]: unknown };
type Doc = { schema_version?: unknown; hooksConfig?: { enabled?: unknown; [k: string]: unknown }; hooks?: Record<string, Group[]>; [k: string]: unknown };
export interface HookInstall {
  stateRoot?: string;
  home: string;
  app: string;
  bun: string;
}
export interface ClaudeHookOptions {
  pathRouted?: boolean;
  postToolUseMatcher?: 'Skill' | 'Read|Skill';
}
export interface GeminiHookOptions {
  afterToolMatcher?: string;
}
export interface GeminiEditResult {
  changed: boolean;
  hooksDisabled: boolean;
  warning?: { code: 'GEMINI_HOOKS_DISABLED'; settingsFile: string; fix: string };
}
export interface GeminiHookInspection {
  exists: boolean;
  valid: boolean;
  wired: boolean;
  hooksDisabled: boolean;
  missingEvents: string[];
  error?: string;
}
export interface MuseHookInspection {
  exists: boolean;
  valid: boolean;
  schemaVersion: unknown;
  unsupportedSchema: boolean;
  wired: boolean;
  missingEvents: string[];
  error?: string;
}

const CLAUDE_POST_MATCHERS = new Set(['Skill', 'Read|Skill']);
const GEMINI_AFTER_TOOL_MATCHERS = new Set(['read_file', 'read_file|run_shell_command']);
const MUSE_POST_MATCHERS = new Set(['Read|read_file', 'read_file', 'Read']);
const events = { UserPromptSubmit: 'user-prompt', SessionStart: 'session-start', PostToolUse: 'post-tool-use' };
const claudeTargetMatcher = (event: string, opts?: ClaudeHookOptions) =>
  event === 'PostToolUse'
    ? (opts?.postToolUseMatcher ?? (opts?.pathRouted ? 'Read|Skill' : 'Skill'))
    : '';
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
function command(target: HookInstall, sub: string, harness: Carrier) {
  const windows = process.platform === 'win32';
  const settings = [
    'GSKILLS_HOME=' + target.home,
    ...(target.stateRoot ? ['GSKILLS_STATE_ROOT=' + target.stateRoot] : []),
  ];
  const run = [
    target.bun,
    ...(windows
      ? ['--no-env-file', '--config=NUL', '--tsconfig-override=C:\\NUL', '--env-file=C:\\NUL']
      : ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', '--env-file=/dev/null']),
    join(target.app, 'hooks', 'gskills-hook.mjs'),
    sub,
    '--harness',
    harness,
  ];
  if (!windows) return 'env ' + [...settings, ...run].map(quote).join(' ');
  // Windows has no env, so there the settings come last. Claude Code runs hooks in
  // a POSIX shell and Hermes splits them like one. The others use PowerShell or
  // cmd.exe, and only a program without quotes works in both. When a path needs
  // quotes, the command is for PowerShell, where Codex and Gemini run hooks.
  const words = [...run, ...settings].map((s) => s.replace(/\\+$/, /=[A-Za-z]:\\+$/.test(s) ? '\\.' : ''));
  if (harness === 'claude-code' || harness === 'hermes') return words.map(quote).join(' ');
  if (/^[\w:\\.~-]+$/.test(words[0]!) && !/["$`%]/.test(words.join(''))) return words[0] + words.slice(1).map((s) => ' "' + s + '"').join('');
  return '&' + words.map((s) => " '" + s.replaceAll("'", "''") + "'").join('');
}
function owned(item: Item, sub: string, harness: Carrier, target: HookInstall) {
  if (item?.type !== 'command' || typeof item.command !== 'string') return false;
  const words = shellWords(item.command);
  if (!words) return false;
  return dispatcherScript(words, sub, harness) === join(target.app, 'hooks', 'gskills-hook.mjs');
}
function ownedBunPresent(item: Item): boolean {
  const words = typeof item.command === 'string' ? shellWords(item.command) : null;
  if (!words) return false;
  const flag = words.indexOf('--no-env-file');
  return flag > 0 && existsSync(words[flag - 1]!);
}

export function hooksWired(
  file: string,
  harness: Carrier,
  target: HookInstall,
  opts?: ClaudeHookOptions,
): boolean {
  if (harness === 'gemini') return geminiHooksWired(file, target);
  if (harness === 'muse') return museHooksWired(file, target);
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    if (harness === 'codex') validateCodexHooks(doc);
    const explicitMatcher =
      opts?.postToolUseMatcher ?? (opts?.pathRouted !== undefined ? (opts.pathRouted ? 'Read|Skill' : 'Skill') : null);
    return Object.entries(events).every(([event, sub]) => {
      if (harness === 'codex' && event === 'PostToolUse') return true;
      const matchesGroup = (g: Group) => {
        const gm = g.matcher ?? '';
        if (event !== 'PostToolUse') return gm === '';
        if (explicitMatcher !== null) return gm === explicitMatcher;
        return CLAUDE_POST_MATCHERS.has(gm);
      };
      return Boolean(
        doc.hooks?.[event]?.some(
          (g: Group) =>
            matchesGroup(g) &&
            g.hooks?.some((h) => owned(h, sub, harness, target) && ownedBunPresent(h)),
        ),
      );
    });
  } catch { return false; }
}

type Moves = Map<string, string | null>;
function edit(doc: Doc, harness: Carrier, target: HookInstall, remove: boolean | 'copies', claudeOpts?: ClaudeHookOptions) {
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
    // Codex can take over Claude Code's hooks as they are. On Windows gskills' own
    // copies there make way for the Codex ones; 'copies' removes only those.
    const copies = harness === 'codex' && process.platform === 'win32';
    const wanted = !remove && !(harness === 'codex' && event === 'PostToolUse');
    if (!wanted && !remove && !copies) continue;
    const state = event.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
    const targetMatcher = harness === 'claude-code' ? claudeTargetMatcher(event, claudeOpts) : (event === 'PostToolUse' ? 'Skill' : '');
    const isKnownMatcher = (gm: string) =>
      event === 'PostToolUse' && harness === 'claude-code' ? CLAUDE_POST_MATCHERS.has(gm) : gm === targetMatcher;
    const groups = doc.hooks?.[event] ?? [];
    if (!Array.isArray(groups)) throw new Error('Invalid hook groups.');
    let kept = false;
    let migratedTemplate: Item | null = null;
    const out: Group[] = [];
    groups.forEach((g, gi) => {
      if (!g || typeof g !== 'object' || Array.isArray(g) || (g.hooks !== undefined && !Array.isArray(g.hooks)))
        throw new Error('Invalid hook group.');
      if (!g.hooks?.length) {
        out.push(g);
        return;
      }
      const gm = g.matcher ?? '';
      const exactMatcher = gm === targetMatcher;
      const knownMatcher = isKnownMatcher(gm);
      const items: Item[] = [];
      g.hooks.forEach((h, hi) => {
        const key = state + ':' + gi + ':' + hi;
        if (copies && owned(h, sub, 'claude-code', target)) {
          moves.set(key, null);
          return;
        }
        if (remove !== 'copies' && knownMatcher && owned(h, sub, harness, target)) {
          if (remove) {
            moves.set(key, null);
            return;
          }
          if (exactMatcher && !kept) {
            kept = true;
            const next = { ...h, command: command(target, sub, harness) };
            delete next._gskills;
            if (next.command !== h.command) changed.add(state + ':' + out.length + ':' + items.length);
            items.push(next);
            moves.set(key, state + ':' + out.length + ':' + (items.length - 1));
            return;
          }
          // Owned entry sits under a different known matcher (or is a duplicate):
          // remove it from this group without mutating foreign hooks' matcher;
          // remember its timeout/shape so we re-emit it cleanly in its own targetMatcher group.
          if (!exactMatcher && !kept && !migratedTemplate) {
            const next = { ...h, command: command(target, sub, harness) };
            delete next._gskills;
            migratedTemplate = next;
          }
          moves.set(key, null);
          return;
        }
        items.push(h);
        moves.set(key, state + ':' + out.length + ':' + (items.length - 1));
      });
      if (items.length) out.push({ ...g, hooks: items });
    });
    if (wanted && !kept) {
      changed.add(state + ':' + out.length + ':0');
      const item: Item = migratedTemplate ?? {
        type: 'command',
        command: command(target, sub, harness),
        timeout: harness === 'codex' ? 15 : 5,
      };
      out.push({
        ...(targetMatcher ? { matcher: targetMatcher } : {}),
        hooks: [item],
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
export function editClaudeHooks(
  settings: string,
  target: HookInstall,
  remove = false,
  opts: ClaudeHookOptions = {},
) {
  mkdirSync(dirname(settings), { recursive: true, mode: 0o700 });
  const p = destination(settings);
  withLock(p, () => {
    const old = contents(p),
      doc = JSON.parse(old ?? '{}'),
      before = JSON.stringify(doc);
    edit(doc, 'claude-code', target, remove, opts);
    if (JSON.stringify(doc) !== before) writeFileDurable(p, JSON.stringify(doc, null, 2) + '\n');
  });
}

function editScopedEventGroups(
  doc: Doc,
  harness: Carrier,
  target: HookInstall,
  remove: boolean,
  specs: readonly {
    event: string;
    sub: string;
    targetMatcher: string | null;
    knownMatchers: ReadonlySet<string>;
    timeout: number;
    strictKeys?: boolean;
  }[],
) {
  if (
    !doc ||
    typeof doc !== 'object' ||
    Array.isArray(doc) ||
    (doc.hooks !== undefined && (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks)))
  ) {
    throw new Error('Invalid hooks object.');
  }
  for (const spec of specs) {
    const groups = doc.hooks?.[spec.event] ?? [];
    if (!Array.isArray(groups)) throw new Error('Invalid hook groups.');
    let kept = false;
    const out: Group[] = [];
    for (const g of groups) {
      if (!g || typeof g !== 'object' || Array.isArray(g) || (g.hooks !== undefined && !Array.isArray(g.hooks))) {
        throw new Error('Invalid hook group.');
      }
      if (!g.hooks?.length) {
        out.push(g);
        continue;
      }
      const gm = typeof g.matcher === 'string' ? g.matcher : '';
      const hasMatcherKey = Object.hasOwn(g, 'matcher') && g.matcher !== undefined && g.matcher !== null && g.matcher !== '';
      const exactMatcher = spec.targetMatcher === null ? !hasMatcherKey : gm === spec.targetMatcher;
      const knownMatcher = spec.targetMatcher === null ? (!hasMatcherKey || spec.knownMatchers.has(gm)) : spec.knownMatchers.has(gm);
      const items: Item[] = [];
      for (const h of g.hooks) {
        if (knownMatcher && owned(h, spec.sub, harness, target)) {
          if (remove) continue;
          if (exactMatcher && !kept) {
            kept = true;
            if (spec.strictKeys) {
              items.push({ type: 'command', command: command(target, spec.sub, harness), timeout: spec.timeout });
            } else {
              const next: Item = { ...h, type: 'command', command: command(target, spec.sub, harness), timeout: spec.timeout };
              delete next._gskills;
              items.push(next);
            }
            continue;
          }
          continue;
        }
        items.push(h);
      }
      if (items.length) out.push({ ...g, hooks: items });
    }
    if (!remove && !kept) {
      const nextItem: Item = {
        type: 'command',
        command: command(target, spec.sub, harness),
        timeout: spec.timeout,
      };
      const nextGroup: Group = spec.targetMatcher !== null
        ? { matcher: spec.targetMatcher, hooks: [nextItem] }
        : { hooks: [nextItem] };
      out.push(nextGroup);
    }
    if (out.length) (doc.hooks ??= {})[spec.event] = out;
    else if (doc.hooks) delete doc.hooks[spec.event];
  }
  if (doc.hooks && Object.keys(doc.hooks).length === 0) delete doc.hooks;
}

const geminiSpecs = (opts?: GeminiHookOptions) => {
  const afterMatcher = opts?.afterToolMatcher ?? 'read_file';
  const knownAfter = new Set([...GEMINI_AFTER_TOOL_MATCHERS, afterMatcher]);
  return [
    { event: 'BeforeAgent', sub: 'before-agent', targetMatcher: null, knownMatchers: new Set(['']), timeout: 10000 },
    { event: 'SessionStart', sub: 'session-start', targetMatcher: null, knownMatchers: new Set(['']), timeout: 10000 },
    { event: 'AfterTool', sub: 'after-tool', targetMatcher: afterMatcher, knownMatchers: knownAfter, timeout: 5000 },
  ] as const;
};

export function editGeminiHooks(
  settings: string,
  target: HookInstall,
  remove = false,
  opts: GeminiHookOptions = {},
): GeminiEditResult {
  mkdirSync(dirname(settings), { recursive: true, mode: 0o700 });
  const p = destination(settings);
  return withLock(p, () => {
    const old = contents(p);
    const doc: Doc = JSON.parse(old ?? '{}');
    const before = JSON.stringify(doc);
    editScopedEventGroups(doc, 'gemini', target, remove, geminiSpecs(opts));
    const after = JSON.stringify(doc);
    const changed = after !== before;
    if (changed) writeFileDurable(p, JSON.stringify(doc, null, 2) + '\n');
    const hooksDisabled = doc.hooksConfig?.enabled === false;
    return {
      changed,
      hooksDisabled,
      ...(hooksDisabled && !remove
        ? {
            warning: {
              code: 'GEMINI_HOOKS_DISABLED' as const,
              settingsFile: settings,
              fix: 'Enable hooks in ' + settings + ' by setting "hooksConfig": { "enabled": true }.',
            },
          }
        : {}),
    };
  });
}

export function inspectGeminiHooks(
  file: string,
  target: HookInstall,
  opts: GeminiHookOptions = {},
): GeminiHookInspection {
  if (!existsSync(file)) {
    return { exists: false, valid: true, wired: false, hooksDisabled: false, missingEvents: ['BeforeAgent', 'SessionStart', 'AfterTool'] };
  }
  try {
    const doc: Doc = JSON.parse(readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      return { exists: true, valid: false, wired: false, hooksDisabled: false, missingEvents: ['BeforeAgent', 'SessionStart', 'AfterTool'], error: 'Invalid settings JSON root.' };
    }
    const hooksDisabled = doc.hooksConfig?.enabled === false;
    const missingEvents: string[] = [];
    for (const spec of geminiSpecs(opts)) {
      const ok = Boolean(
        doc.hooks?.[spec.event]?.some((g: Group) => {
          const gm = typeof g.matcher === 'string' ? g.matcher : '';
          const matcherOk = spec.targetMatcher === null ? gm === '' : spec.knownMatchers.has(gm);
          return matcherOk && g.hooks?.some((h) => owned(h, spec.sub, 'gemini', target) && ownedBunPresent(h));
        }),
      );
      if (!ok) missingEvents.push(spec.event);
    }
    return { exists: true, valid: true, wired: missingEvents.length === 0, hooksDisabled, missingEvents };
  } catch (e) {
    return { exists: true, valid: false, wired: false, hooksDisabled: false, missingEvents: ['BeforeAgent', 'SessionStart', 'AfterTool'], error: String((e as Error)?.message ?? e) };
  }
}

export function geminiHooksWired(file: string, target: HookInstall, opts: GeminiHookOptions = {}): boolean {
  return inspectGeminiHooks(file, target, opts).wired;
}

const MUSE_SPECS = [
  { event: 'UserPromptSubmit', sub: 'user-prompt', targetMatcher: null, knownMatchers: new Set(['']), timeout: 10, strictKeys: true },
  { event: 'SessionStart', sub: 'session-start', targetMatcher: null, knownMatchers: new Set(['']), timeout: 10, strictKeys: true },
  { event: 'PostToolUse', sub: 'post-tool-use', targetMatcher: 'Read|read_file', knownMatchers: MUSE_POST_MATCHERS, timeout: 10, strictKeys: true },
] as const;

const ALLOWED_MUSE_HANDLER_KEYS = new Set(['type', 'command', 'timeout']);

function isStrictMuseHandler(item: Item): boolean {
  const keys = Object.keys(item);
  return (
    keys.every((k) => ALLOWED_MUSE_HANDLER_KEYS.has(k)) &&
    item.type === 'command' &&
    typeof item.command === 'string' &&
    typeof item.timeout === 'number' &&
    Number.isInteger(item.timeout) &&
    item.timeout > 0
  );
}

export function editMuseHooks(settings: string, target: HookInstall, remove = false): { changed: boolean } {
  mkdirSync(dirname(settings), { recursive: true, mode: 0o700 });
  const p = destination(settings);
  return withLock(p, () => {
    const old = contents(p);
    const doc: Doc = JSON.parse(old ?? '{}');
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new Error('Invalid Muse settings JSON root.');
    }
    if (doc.schema_version !== undefined && doc.schema_version !== 1) {
      throw Object.assign(
        new Error(`Unsupported Muse settings schema_version: ${String(doc.schema_version)} (expected 1).`),
        {
          code: 'GSKILLS_MUSE_SETTINGS_UNSUPPORTED',
          settingsFile: settings,
          foundSchemaVersion: doc.schema_version,
        },
      );
    }
    const before = JSON.stringify(doc);
    if (!remove && doc.schema_version === undefined) {
      doc.schema_version = 1;
    }
    editScopedEventGroups(doc, 'muse', target, remove, MUSE_SPECS);
    const after = JSON.stringify(doc);
    const changed = after !== before;
    if (changed) writeFileDurable(p, JSON.stringify(doc, null, 2) + '\n');
    return { changed };
  });
}

export function inspectMuseHooks(file: string, target: HookInstall): MuseHookInspection {
  if (!existsSync(file)) {
    return {
      exists: false,
      valid: true,
      schemaVersion: undefined,
      unsupportedSchema: false,
      wired: false,
      missingEvents: ['UserPromptSubmit', 'SessionStart', 'PostToolUse'],
    };
  }
  try {
    const doc: Doc = JSON.parse(readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      return {
        exists: true,
        valid: false,
        schemaVersion: undefined,
        unsupportedSchema: false,
        wired: false,
        missingEvents: ['UserPromptSubmit', 'SessionStart', 'PostToolUse'],
        error: 'Invalid Muse settings JSON root.',
      };
    }
    const unsupportedSchema = doc.schema_version !== undefined && doc.schema_version !== 1;
    if (unsupportedSchema) {
      return {
        exists: true,
        valid: false,
        schemaVersion: doc.schema_version,
        unsupportedSchema: true,
        wired: false,
        missingEvents: ['UserPromptSubmit', 'SessionStart', 'PostToolUse'],
        error: `Unsupported schema_version: ${String(doc.schema_version)}`,
      };
    }
    const missingEvents: string[] = [];
    for (const spec of MUSE_SPECS) {
      const ok = Boolean(
        doc.hooks?.[spec.event]?.some((g: Group) => {
          const hasMatcherKey = Object.hasOwn(g, 'matcher');
          const matcherOk = spec.targetMatcher === null ? !hasMatcherKey : g.matcher === spec.targetMatcher;
          return (
            matcherOk &&
            g.hooks?.some((h) => owned(h, spec.sub, 'muse', target) && isStrictMuseHandler(h) && ownedBunPresent(h))
          );
        }),
      );
      if (!ok) missingEvents.push(spec.event);
    }
    const wired = doc.schema_version === 1 && missingEvents.length === 0;
    return { exists: true, valid: true, schemaVersion: doc.schema_version, unsupportedSchema: false, wired, missingEvents };
  } catch (e) {
    return {
      exists: true,
      valid: false,
      schemaVersion: undefined,
      unsupportedSchema: false,
      wired: false,
      missingEvents: ['UserPromptSubmit', 'SessionStart', 'PostToolUse'],
      error: String((e as Error)?.message ?? e),
    };
  }
}

export function museHooksWired(file: string, target: HookInstall): boolean {
  return inspectMuseHooks(file, target).wired;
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
      if (table.length === 2 && !st.array) continue;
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
export function editCodexHooks(hooks: string, config: string, target: HookInstall, remove: boolean | 'copies' = false) {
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
  strings: ['hook_event_name', 'session_id', 'tool_name', 'tool_input.name', 'tool_input.path', 'tool_input.file_path', 'extra.status', 'extra.result', 'extra.sender_id'],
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
  senderId?: string;
  actorId?: string;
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
    configFile?: string;
    env?: NodeJS.ProcessEnv;
    actorId?: string;
    audience?: 'owner' | 'others';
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
      senderId: f['extra.sender_id'],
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
  const now = opts.now ?? new Date();
  const activated = await noteActivated(stateRoot, rawName, 'hermes', now);
  const sid = typeof ev.sessionId === 'string' && ev.sessionId.trim() ? ev.sessionId.trim() : null;
  const effectiveActorId =
    (typeof opts.actorId === 'string' && opts.actorId.trim() ? opts.actorId.trim() : undefined)
    ?? (typeof ev.actorId === 'string' && ev.actorId.trim() ? ev.actorId.trim() : undefined)
    ?? (typeof ev.senderId === 'string' && ev.senderId.trim() ? ev.senderId.trim() : undefined);
  if (sid) {
    try {
      const appSettings = readResolverSettings(opts.configFile ?? join(stateRoot, 'config.json'), opts.env ?? process.env);
      if (appSettings.applicability.mode === 'on' && appSettings.applicability.invalid === null) {
        await confirmSessionTaskRead(stateRoot, sessionKey('on', 'hermes', sid), rawName, {
          ...(effectiveActorId ? { actorId: effectiveActorId } : {}),
          ...(opts.audience ? { audience: opts.audience } : {}),
          now: now.getTime(),
        });
      }
    } catch { /* never fail Hermes activation on session read confirmation */ }
  }
  return activated;
}

export interface PathActivationEvent {
  filePath?: string;
  cwd?: string;
  isError?: boolean;
  toolResponseError?: unknown;
  toolStatus?: string;
  toolResult?: string;
  sessionId?: string;
  actorId?: string;
}

export interface PathActivationOptions {
  authorizedIds?: ReadonlySet<string>;
  hiddenIds?: ReadonlySet<string>;
  hostShadowedIds?: ReadonlySet<string>;
  sessionSeen?: Set<string>;
  cwd?: string;
  homeDir?: string;
  now?: Date;
  audience?: 'owner' | 'others';
  configFile?: string;
  env?: NodeJS.ProcessEnv;
}

function isFailedToolRead(ev: PathActivationEvent): boolean {
  if (ev.isError === true) return true;
  if (ev.toolResponseError !== undefined && ev.toolResponseError !== null && ev.toolResponseError !== false && ev.toolResponseError !== '') {
    return true;
  }
  return isHermesSkillViewError(ev.toolStatus, ev.toolResult);
}

/**
 * Resolve a read tool's file path to an indexed catalog skill ID using exact
 * realpathSync comparison against catalogSkillPaths (never guessing from a
 * directory basename). Relative paths require an explicit cwd; bare basenames
 * without a matching realpath return null.
 */
export function resolvePathToCatalogSkillId(
  filePath: string | undefined,
  catalogPaths: ReadonlyMap<string, string>,
  opts: { cwd?: string; homeDir?: string } = {},
): string | null {
  if (!filePath || !catalogPaths.size) return null;
  let trimmed = filePath.trim();
  if (!trimmed) return null;
  const userHome = opts.homeDir ?? homedir();
  if (trimmed === '~') trimmed = userHome;
  else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) trimmed = join(userHome, trimmed.slice(2));
  let absPath: string;
  if (isAbsolute(trimmed)) {
    absPath = resolve(trimmed);
  } else if (opts.cwd && opts.cwd.trim()) {
    absPath = resolve(opts.cwd.trim(), trimmed);
  } else {
    return null;
  }
  let realTarget: string;
  try {
    realTarget = realpathSync(absPath);
    if (!statSync(realTarget).isFile()) return null;
  } catch {
    return null;
  }
  for (const [id, skillPath] of catalogPaths) {
    if (!skillPath) continue;
    try {
      if (realpathSync(skillPath) === realTarget) return id;
    } catch { /* ignore stale/missing skill paths on disk */ }
  }
  return null;
}

/**
 * Record path-routed skill activation into dormancy tracking for observable
 * harnesses (claude-code, openclaw, hermes, pi, gemini, muse) ONLY when the
 * read succeeded, resolves via realpathSync to an indexed authorized skill in
 * one of the specified catalogs, and has not already been seen in sessionSeen.
 */
export async function recordPathSkillActivation(
  stateRoot: string,
  harness: string,
  catalogs: readonly string[],
  event: PathActivationEvent,
  opts: PathActivationOptions = {},
): Promise<{ activated: boolean; id: string | null }> {
  if (!observable(harness)) return { activated: false, id: null };
  if (isFailedToolRead(event)) return { activated: false, id: null };
  if (!event.filePath) return { activated: false, id: null };
  let matchedId: string | null = null;
  let matchedCanon: string | null = null;
  let matchedCatalog: string | null = null;
  let matchedMeta: SkillMeta | null = null;
  for (const catalog of catalogs) {
    const cat = catalogSkills(stateRoot, catalog);
    if (!cat) continue;
    matchedId = resolvePathToCatalogSkillId(event.filePath, cat.paths, { cwd: opts.cwd ?? event.cwd, homeDir: opts.homeDir });
    if (matchedId) {
      matchedCatalog = catalog;
      matchedMeta = cat.metas.get(matchedId) ?? null;
      matchedCanon = cat.canonicalIds.get(matchedId) ?? canonicalPluginSkillId({ id: matchedId, name: '' });
      break;
    }
  }
  if (!matchedId) return { activated: false, id: null };
  if (opts.authorizedIds && !opts.authorizedIds.has(matchedId)) return { activated: false, id: null };
  const rc = matchedCatalog ? readReceipt(stateRoot, matchedCatalog) : null;
  const catView = rc && matchedCatalog ? { name: matchedCatalog, receipt: rc } : null;
  const disambigCanon = matchedMeta
    ? (isMarketplaceDisambiguatedRecord(matchedMeta, catView) ? matchedCanon : null)
    : null;
  const emptyCanon = new Map<string, string>();
  const normHidden = opts.hiddenIds?.size ? expandStockSkillIds(opts.hiddenIds) : undefined;
  if (
    isHostShadowedId(matchedId, normHidden, emptyCanon)
    || (disambigCanon !== null && isHostShadowedId(disambigCanon, normHidden, emptyCanon))
  ) {
    return { activated: false, id: null };
  }
  const normHostShadowed = opts.hostShadowedIds?.size ? expandStockSkillIds(opts.hostShadowedIds) : undefined;
  if (normHostShadowed?.size) {
    const shadowed = (!rc && matchedCatalog && isUnreceiptedProjectCatalog(matchedCatalog))
      ? false
      : matchedMeta
        ? isTrustedHostShadowedSkill(matchedMeta, catView, normHostShadowed, [disambigCanon])
        : (isHostShadowedId(matchedId, normHostShadowed, emptyCanon) || (disambigCanon !== null && isHostShadowedId(disambigCanon, normHostShadowed, emptyCanon)));
    if (shadowed) return { activated: false, id: null };
  }
  const now = opts.now ?? new Date();
  const sessionId = typeof event.sessionId === 'string' && event.sessionId.trim() ? event.sessionId.trim() : null;
  const dedupeKey = sessionId ? `${now.toISOString().slice(0, 10)}\0${sessionId}\0${matchedId}` : null;
  if (dedupeKey && opts.sessionSeen?.has(dedupeKey)) return { activated: false, id: matchedId };
  const activated = await noteActivated(stateRoot, matchedId, harness, now);
  if (activated === true && dedupeKey && opts.sessionSeen) {
    if (opts.sessionSeen.size >= 4096) {
      const oldest = opts.sessionSeen.values().next().value;
      if (oldest !== undefined) opts.sessionSeen.delete(oldest);
    }
    opts.sessionSeen.add(dedupeKey);
  }
  const appSettings = readResolverSettings(opts.configFile ?? join(stateRoot, 'config.json'), opts.env ?? process.env);
  const appOn = appSettings.applicability.mode === 'on' && appSettings.applicability.invalid === null;
  let mandatoryCheck = false;
  if (appOn && matchedCatalog) {
    const checkInfo = lookupTrustedMandatoryCheck(stateRoot, matchedCatalog, matchedId);
    if (checkInfo.mandatory) {
      mandatoryCheck = true;
      await recordMandatoryCheckTelemetry(stateRoot, harness, {
        event: 'mandatory_check_read',
        skill_id: matchedId,
        ...(checkInfo.gate_ids.length ? { gate_ids: checkInfo.gate_ids } : {}),
        ...(sessionId ? { session_id: sessionId } : {}),
      }, now);
    }
  }
  if (appOn && sessionId) {
    try {
      const sKey = sessionKey('on', harness, sessionId);
      await confirmSessionTaskRead(stateRoot, sKey, matchedId, {
        ...(matchedCatalog ? { catalog: matchedCatalog } : {}),
        ...(mandatoryCheck ? { mandatoryCheck: true } : {}),
        ...(event.actorId ? { actorId: event.actorId } : {}),
        ...(opts.audience ? { audience: opts.audience } : {}),
        now: now.getTime(),
      });
    } catch { /* never fail activation on session read confirmation */ }
  }
  return { activated, id: matchedId };
}

/**
 * Tier 2 strictly observational telemetry + confirmed session active-task promotion when
 * Claude PostToolUse:Skill activates a skill (returns true iff a trusted mandatory_check matched).
 */
export async function recordMandatoryCheckSkillActivation(
  stateRoot: string,
  harness: string,
  catalogs: readonly string[],
  skillId: string,
  opts: {
    sessionId?: string;
    now?: Date;
    configFile?: string;
    env?: NodeJS.ProcessEnv;
    actorId?: string;
    audience?: 'owner' | 'others';
    allowEstablish?: boolean;
  } = {},
): Promise<boolean> {
  let matchedMandatory = false;
  let matchedCatalog: string | undefined;
  for (const cat of catalogs) {
    const info = lookupTrustedMandatoryCheck(stateRoot, cat, skillId);
    if (info.mandatory) {
      matchedMandatory = true;
      matchedCatalog = cat;
      await recordMandatoryCheckTelemetry(stateRoot, harness, {
        event: 'mandatory_check_read',
        skill_id: skillId,
        ...(info.gate_ids.length ? { gate_ids: info.gate_ids } : {}),
        ...(opts.sessionId ? { session_id: opts.sessionId } : {}),
      }, opts.now);
      break;
    }
  }
  const sid = typeof opts.sessionId === 'string' && opts.sessionId.trim() ? opts.sessionId.trim() : null;
  if (sid) {
    try {
      const appSettings = readResolverSettings(opts.configFile ?? join(stateRoot, 'config.json'), opts.env ?? process.env);
      if (appSettings.applicability.mode === 'on' && appSettings.applicability.invalid === null) {
        await confirmSessionTaskRead(stateRoot, sessionKey('on', harness, sid), skillId, {
          ...(matchedCatalog ? { catalog: matchedCatalog } : {}),
          ...(matchedMandatory ? { mandatoryCheck: true } : {}),
          ...(opts.actorId ? { actorId: opts.actorId } : {}),
          ...(opts.audience ? { audience: opts.audience } : {}),
          ...(opts.allowEstablish ? { allowEstablish: true } : {}),
          now: (opts.now ?? new Date()).getTime(),
        });
      }
    } catch { /* never fail skill activation on session read confirmation */ }
  }
  return matchedMandatory;
}
