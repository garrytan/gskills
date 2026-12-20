import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = resolve(import.meta.dir, '..', '..');
const COLD_WORKER = join(import.meta.dir, 'core-cold-worker.mjs');

export type EngineKind = 'gbrain' | 'core';

export const CORE_ENGINE_DIRS = ['packages/core/src', 'lib/core'] as const;

export interface TurnInput {
  message: string;
  harness: string;
  top_k: number;
  top_gate: number;
  min_match_strength?: string;
  session_id?: string;
}

export interface Suggestion {
  id: string;
  name: string;
  score: number;
  match_strength: string;
  catalog: string;
}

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
  kind: 'cli' | 'lib' | 'core';
  engineKind: EngineKind;
  build(gbrainHome: string, args: string[]): Promise<void>;
  resolve(gbrainHome: string, catalogs: string[], input: TurnInput): Promise<TurnOutput>;
  version(): string;
  rawVersion?(): string;
  engineVersion(): string;
  engineSha256(): string | null;
  close(): Promise<void>;
}

export interface EngineDiagnostic {
  code: string;
  op: 'build' | 'resolve' | 'parity';
  engine: string;
  engineVersion?: string | null;
  setup?: string;
  rowId?: string;
  exitCode?: number | null;
  signal?: string | null;
  detail?: string;
  tracePath?: string;
}

const SECRET_ENV_KEY = /(?:^|_)(?:API_KEY|ACCESS_KEY|SECRET|SECRET_KEY|TOKEN|PASSWORD|PASSWD|PAT|CREDENTIALS?|AUTH|PRIVATE_KEY)(?:$|_)|(?:DATABASE|REDIS|MONGO|POSTGRES|MYSQL|AMQP)_URL$/i;
const SECRET_FIELD_SUFFIX = /(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|authorization|credentials?)$/i;
const MAX_SCRUB_SCAN_CHARS = 16384;
export const COLD_WORKER_TIMEOUT_MS = 30_000;

const isKeyChar = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45 || c === 46;

/** Single-pass O(n) redactor for quoted or unquoted secret key=value / "key": "value" pairs (including truncated values). */
function redactKeyValueSecrets(s: string): string {
  let out = '';
  let last = 0;
  const n = s.length;
  for (let i = 0; i < n; i++) {
    const ch = s.charCodeAt(i);
    if (ch !== 58 && ch !== 61) continue;
    let kEnd = i;
    while (kEnd > last && (s.charCodeAt(kEnd - 1) === 32 || s.charCodeAt(kEnd - 1) === 9)) kEnd--;
    let quote = 0;
    if (kEnd > last && (s.charCodeAt(kEnd - 1) === 34 || s.charCodeAt(kEnd - 1) === 39)) {
      quote = s.charCodeAt(kEnd - 1);
      kEnd--;
    }
    let kStart = kEnd;
    const minStart = Math.max(last, kEnd - 64);
    while (kStart > minStart && isKeyChar(s.charCodeAt(kStart - 1))) kStart--;
    if (kStart === kEnd) continue;
    if (quote !== 0 && (kStart === 0 || s.charCodeAt(kStart - 1) !== quote)) continue;
    const key = s.slice(kStart, kEnd);
    if (!SECRET_FIELD_SUFFIX.test(key)) continue;

    let vStart = i + 1;
    while (vStart < n && (s.charCodeAt(vStart) === 32 || s.charCodeAt(vStart) === 9)) vStart++;
    if (vStart >= n) continue;

    let vEnd = vStart;
    const vq = s.charCodeAt(vStart);
    if (vq === 34 || vq === 39) {
      vEnd = vStart + 1;
      while (vEnd < n) {
        const c = s.charCodeAt(vEnd);
        if (c === 92 && vEnd + 1 < n) { vEnd += 2; continue; }
        if (c === vq) { vEnd++; break; }
        vEnd++;
      }
    } else {
      while (vEnd < n) {
        const c = s.charCodeAt(vEnd);
        if (c <= 32 || c === 44 || c === 59 || c === 125 || c === 93) break;
        vEnd++;
      }
    }
    if (vEnd <= vStart) continue;
    out += s.slice(last, vStart) + '[REDACTED]';
    last = vEnd;
    i = vEnd - 1;
  }
  return last === 0 ? s : out + s.slice(last);
}

