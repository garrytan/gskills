import path from 'node:path';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { decodeLaneOutput, runSkillResolverLane } from '../core/hook-lane.js';
import { usesLocalResolver } from './profile.mjs';
import { gskillsPaths } from './util.mjs';
import { resolverRuntime } from './resolver.mjs';
import { followRoutingAllowed } from '../follow/follows.mjs';

export async function routeTurn(home, state, harness, input, { event = null, hiddenSkills = null } = {}) {
  const env = { ...process.env, GSKILLS_HOME: home };
  if (String(env.GSKILLS_RESOLVER ?? '').trim().toLowerCase() === 'off') return '';
  if (!followRoutingAllowed(env, harness)) return '';
  const baseRuntime = resolverRuntime(gskillsPaths(env), state, env, harness);
  const runtime = Array.isArray(hiddenSkills) && hiddenSkills.length ? { ...baseRuntime, hiddenSkills } : baseRuntime;
  const localHermesFallback = harness === 'hermes' && state.harnesses?.hermes?.gbrain_coexistence === 'gbrain-fallback';
  const offline = harness === 'gemini' || harness === 'muse' || Boolean(state.harnesses?.[harness]?.resolver_only);
  let block = '';
  await runSkillResolverLane('user-prompt', harness, {
    runtime,
    env,
    ...(offline ? { offline: true } : {}),
    ...(event ? { event } : { stdin: Readable.from([JSON.stringify(input)]) }),
    exit: () => {},
    adapters: (usesLocalResolver(state) || localHermesFallback) ? {
      spawn: { spawnDetached(argv) {
        if (argv.slice(0, 5).join(' ') !== 'gskills skills index build --catalog' || !Object.values(state.harnesses).some((h) => h.catalog === argv[5])) return false;
        const flags = process.versions.bun ? ['--no-env-file', '--config=' + (process.platform === 'win32' ? 'NUL' : '/dev/null')] : [];
        const child = spawn(process.execPath, [...flags, path.join(home, 'app/lib/install/cli.mjs'), ...argv.slice(1, 6)], { detached: true, stdio: 'ignore', env });
        child.on('error', () => {});
        child.unref();
        return true;
      } },
    } : undefined,
    write: async (line) => { block = decodeLaneOutput(harness, line); },
  });
  return block;
}
