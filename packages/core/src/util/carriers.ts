import { codexInventory } from './codex-inventory.js';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { gbrainStateRoot, gskillsStateRoot, type HostRuntimeData, type HostAdapters } from '../host.js';
import {
  dispatcherScript,
  isSkillResolverCommand,
  isSkillResolverEntry,
  SKILL_RESOLVER_MARKER,
} from './lane-identity.js';
import { shellWords } from './shell-words.js';
import type { LaneHarness } from '../resolver/hook-lane.js';
export const LANE_PAYLOAD_CHARS_DEFAULT = 4000;
export const LANE_PAYLOAD_CHARS_MIN = 500;
export const LANE_PAYLOAD_CHARS_MAX = 10_000;
const CONFIG_CAP_BYTES = 1024 * 1024;
export async function readJsonFile(path: string, cap = CONFIG_CAP_BYTES): Promise<unknown> {
  if ((await stat(path)).size > cap) throw new Error('too large');
  return JSON.parse(await readFile(path, 'utf8'));
}

/**
 * The GBRAIN_HOME of the skill-resolver wiring that owns this event: the
 * first lane entry, in carrier order, whose home has the lane on for this
 * harness. Undefined when none does (a manual run, or every wiring off).
 * Async reads only; an unreadable carrier or home is skipped.
 */
export async function scanRouterCarriers(
  harness: LaneHarness,
  event: 'user-prompt' | 'session-start',
  cwd: string,
  runtime: HostRuntimeData,
  adapters?: HostAdapters,
  env: NodeJS.ProcessEnv = process.env,
) {
  type Candidate = { owner: string; host: string; legacy: boolean };
  let first: Candidate | undefined, firstStandalone: Candidate | undefined, firstLegacy: Candidate | undefined;
  const eventKey = event === 'user-prompt' ? 'UserPromptSubmit' : 'SessionStart';
  const entries: { command?: unknown; _gskills?: unknown; _gbrain?: unknown }[] = [];
  if (harness === 'codex') {
    entries.push(
      ...(await (adapters?.effectiveCodexHooks?.(eventKey, cwd) ?? codexInventory(runtime, eventKey, cwd, env))),
    );
  } else if (harness === 'claude-code') {
    for (const p of [
      ...runtime.paths.claudeManagedSettings,
      join(cwd, '.claude', 'settings.local.json'),
      join(cwd, '.claude', 'settings.json'),
      runtime.paths.claudeUserSettings,
    ]) {
      try {
        const doc = (await readJsonFile(p)) as { hooks?: Record<string, { hooks?: unknown[] }[]> };
        for (const group of doc.hooks?.[eventKey] ?? [])
          for (const entry of group?.hooks ?? []) if (entry && typeof entry === 'object') entries.push(entry);
      } catch {
        continue;
      }
    }
  }
  const parsed = entries.flatMap((entry) => {
    if (typeof entry.command !== 'string') return [];
    const words = shellWords(entry.command) ?? [];
    const dispatcher = dispatcherScript(words, event === 'user-prompt' ? 'user-prompt' : 'session-start', harness);
    if (!dispatcher && !(harness === 'codex' ? isSkillResolverCommand(entry.command) : isSkillResolverEntry(entry)))
      return [];
    const vars: Record<string, string> = {};
    for (let i = words[0] === 'env' ? 1 : 0; i < words.length; i++) {
      const match = /^([A-Z_][A-Z0-9_]*)=([\s\S]*)$/.exec(words[i]);
      if (!match) break;
      vars[match[1]] = match[2];
    }
    const standalone = Boolean(dispatcher || vars.GSKILLS_HOOK_LANE || entry._gskills === SKILL_RESOLVER_MARKER);
    return [{ vars, standalone }];
  });
  const inherited = { ...env };
  const rootKeys = ['GBRAIN_HOME', 'GSKILLS_HOME', 'GSKILLS_STATE_ROOT'] as const;
  for (const { vars, standalone } of parsed) {
    if ((standalone ? 'gskills' : 'gbrain') !== runtime.hostId) continue;
    const assigned = rootKeys.filter((key) => Object.hasOwn(vars, key));
    if (!assigned.length || assigned.some((key) => vars[key] !== env[key])) continue;
    const settings = { ...env, ...vars };
    try {
      const root = (standalone ? gskillsStateRoot : gbrainStateRoot)(
        settings,
        settings.HOME || settings.USERPROFILE || homedir(),
      );
      if (relative(root, runtime.paths.stateRoot) !== '') continue;
      const s = await readLaneSettings(runtime.paths.configFile, settings);
      if (!s.enabled || !s.harnesses.includes(harness)) continue;
      for (const key of assigned) delete inherited[key];
    } catch {
      continue;
    }
  }
  for (const { vars, standalone } of parsed) {
    try {
      const settings = { ...inherited, ...vars };
      const root = (standalone ? gskillsStateRoot : gbrainStateRoot)(
        settings,
        settings.HOME || settings.USERPROFILE || homedir(),
      );
      const own = relative(root, runtime.paths.stateRoot) === '';
      const file = own
        ? runtime.paths.configFile
        : (adapters?.resolveForeignConfigFile?.(root, vars) ?? join(root, 'config.json'));
      const s = await readLaneSettings(file, settings);
      if (!s.enabled || !s.harnesses.includes(harness)) continue;
      const candidate = {
        owner: own ? runtime.paths.stateRoot : root,
        host: standalone ? 'gskills' : 'gbrain',
        legacy: !standalone && vars.GSKILLS_CORE_ROUTER !== '1',
      };
      first ??= candidate;
      if (standalone) firstStandalone ??= candidate;
      if (candidate.legacy) firstLegacy ??= candidate;
    } catch {
      continue;
    }
  }
  const winner =
    event === 'user-prompt'
      ? (firstLegacy ?? first)
      : event === 'session-start' && runtime.hostId === 'gskills' && firstLegacy
        ? firstStandalone
        : first;
  return {
    owner: winner?.owner,
    legacy: !!winner?.legacy && event === 'user-prompt',
    shouldYield: !!winner && (winner.host !== runtime.hostId || relative(winner.owner, runtime.paths.stateRoot) !== ''),
  };
}