/** Bound and redact diagnostic text in linear time so secrets and raw child stderr never leak into logs or receipts. */
export function scrubDiagnostic(text: string, maxLen = 500): string {
  const raw = String(text ?? '');
  const wasLong = raw.length > MAX_SCRUB_SCAN_CHARS;
  const bounded = wasLong ? raw.slice(0, MAX_SCRUB_SCAN_CHARS) : raw;
  const pemScrubbed = bounded
    .replace(/-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{5}[\s\S]*?-{5}END [A-Z0-9 ]*PRIVATE KEY-{5}/g, '[REDACTED_KEY]')
    .replace(/-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{5}[\s\S]*$/g, '[REDACTED_KEY]');
  const cleaned = redactKeyValueSecrets(
    pemScrubbed
      .replace(/([a-z][a-z0-9+.-]{0,16}:\/\/)([^:@\s/]{1,128}:[^@\s/]{1,256})@/gi, '$1[REDACTED]@')
      .replace(/(?:Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
      .replace(/\b(?:sk[-][A-Za-z0-9_-]{8,}|gh[pousr][_][A-Za-z0-9_]{8,}|github[_]pat[_][A-Za-z0-9_]{8,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{16,}|xox[baprs][-][A-Za-z0-9-]{8,})\b/g, '[REDACTED]'),
  )
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  const full = wasLong ? cleaned + ' ...[truncated]' : cleaned;
  if (full.length <= maxLen) return full;
  return full.slice(0, Math.max(0, maxLen - 14)).trimEnd() + ' ...[truncated]';
}

export function formatEngineDiagnostic(d: EngineDiagnostic): string {
  const parts: string[] = [
    d.code,
    `op=${d.op}`,
    `engine=${d.engine}`,
  ];
  if (d.engineVersion) parts.push(`version=${d.engineVersion}`);
  if (d.setup) parts.push(`setup=${d.setup}`);
  if (d.rowId) parts.push(`row=${d.rowId}`);
  if (d.exitCode !== undefined && d.exitCode !== null) parts.push(`exit=${d.exitCode}`);
  if (d.signal) parts.push(`signal=${d.signal}`);
  if (d.tracePath) parts.push(`trace=${d.tracePath}`);
  parts.push('doc=bench/README.md');
  const detail = d.detail ? scrubDiagnostic(d.detail, 320) : '';
  return detail ? `${parts.join(' ')}: ${detail}` : parts.join(' ');
}

const childEnv = (gbrainHome: string) => ({
  ...process.env,
  GBRAIN_HOME: gbrainHome,
  GBRAIN_SKILLS_NO_AUTOREBUILD: '1',
  NO_COLOR: '1',
});

const APPLICABILITY_ENV_KEYS = new Set(['GSKILLS_APPLICABILITY_LAYER', 'GBRAIN_APPLICABILITY_LAYER']);

/** Offline, secret-stripped environment for @gskills/core in-process and cold-worker invocations. */
export function coreChildEnv(gbrainHome: string, applicabilityLayer: 'on' | 'off' = 'on'): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SECRET_ENV_KEY.test(k)) continue;
    if (APPLICABILITY_ENV_KEYS.has(k)) continue;
    env[k] = v;
  }
  env.GBRAIN_HOME = gbrainHome;
  env.GSKILLS_STATE_ROOT = join(gbrainHome, '.gbrain');
  env.GBRAIN_SKILLS_NO_AUTOREBUILD = '1';
  env.GSKILLS_SKILLS_NO_AUTOREBUILD = '1';
  env.GSKILLS_APPLICABILITY_LAYER = applicabilityLayer;
  env.NO_COLOR = '1';
  return env;
}

function repoBundledSkillDigests(repo: string): Record<string, string> {
  const skillsDir = join(repo, 'skills');
  const digests: Record<string, string> = {};
  if (!existsSync(skillsDir)) return digests;
  try {
    for (const ent of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name.startsWith('_')) continue;
      const md = join(skillsDir, ent.name, 'SKILL.md');
      try {
        if (statSync(md).isFile()) {
          digests[ent.name] = createHash('sha256').update(readFileSync(md)).digest('hex');
        }
      } catch { /* ignore unreadable */ }
    }
  } catch { /* ignore */ }
  return digests;
}

