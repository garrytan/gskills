import path from 'node:path';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { runSkillResolverLane } from '../core/hook-lane.js';
import { gskillsPaths } from './util.mjs';
import { resolverRuntime } from './resolver.mjs';
import { followRoutingAllowed } from '../follow/follows.mjs';

export async function routeTurn(home, state, harness, input) {
  if (!followRoutingAllowed(process.env, harness)) return '';
  const runtime = resolverRuntime(gskillsPaths(), state);
  let block = '';
  await runSkillResolverLane('user-prompt', harness, {
    runtime, stdin: Readable.from([JSON.stringify(input)]), exit: () => {},
    adapters: state.install_profile === 'standalone' ? {
      spawn: { spawnDetached(argv) {
        if (argv.slice(0, 5).join(' ') !== 'gskills skills index build --catalog' || !Object.values(state.harnesses).some((h) => h.catalog === argv[5])) return false;
        const flags = process.versions.bun ? ['--no-env-file', '--config=' + (process.platform === 'win32' ? 'NUL' : '/dev/null')] : [];
        const child = spawn(process.execPath, [...flags, path.join(home, 'app/lib/install/cli.mjs'), ...argv.slice(1, 6)], { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
        return true;
      } },
    } : undefined,
    write: async (line) => { block = JSON.parse(line).hookSpecificOutput.additionalContext; },
  });
  return block;
}