export async function skillResolverOwner(...args: Parameters<typeof scanRouterCarriers>) {
  return (await scanRouterCarriers(...args)).owner;
}

export interface LaneSettings {
  state: 'absent' | 'unreadable' | 'invalid' | 'ok';
  enabled: boolean;
  harnesses: string[];
  payloadChars: number;
  autoRebuild: boolean;
  section: Record<string, unknown>;
}

/** skills.resolver from <home>/config.json, async. absent: no file; unreadable: a file gbrain cannot read or parse. */
export async function readLaneSettings(configFile: string, env: NodeJS.ProcessEnv): Promise<LaneSettings> {
  const base: LaneSettings = {
    state: 'ok',
    enabled: false,
    harnesses: [],
    payloadChars: LANE_PAYLOAD_CHARS_DEFAULT,
    autoRebuild: env.GBRAIN_SKILLS_NO_AUTOREBUILD !== '1' && env.GSKILLS_SKILLS_NO_AUTOREBUILD !== '1',
    section: {},
  };
  let cfg: unknown;
  try {
    cfg = await readJsonFile(configFile);
  } catch (e) {
    return { ...base, state: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable' };
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { ...base, state: 'unreadable' };
  const r = (cfg as { skills?: { resolver?: Record<string, unknown> } }).skills?.resolver;
  if (!r || typeof r !== 'object') return base;
  const chars = r.lane_payload_chars;
  const validChars =
    chars === undefined ||
    (Number.isInteger(chars) &&
      (chars as number) >= LANE_PAYLOAD_CHARS_MIN &&
      (chars as number) <= LANE_PAYLOAD_CHARS_MAX);
  return {
    state: validChars ? 'ok' : 'invalid',
    enabled: r.enabled === true,
    harnesses: Array.isArray(r.harnesses) ? r.harnesses.filter((h): h is string => typeof h === 'string') : [],
    payloadChars: validChars && chars !== undefined ? (chars as number) : LANE_PAYLOAD_CHARS_DEFAULT,
    autoRebuild: base.autoRebuild && r.auto_rebuild !== false,
    section: r,
  };
}