/** Isolated HostRuntimeData pointing @gskills/core at a bench setup's gbrainHome/.gbrain root. */
export function coreBenchRuntime(gbrainHome: string, hostVersion: string, repo = REPO) {
  const stateRoot = join(gbrainHome, '.gbrain');
  const fakeClaude = join(gbrainHome, '.claude');
  const fakeCodex = join(gbrainHome, '.codex');
  const skillSha256 = repoBundledSkillDigests(repo);
  return {
    hostId: 'gskills',
    hostVersion,
    rebuildCommandPrefix: ['gskills'],
    allowedRebuildPrefixes: ['gskills'],
    ...(Object.keys(skillSha256).length ? { bundledSkillsTrust: { roots: [gbrainHome, join(repo, 'skills')], skillSha256 } } : {}),
    paths: {
      stateRoot,
      configFile: join(stateRoot, 'config.json'),
      claudeUserSettings: join(fakeClaude, 'settings.json'),
      claudeManagedSettings: [] as readonly string[],
      claudeUserSkillsDir: join(fakeClaude, 'skills'),
      codexHooksFile: join(fakeCodex, 'hooks.json'),
      codexConfigFile: join(fakeCodex, 'config.toml'),
    },
  };
}

/**
 * Canonical SHA-256 over sorted relative paths + file bytes of packages/core/src/ and lib/core/.
 * Returns null when the tree lacks the core engine layout; throws on symlinks inside engine inputs.
 */
