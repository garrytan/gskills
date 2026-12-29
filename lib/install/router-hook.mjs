import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { scanRouterCarriers } from '../core/hooks.js';
import { decodeLaneOutput, runSkillResolverLane } from '../core/hook-lane.js';
import { detectGbrainClaudeHooks } from './claude.mjs';
import { usesLocalResolver } from './profile.mjs';
import { gskillsPaths } from './util.mjs';
import { moreHint } from './more.mjs';
import { resolverRuntime } from './resolver.mjs';
import { followRoutingAllowed } from '../follow/follows.mjs';

function logYieldedNoPlugin(stateRoot, { owner = null, cwd = null } = {}) {
  try {
    const logsDir = path.join(stateRoot, 'skill-index', 'logs');
    fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    const day = new Date().toISOString().slice(0, 10);
    const file = path.join(logsDir, 'claude-code-' + day + '.jsonl');
    const row = {
      at: new Date().toISOString(),
      harness: 'claude-code',
      event: 'user-prompt',
      outcome: 'yielded_no_plugin',
      ...(owner ? { owner } : {}),
      ...(cwd ? { cwd } : {}),
    };
    fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
  } catch {}
}

export async function routeTurn(home, state, harness, input, { event = null, hiddenSkills = null, allowOptInHint = undefined } = {}) {
  const env = { ...process.env, GSKILLS_HOME: home };
  if (String(env.GSKILLS_RESOLVER ?? '').trim().toLowerCase() === 'off') return '';
  if (!followRoutingAllowed(env, harness)) return '';
  const baseRuntime = resolverRuntime(gskillsPaths(env), state, env, harness);
  const runtime = Array.isArray(hiddenSkills) && hiddenSkills.length ? { ...baseRuntime, hiddenSkills } : baseRuntime;
  const localHermesFallback = harness === 'hermes' && state.harnesses?.hermes?.gbrain_coexistence === 'gbrain-fallback';
  const isResolverOnly = Boolean(state.harnesses?.[harness]?.resolver_only);
  const offline = harness === 'gemini' || harness === 'muse' || isResolverOnly;
  if (harness === 'claude-code' && isResolverOnly) {
    const rawCwd = event?.cwd ?? input?.cwd;
    const cwd = typeof rawCwd === 'string' && rawCwd ? rawCwd : process.cwd();
    const election = await scanRouterCarriers('claude-code', 'user-prompt', cwd, runtime, undefined, env);
    const liveGbrain = detectGbrainClaudeHooks(gskillsPaths(env), { cwd });
    if (election?.shouldYield || liveGbrain.present) {
      logYieldedNoPlugin(runtime.paths.stateRoot, {
        owner: election?.owner ?? liveGbrain.settingsFile ?? null,
        cwd,
      });
      return '';
    }
  }
  let more = '';
  if (state.level && allowOptInHint !== false) {
    try { more = await moreHint(gskillsPaths(env), (event ?? input)?.prompt, env); } catch {}
  }
  let block = '';
  await runSkillResolverLane('user-prompt', harness, {
    runtime,
    env,
    ...(offline ? { offline: true } : {}),
    ...(more ? { allowOptInHint: false } : allowOptInHint !== undefined ? { allowOptInHint } : {}),
    ...(event ? { event } : { stdin: Readable.from([JSON.stringify(input)]) }),
    exit: () => {},
    adapters: (usesLocalResolver(state) || localHermesFallback || isResolverOnly) ? {
      spawn: { spawnDetached(argv) {
        if (argv.slice(0, 5).join(' ') !== 'gskills skills index build --catalog' || !Object.values(state.harnesses).some((h) => h.catalog === argv[5])) return false;
        const flags = !process.versions.bun ? [] : process.platform === 'win32' ? ['--no-env-file', '--config=NUL', '--tsconfig-override=C:\\NUL', '--env-file=C:\\NUL'] : ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', '--env-file=/dev/null'];
        const child = spawn(process.execPath, [...flags, path.join(home, 'app/lib/install/cli.mjs'), ...argv.slice(1, 6)], { detached: true, stdio: 'ignore', env });
        child.on('error', () => {});
        child.unref();
        return true;
      } },
    } : undefined,
    write: async (line) => { block = decodeLaneOutput(harness, line); },
  });
  return [block, more].filter(Boolean).join('\n\n');
}
