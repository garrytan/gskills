import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

export interface TurnInput { message: string; harness: string; top_k: number; top_gate: number; min_match_strength?: string; session_id?: string }
export interface Suggestion { id: string; name: string; score: number; match_strength: string; catalog: string }
export interface TurnOutput {
  block: string;
  block_tokens: number;
  suggestions: Suggestion[];
  no_skill: boolean;
  block_reason: string | null;
  budget_exhausted: boolean;
  catalog_hash: string;
  gbrain_version: string;
  error?: { code: string; message?: string } | null;
}

export interface Engine {
  kind: 'cli' | 'lib';
  build(gbrainHome: string, args: string[]): void;
  resolve(gbrainHome: string, catalogs: string[], input: TurnInput): Promise<TurnOutput>;
  version(): string;
}

const childEnv = (gbrainHome: string) => ({ ...process.env, GBRAIN_HOME: gbrainHome, GBRAIN_SKILLS_NO_AUTOREBUILD: '1', NO_COLOR: '1' });

/** `gbrain` as a command line, e.g. ["gbrain"] or ["bun", "/src/gbrain/src/cli.ts"]. */
export function cliEngine(cmd: string[]): Engine {
  const run = (gbrainHome: string, args: string[], input?: string) => {
    const r = spawnSync(cmd[0]!, [...cmd.slice(1), ...args], { env: childEnv(gbrainHome), input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.error) throw r.error;
    return r;
  };
  return {
    kind: 'cli',
    build(gbrainHome, args) {
      const r = run(gbrainHome, ['skills', 'index', 'build', ...args]);
      if (r.status !== 0) throw new Error(`gbrain skills index build ${args.join(' ')} failed (exit ${r.status}): ${r.stderr.trim()}`);
    },
    async resolve(gbrainHome, catalogs, input) {
      const r = run(gbrainHome, ['skills', 'resolve', ...catalogs.flatMap(c => ['--catalog', c]), '--input-json', '-', '--json'], JSON.stringify(input));
      if (r.status !== 0) throw new Error(`gbrain skills resolve failed (exit ${r.status}): ${r.stderr.trim()}`);
      return JSON.parse(r.stdout) as TurnOutput;
    },
    version() {
      const r = spawnSync(cmd[0]!, [...cmd.slice(1), '--version'], { encoding: 'utf8' });
      return (r.stdout || '').trim();
    },
  };
}

/**
 * The same resolver called in-process from a GBrain source checkout: identical
 * output to `gbrain skills resolve --json` outside `meta`, without one process
 * per row. Builds still go through the CLI.
 */
export async function libEngine(cmd: string[], gbrainSrc: string): Promise<Engine> {
  const mod = await import(join(gbrainSrc, 'src', 'core', 'skills', 'resolver', 'index.ts'));
  const cli = cliEngine(cmd);
  return {
    kind: 'lib',
    build: cli.build,
    async resolve(gbrainHome, catalogs, input) {
      const r = await mod.resolveSkills(input, { home: join(gbrainHome, '.gbrain'), catalogs, env: childEnv(gbrainHome) });
      if (input.session_id) await r.commit();
      return r.output as TurnOutput;
    },
    version: () => String(mod.GBRAIN_VERSION),
  };
}