export function computeCoreEngineSha256(repo = REPO): string | null {
  const resolverSrc = join(repo, 'packages', 'core', 'src', 'resolver');
  const resolverBundle = join(repo, 'lib', 'core', 'resolver.js');
  const srcStat = lstatSync(resolverSrc, { throwIfNoEntry: false });
  const bundleStat = lstatSync(resolverBundle, { throwIfNoEntry: false });
  if (!srcStat || !srcStat.isDirectory() || !bundleStat || !bundleStat.isFile()) return null;

  const files: string[] = [];
  const walk = (absDir: string, relDir: string) => {
    const entries = readdirSync(absDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const abs = join(absDir, ent.name);
      if (ent.isSymbolicLink()) {
        throw new Error(`BENCH_ENGINE_SYMLINK: refusing symlink inside core engine inputs: ${rel}`);
      }
      if (ent.isDirectory()) {
        walk(abs, rel);
      } else if (ent.isFile()) {
        files.push(rel);
      }
    }
  };

  for (const dir of CORE_ENGINE_DIRS) {
    const abs = join(repo, dir);
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isSymbolicLink()) {
      throw new Error(`BENCH_ENGINE_SYMLINK: refusing symlink inside core engine inputs: ${dir}`);
    }
    if (!st.isDirectory()) return null;
    walk(abs, dir);
  }

  let included = files;
  if (files.length && existsSync(join(repo, '.git'))) {
    const ign = spawnSync('git', ['-C', repo, 'check-ignore', '-z', '--stdin'], {
      input: files.join('\0') + '\0',
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (ign.status === 0 && ign.stdout) {
      const ignored = new Set(ign.stdout.split('\0').filter(Boolean));
      if (ignored.size) included = files.filter((rel) => !ignored.has(rel));
    }
  }

  included.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = createHash('sha256');
  for (const rel of included) {
    const data = readFileSync(join(repo, rel));
    hash.update(Buffer.from(`${rel}\0${data.byteLength}\0`, 'utf8'));
    hash.update(data);
  }
  return hash.digest('hex');
}

export interface CoreBuildInput {
  catalog: string;
  dirs?: string[];
  bundled?: boolean;
  claudePlugins?: string;
  routing?: string;
  harness?: string;
  scope?: 'user' | 'project';
}

/** Parse bench/lib/topology.ts build argv into @gskills/core buildSkillIndex BuildInput. */
export function parseBuildArgs(args: readonly string[]): CoreBuildInput {
  let catalog: string | undefined;
  const dirs: string[] = [];
  let bundled = false;
  let claudePlugins: string | undefined;
  let routing: string | undefined;
  let harness: string | undefined;
  let scope: 'user' | 'project' | undefined;

  const needVal = (flag: string, i: number): string => {
    const v = args[i + 1];
    if (v === undefined || v.startsWith('--')) {
      throw new Error(`BENCH_ENGINE_BUILD_ARGS: ${flag} requires a value`);
    }
    return v;
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--catalog') { catalog = needVal(a, i); i++; }
    else if (a === '--dir') { dirs.push(needVal(a, i)); i++; }
    else if (a === '--claude-plugins') { claudePlugins = needVal(a, i); i++; }
    else if (a === '--harness') { harness = needVal(a, i); i++; }
    else if (a === '--routing') { routing = needVal(a, i); i++; }
    else if (a === '--bundled') { bundled = true; }
    else if (a === '--scope') {
      const v = needVal(a, i); i++;
      if (v !== 'user' && v !== 'project') throw new Error(`BENCH_ENGINE_BUILD_ARGS: invalid --scope "${v}"`);
      scope = v;
    } else {
      throw new Error(`BENCH_ENGINE_BUILD_ARGS: unsupported build flag "${a}"`);
    }
  }

  if (!catalog) throw new Error('BENCH_ENGINE_BUILD_ARGS: --catalog is required');
  return {
    catalog,
    ...(dirs.length ? { dirs } : {}),
    ...(bundled ? { bundled: true } : {}),
    ...(claudePlugins ? { claudePlugins } : {}),
    ...(routing ? { routing } : {}),
    ...(harness ? { harness } : {}),
    ...(scope ? { scope } : {}),
  };
}

/** `gbrain` as a command line, e.g. ["gbrain"] or ["bun", "/src/gbrain/src/cli.ts"]. */
export function cliEngine(cmd: string[]): Engine {
  let cachedVersion: string | null = null;
  const run = (gbrainHome: string, args: string[], input?: string) => {
    const r = spawnSync(cmd[0]!, [...cmd.slice(1), ...args], { env: childEnv(gbrainHome), input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.error) throw r.error;
    return r;
  };
  const readVersion = () => {
    if (cachedVersion === null) {
      const r = spawnSync(cmd[0]!, [...cmd.slice(1), '--version'], { encoding: 'utf8' });
      cachedVersion = (r.stdout || '').trim();
    }
    return cachedVersion;
  };
  return {
    kind: 'cli',
    engineKind: 'gbrain',
    async build(gbrainHome, args) {
      const r = run(gbrainHome, ['skills', 'index', 'build', ...args]);
      if (r.status !== 0) {
        throw new Error(formatEngineDiagnostic({
          code: 'BENCH_ENGINE_BUILD_FAILED',
          op: 'build',
          engine: 'gbrain-cli',
          exitCode: r.status,
          signal: r.signal,
          detail: r.stderr || `gbrain skills index build ${args.join(' ')} failed`,
        }));
      }
    },
    async resolve(gbrainHome, catalogs, input) {
      const r = run(gbrainHome, ['skills', 'resolve', ...catalogs.flatMap(c => ['--catalog', c]), '--input-json', '-', '--json'], JSON.stringify(input));
      if (r.status !== 0) {
        throw new Error(formatEngineDiagnostic({
          code: 'BENCH_ENGINE_RESOLVE_FAILED',
          op: 'resolve',
          engine: 'gbrain-cli',
          exitCode: r.status,
          signal: r.signal,
          detail: r.stderr || 'gbrain skills resolve failed',
        }));
      }
      return JSON.parse(r.stdout) as TurnOutput;
    },
    version: () => {
      const raw = readVersion();
      const m = /\d+\.\d+\.\d+\.\d+/.exec(raw);
      return m ? m[0] : raw;
    },
    rawVersion: readVersion,
    engineVersion: () => {
      const raw = readVersion();
      const m = /\d+\.\d+\.\d+\.\d+/.exec(raw);
      return `gbrain@${m ? m[0] : raw}`;
    },
    engineSha256: () => null,
    async close() {},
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
  const ver = String(mod.GBRAIN_VERSION);
  return {
    kind: 'lib',
    engineKind: 'gbrain',
    build: cli.build,
    async resolve(gbrainHome, catalogs, input) {
      const r = await mod.resolveSkills(input, { home: join(gbrainHome, '.gbrain'), catalogs, env: childEnv(gbrainHome) });
      if (input.session_id) await r.commit();
      return r.output as TurnOutput;
    },
    version: () => ver,
    engineVersion: () => `gbrain@${ver}`,
    engineSha256: () => null,
    async close() {},
  };
}

async function loadCoreResolverBundle(repo: string) {
  const bundlePath = join(repo, 'lib', 'core', 'resolver.js');
  if (!existsSync(bundlePath)) {
    throw new Error(`BENCH_ENGINE_MISSING: bundled @gskills/core resolver not found at ${bundlePath}`);
  }
  const mod = await import(pathToFileURL(bundlePath).href);
  const pkgPath = join(repo, 'packages', 'core', 'package.json');
  const pkgVer = String(JSON.parse(readFileSync(pkgPath, 'utf8')).version ?? '');
  if (!pkgVer) throw new Error(`BENCH_ENGINE_VERSION_MISSING: missing version in ${pkgPath}`);
  const probe = mod.errorTurnOutput(
    new mod.ResolverError('probe', 'probe', { suggestion: 'probe' }),
    { hostVersion: pkgVer },
  );
  const rankerVer = probe?.ranker?.version;
  if (typeof rankerVer !== 'number' || !Number.isInteger(rankerVer)) {
    throw new Error('BENCH_ENGINE_VERSION_MISSING: bundled resolver reported no integer ranker.version');
  }
  const engineSha = computeCoreEngineSha256(repo);
  if (!engineSha) {
    throw new Error(`BENCH_ENGINE_MISSING: cannot compute core engine sha256 under ${repo}`);
  }
  return {
    mod,
    pkgVer,
    rankerVer,
    engineVersion: `@gskills/core@${pkgVer}+r${rankerVer}`,
    engineSha,
  };
}

function readConfigKey(gbrainHome: string): string {
  const cfgPath = join(gbrainHome, '.gbrain', 'config.json');
  try {
    return readFileSync(cfgPath, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Native warm in-process @gskills/core resolver engine loading the shipped
 * lib/core/resolver.js bundle via openCatalog(...).resolve(...).
 */
export async function coreEngine(repo = REPO, opts: { applicabilityLayer?: 'on' | 'off' } = {}): Promise<Engine> {
  const { mod, engineVersion, engineSha } = await loadCoreResolverBundle(repo);
  const applicabilityLayer: 'on' | 'off' = opts.applicabilityLayer ?? 'on';
  const handles = new Map<string, { resolve(input: TurnInput): Promise<{ output: TurnOutput; commit(): Promise<boolean> }>; close(): void }>();

  const closeAll = () => {
    for (const h of handles.values()) {
      try { h.close(); } catch { /* already closed */ }
    }
    handles.clear();
  };

  return {
    kind: 'core',
    engineKind: 'core',
    async build(gbrainHome, args) {
      const prefix = `${gbrainHome}\0`;
      for (const [k, existing] of handles.entries()) {
        if (k.startsWith(prefix)) {
          try { existing.close(); } catch { /* closed */ }
          handles.delete(k);
        }
      }
      const buildInput = parseBuildArgs(args);
      const runtime = coreBenchRuntime(gbrainHome, engineVersion, repo);
      try {
        await mod.buildSkillIndex(buildInput, { runtime, env: coreChildEnv(gbrainHome, applicabilityLayer) });
      } catch (err) {
        const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'BENCH_ENGINE_BUILD_FAILED';
        throw new Error(formatEngineDiagnostic({
          code,
          op: 'build',
          engine: 'core',
          engineVersion,
          detail: err instanceof Error ? err.message : String(err),
        }));
      }
    },
    async resolve(gbrainHome, catalogs, input) {
      const cfgKey = input.session_id ? readConfigKey(gbrainHome) : '';
      const key = `${gbrainHome}\0${catalogs.join('\0')}\0${cfgKey}`;
      let handle = handles.get(key);
      if (!handle) {
        // Retire any handle for the same gbrainHome+catalogs with an older config snapshot
        const prefix = `${gbrainHome}\0${catalogs.join('\0')}\0`;
        for (const [k, existing] of handles.entries()) {
          if (k.startsWith(prefix)) {
            try { existing.close(); } catch { /* closed */ }
            handles.delete(k);
          }
        }
        const runtime = coreBenchRuntime(gbrainHome, engineVersion, repo);
        handle = mod.openCatalog(catalogs, { runtime, offline: true, applicabilityLayer, env: coreChildEnv(gbrainHome, applicabilityLayer) });
        handles.set(key, handle!);
      }
      try {
        const res = await handle!.resolve(input);
        if (input.session_id && !res.output?.error) {
          const committed = await res.commit();
          if (committed === false) {
            throw Object.assign(new Error('core session commit returned false (lock contention or cap)'), { code: 'BENCH_SESSION_COMMIT_FAILED' });
          }
        }
        return res.output as TurnOutput;
      } catch (err) {
        const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'BENCH_ENGINE_RESOLVE_FAILED';
        throw new Error(formatEngineDiagnostic({
          code,
          op: 'resolve',
          engine: 'core',
          engineVersion,
          detail: err instanceof Error ? err.message : String(err),
        }));
      }
    },
    version: () => engineVersion,
    engineVersion: () => engineVersion,
    engineSha256: () => engineSha,
    async close() {
      closeAll();
    },
  };
}

/**
 * Bench-only cold Node subprocess oracle for @gskills/core parity and replay checks.
 * Spawns bench/lib/core-cold-worker.mjs with full TurnInput JSON over stdin
 * (never placing raw prompt text in argv) and commits session turns once.
 */
export async function coreColdEngine(
  repo = REPO,
  opts: { workerPath?: string; nodeBin?: string; timeoutMs?: number; applicabilityLayer?: 'on' | 'off' } = {},
): Promise<Engine> {
  const { mod, engineVersion, engineSha } = await loadCoreResolverBundle(repo);
  const workerPath = opts.workerPath ?? COLD_WORKER;
  const nodeBin = opts.nodeBin ?? 'node';
  const timeoutMs = opts.timeoutMs ?? COLD_WORKER_TIMEOUT_MS;
  const applicabilityLayer: 'on' | 'off' = opts.applicabilityLayer ?? 'on';

  return {
    kind: 'core',
    engineKind: 'core',
    async build(gbrainHome, args) {
      const buildInput = parseBuildArgs(args);
      const runtime = coreBenchRuntime(gbrainHome, engineVersion, repo);
      try {
        await mod.buildSkillIndex(buildInput, { runtime, env: coreChildEnv(gbrainHome, applicabilityLayer) });
      } catch (err) {
        const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : 'BENCH_ENGINE_BUILD_FAILED';
        throw new Error(formatEngineDiagnostic({
          code,
          op: 'build',
          engine: 'core-cold',
          engineVersion,
          detail: err instanceof Error ? err.message : String(err),
        }));
      }
    },
    async resolve(gbrainHome, catalogs, input) {
      const payload = JSON.stringify({
        op: 'resolve',
        gbrainHome,
        hostVersion: engineVersion,
        catalogs,
        input,
        applicabilityLayer,
      });
      const r = spawnSync(nodeBin, [workerPath], {
        env: coreChildEnv(gbrainHome, applicabilityLayer),
        input: payload,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
      });
      if (r.error) {
        const timedOut = (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
        throw new Error(formatEngineDiagnostic({
          code: timedOut ? 'BENCH_COLD_TIMEOUT' : 'BENCH_COLD_SPAWN_FAILED',
          op: 'parity',
          engine: 'core-cold',
          engineVersion,
          signal: r.signal,
          detail: timedOut ? 'cold core worker exceeded ' + timeoutMs + 'ms timeout' : r.error.message,
        }));
      }
      if (r.status !== 0) {
        let code = 'BENCH_COLD_RESOLVE_FAILED';
        let detail = r.stderr || 'cold core worker exited non-zero';
        try {
          const parsed = JSON.parse(r.stderr.trim());
          if (typeof parsed?.code === 'string') code = parsed.code;
          if (typeof parsed?.message === 'string') detail = parsed.message;
        } catch { /* raw stderr will be scrubbed by formatEngineDiagnostic */ }
        throw new Error(formatEngineDiagnostic({
          code,
          op: 'parity',
          engine: 'core-cold',
          engineVersion,
          exitCode: r.status,
          signal: r.signal,
          detail,
        }));
      }
      try {
        return JSON.parse(r.stdout) as TurnOutput;
      } catch (err) {
        throw new Error(formatEngineDiagnostic({
          code: 'BENCH_COLD_BAD_JSON',
          op: 'parity',
          engine: 'core-cold',
          engineVersion,
          detail: err instanceof Error ? err.message : String(err),
        }));
      }
    },
    version: () => engineVersion,
    engineVersion: () => engineVersion,
    engineSha256: () => engineSha,
    async close() {},
  };
}
