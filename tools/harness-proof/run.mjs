#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalLookup, priceAtPromptSize } from '../../lib/core/model-pricing.js';
import { inspectMuseLauncher } from '../../lib/install/muse.mjs';
import { runMuseSettingsSmoke, validateMuseSettingsSmokeResult } from './muse-settings-smoke.mjs';
import { EXITS, formatErrorEnvelope, HarnessProofError } from './errors.mjs';
import { parseHarnessEvents, parseHermesHooksDoctor, parseMuseEvents } from './parsers.mjs';
import { writeProofOutputs } from './render.mjs';
import {
  BASELINE_QR_URL,
  buildLiveInvocation,
  GBRAIN_PROOF_SEED,
  CANONICAL_HARNESSES,
  expandScenarios,
  HARNESS_META,
  normalizeHarnessId,
  parseHarnessList,
  SCENARIOS,
  upsertGrokOpenRouterConfig,
} from './scenarios.mjs';
import {
  assertContainedNoSymlinks,
  collectSecretsFromEnv,
  sha256Hex,
  STANDARD_SECRET_ENV_NAMES,
  verifyAutomateWorkflow,
  verifyGbrainPersonalAgent,
  verifyHermesFloorCompat,
  verifyNegativeControl,
  verifyQrSvg,
} from './verify.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(HERE, '..', '..');
const DEFAULT_DOCKER_IMAGE = 'gskills-harness-proof:local';
const DEFAULT_HERMES_FLOOR_DOCKER_IMAGE = 'gskills-hermes-floor:local';
const ESTIMATED_TURN_RESERVE_USD = 0.25;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024; // 16 MiB per stream

const DOCKER_CLIENT_RESERVED_KEYS = new Set([
  'PATH',
  'HOME',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
  'XDG_RUNTIME_DIR',
]);

// Conservative token pricing estimates used ONLY when a harness reports token
// usage without a provider-settled USD total (labeled cost_status = "estimated").
const EST_RATES_PER_MTOK = Object.freeze({
  codex: { input: 2.5, cached: 0.25, output: 10.0 },
  grok: { input: 2.0, cached: 0.5, output: 6.0 },
  muse: { input: 2.0, cached: 0.5, output: 6.0 },
  'claude-code': { input: 5.0, cached: 0.5, output: 25.0 },
});

const HELP_TEXT = `Usage: node tools/harness-proof/run.mjs [options]

Default tier (--offline): $0 API spend, zero keys. Runs exact install.mjs in an
isolated sandbox, checks harness-native discovery, runs the zero-model qr.mjs
baseline from the installed copy, and verifies clean uninstall.

Options:
  --offline                         Default $0 verification tier
  --live                            Opt-in containerized live unforced-activation tier
  --harness, --harnesses <list>     auto (default) or comma-separated: claude-code,codex,grok,muse,hermes
  --scenario <list>                 qr-code (default), automate-workflow, negative-control, gbrain-personal-agent, or all
  --trials <n>                      Trials per (harness, scenario) in --live mode (default: 1)
  --grok-backend native|openrouter  Grok live backend (auto-selects native if XAI_API_KEY set)
  --grok-openrouter-model <id>      OpenRouter model for Grok (default: x-ai/grok-4.20)
  --codex-hook-trust bypass|default Codex hook approval mode in --live (default: bypass)
  --claude-mode default|resolver-only  Claude Code install/routing mode (default: default)
  --muse-mode default|resolver-only    Muse Code install/routing mode (default: default)
  --muse-settings-smoke             Run offline closed-schema Muse settings smoke against the real muse binary
  --hermes-mode default|resolver-only|gbrain  Hermes install/routing mode (default: default)
  --hermes-floor-smoke              Run offline minimum-floor compatibility check for Hermes v2026.8.3
  --model <harness>=<id>            Override model for one harness (repeatable)
  --max-turns <n>                   Per-trial turn/step cap (default: 12; note: codex exec has no native turn cap)
  --timeout <seconds>               Per-turn timeout in seconds (default: 300)
  --max-budget-usd <usd>            Live spend budget in USD (default: 2.00; hard per-turn cap on Claude; halts immediately on uncapped timeout/unknown cost)
  --hard-cap                        Skip live harnesses without native dollar caps (keeps Claude only)
  --allow-partial                   Exit 0 when some harnesses are offline_only (still non-pass in receipt)
  --allow-unsandboxed               Allow --live without Docker container isolation (prints warning)
  --docker                          Force Docker container execution even for --offline
  --no-docker                       Disable Docker usage (host-only execution)
  --docker-image <tag>              Docker image tag (default: gskills-harness-proof:local)
  --out <dir>                       Export directory (default: unique folder in os.tmpdir())
  --html <file>                     Also write self-contained escaped HTML proof card
  --keep-sandbox                    Keep sandbox dir after scrubbing transient auth files
  --keep-raw                        Keep private 0700 raw diagnostics dir after clean run
  --json                            Emit machine-readable JSON summary
  -h, --help                        Show this help
`;

export function parseArgs(argv) {
  const o = {
    mode: 'offline',
    harnesses: ['auto'],
    explicitHarnesses: false,
    scenarios: ['qr-code'],
    trials: 1,
    grokBackend: null,
    grokOpenRouterModel: 'x-ai/grok-4.20',
    codexHookTrust: 'bypass',
    claudeMode: 'default',
    museMode: 'default',
    museSettingsSmoke: false,
    hermesMode: 'default',
    hermesFloorSmoke: false,
    models: {},
    maxTurns: 12,
    timeoutSec: 300,
    maxBudgetUsd: 2.0,
    hardCap: false,
    allowPartial: false,
    allowUnsandboxed: false,
    dockerMode: 'auto', // 'auto' | 'force' | 'off'
    dockerImage: DEFAULT_DOCKER_IMAGE,
    explicitDockerImage: false,
    outDir: null,
    htmlPath: null,
    keepSandbox: false,
    keepRaw: false,
    json: false,
    repoRoot: DEFAULT_REPO_ROOT,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new HarnessProofError('HP_USAGE', `Option ${a} requires a value.`, {
          expected: 'value after ' + a,
          observed: 'end of argv',
          fix: 'Pass a value after ' + a + ' or run with --help',
        });
      }
      return argv[++i];
    };

    if (a === '--offline') o.mode = 'offline';
    else if (a === '--live') o.mode = 'live';
    else if (a === '--harness' || a === '--harnesses') {
      o.harnesses = parseHarnessList(next());
      o.explicitHarnesses = !(o.harnesses.length === 1 && o.harnesses[0] === 'auto');
    } else if (a === '--scenario' || a === '--scenarios') {
      o.scenarios = expandScenarios(next());
    } else if (a === '--trials') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 1 || n > 20) {
        throw new HarnessProofError('HP_USAGE', `Invalid --trials value "${n}".`, {
          expected: 'integer from 1 to 20',
          observed: String(n),
          fix: 'Pass --trials 1 or --trials 3',
        });
      }
      o.trials = n;
    } else if (a === '--grok-backend') {
      const v = next().toLowerCase();
      if (v !== 'native' && v !== 'openrouter') {
        throw new HarnessProofError('HP_USAGE', `Invalid --grok-backend "${v}".`, {
          expected: 'native or openrouter',
          observed: v,
          fix: 'Pass --grok-backend native or --grok-backend openrouter',
        });
      }
      o.grokBackend = v;
    } else if (a === '--grok-openrouter-model') {
      o.grokOpenRouterModel = next();
    } else if (a === '--codex-hook-trust') {
      const v = next().toLowerCase();
      if (v !== 'bypass' && v !== 'default') {
        throw new HarnessProofError('HP_USAGE', `Invalid --codex-hook-trust "${v}".`, {
          expected: 'bypass or default',
          observed: v,
          fix: 'Pass --codex-hook-trust bypass or --codex-hook-trust default',
        });
      }
      o.codexHookTrust = v;
    } else if (a === '--claude-mode') {
      const v = next().toLowerCase();
      if (v !== 'default' && v !== 'resolver-only') {
        throw new HarnessProofError('HP_USAGE', `Invalid --claude-mode "${v}".`, {
          expected: 'default or resolver-only',
          observed: v,
          fix: 'Pass --claude-mode default or --claude-mode resolver-only',
        });
      }
      o.claudeMode = v;
    } else if (a === '--muse-mode') {
      const v = next().toLowerCase();
      if (v !== 'default' && v !== 'resolver-only') {
        throw new HarnessProofError('HP_USAGE', `Invalid --muse-mode "${v}".`, {
          expected: 'default or resolver-only',
          observed: v,
          fix: 'Pass --muse-mode default or --muse-mode resolver-only',
        });
      }
      o.museMode = v;
    } else if (a === '--muse-settings-smoke') {
      o.museSettingsSmoke = true;
    } else if (a === '--hermes-mode') {
      const v = next().toLowerCase();
      if (v !== 'default' && v !== 'resolver-only' && v !== 'gbrain') {
        throw new HarnessProofError('HP_USAGE', `Invalid --hermes-mode "${v}".`, {
          expected: 'default, resolver-only, or gbrain',
          observed: v,
          fix: 'Pass --hermes-mode default, --hermes-mode resolver-only, or --hermes-mode gbrain',
        });
      }
      o.hermesMode = v;
    } else if (a === '--hermes-floor-smoke') {
      o.hermesFloorSmoke = true;
    } else if (a === '--model') {
      const spec = next();
      const eq = spec.indexOf('=');
      if (eq <= 0 || eq === spec.length - 1) {
        throw new HarnessProofError('HP_USAGE', `Invalid --model "${spec}".`, {
          expected: '<harness>=<model-id>',
          observed: spec,
          fix: 'Pass --model claude-code=claude-opus-5-5',
        });
      }
      const hid = normalizeHarnessId(spec.slice(0, eq));
      if (!hid) {
        throw new HarnessProofError('HP_USAGE', `Unknown harness in --model "${spec}".`, {
          expected: 'claude-code, codex, grok, muse, or hermes',
          observed: spec.slice(0, eq),
          fix: 'Pass --model <harness>=<model-id>',
        });
      }
      o.models[hid] = spec.slice(eq + 1);
    } else if (a === '--max-turns') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        throw new HarnessProofError('HP_USAGE', `Invalid --max-turns "${n}".`, { expected: 'integer 1..100', observed: String(n) });
      }
      o.maxTurns = n;
    } else if (a === '--timeout') {
      const n = Number(next());
      if (!Number.isFinite(n) || n < 5 || n > 3600) {
        throw new HarnessProofError('HP_USAGE', `Invalid --timeout "${n}".`, { expected: 'seconds 5..3600', observed: String(n) });
      }
      o.timeoutSec = n;
    } else if (a === '--max-budget-usd') {
      const n = Number(next());
      if (!Number.isFinite(n) || n <= 0 || n > 100) {
        throw new HarnessProofError('HP_USAGE', `Invalid --max-budget-usd "${n}".`, { expected: 'positive USD <= 100', observed: String(n) });
      }
      o.maxBudgetUsd = n;
    } else if (a === '--hard-cap') o.hardCap = true;
    else if (a === '--allow-partial') o.allowPartial = true;
    else if (a === '--allow-unsandboxed') o.allowUnsandboxed = true;
    else if (a === '--docker') o.dockerMode = 'force';
    else if (a === '--no-docker') o.dockerMode = 'off';
    else if (a === '--docker-image') { o.dockerImage = next(); o.explicitDockerImage = true; if (o.dockerMode === 'auto') o.dockerMode = 'force'; }
    else if (a === '--out') o.outDir = path.resolve(next());
    else if (a === '--html') o.htmlPath = path.resolve(next());
    else if (a === '--keep-sandbox') o.keepSandbox = true;
    else if (a === '--keep-raw') o.keepRaw = true;
    else if (a === '--json') o.json = true;
    else if (a === '--repo') o.repoRoot = path.resolve(next());
    else if (a === '-h' || a === '--help') o.help = true;
    else {
      throw new HarnessProofError('HP_USAGE', `Unknown option "${a}".`, {
        expected: 'recognized harness-proof CLI flag',
        observed: a,
        fix: 'Run: node tools/harness-proof/run.mjs --help',
      });
    }
  }
  if (o.hermesFloorSmoke && !o.explicitDockerImage) {
    o.dockerImage = DEFAULT_HERMES_FLOOR_DOCKER_IMAGE;
  }
  return o;
}

// Strict per-child environment allowlist: overrides EVERY host root and NEVER
// inherits caller XDG_* or unrelated provider API keys.
export function buildSandboxEnv(sandboxRoot, {
  basePath = process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
  extraEnv = {},
} = {}) {
  const env = {
    PATH: basePath,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TERM: 'dumb',
    TZ: 'UTC',
    NO_COLOR: '1',
    CI: '1',
    HOME: sandboxRoot,
    XDG_CONFIG_HOME: path.join(sandboxRoot, '.config'),
    XDG_DATA_HOME: path.join(sandboxRoot, '.local', 'share'),
    XDG_CACHE_HOME: path.join(sandboxRoot, '.cache'),
    GROK_HOME: path.join(sandboxRoot, '.grok'),
    CODEX_HOME: path.join(sandboxRoot, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(sandboxRoot, '.claude'),
    HERMES_HOME: path.join(sandboxRoot, '.hermes'),
    GSKILLS_HOME: path.join(sandboxRoot, '.gskills'),
    GBRAIN_HOME: sandboxRoot,
    TMPDIR: path.join(sandboxRoot, 'tmp'),
    MUSE_NO_AUTO_UPDATE: '1',
  };
  for (const [k, v] of Object.entries(extraEnv)) {
    if (typeof v === 'string') env[k] = v;
  }
  return env;
}

export function buildDockerClientEnv(callerEnv = process.env) {
  const out = {
    PATH: callerEnv.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: callerEnv.HOME || os.homedir(),
  };
  for (const k of ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'XDG_RUNTIME_DIR']) {
    if (typeof callerEnv[k] === 'string' && callerEnv[k]) out[k] = callerEnv[k];
  }
  return out;
}

function resolveContainerUser() {
  if (process.platform === 'linux' && typeof process.getuid === 'function' && typeof process.getgid === 'function') {
    const uid = process.getuid();
    const gid = process.getgid();
    if (uid > 0) return `${uid}:${gid}`;
  }
  return '10001:10001';
}

function shouldChownRunner(useDocker) {
  return Boolean(
    useDocker &&
    process.platform === 'linux' &&
    typeof process.getuid === 'function' &&
    process.getuid() === 0 &&
    resolveContainerUser() === '10001:10001',
  );
}

// Always private 0700 (never 0777). When Linux root runs Docker as UID 10001,
// chowns private dirs to 10001:10001 instead of making them world-writable.
export function secureSandboxDir(dir, { chownRunner = false } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
  if (chownRunner) {
    try { fs.chownSync(dir, 10001, 10001); } catch {}
  }
}

export function initSandboxDirs(sandboxRoot, { chownRunner = false } = {}) {
  const dirs = [
    sandboxRoot,
    path.join(sandboxRoot, '.config'),
    path.join(sandboxRoot, '.config', 'muse'),
    path.join(sandboxRoot, '.local'),
    path.join(sandboxRoot, '.local', 'share'),
    path.join(sandboxRoot, '.local', 'share', 'muse'),
    path.join(sandboxRoot, '.cache'),
    path.join(sandboxRoot, '.grok'),
    path.join(sandboxRoot, '.codex'),
    path.join(sandboxRoot, '.claude'),
    path.join(sandboxRoot, '.hermes'),
    path.join(sandboxRoot, '.gskills'),
    path.join(sandboxRoot, 'tmp'),
    path.join(sandboxRoot, 'trials'),
  ];
  for (const d of dirs) {
    secureSandboxDir(d, { chownRunner });
  }
}

// Safely unlinks transient auth files strictly inside sandboxRoot without
// following any symlink component (never allows a container-planted symlink to
// unlink a host file outside the disposable sandbox). Returns any refused paths
// so callers never falsely claim clean scrubbing.
export function scrubTransientAuth(sandboxRoot) {
  const relTargets = [
    path.join('.codex', 'auth.json'),
    path.join('.grok', 'auth.json'),
    path.join('.config', 'muse', 'auth.json'),
    path.join('.claude', '.credentials.json'),
    path.join('.hermes', '.env'),
    path.join('.hermes', 'auth.json'),
  ];
  const scrubbed = [];
  const refused = [];
  for (const rel of relTargets) {
    try {
      const chk = assertContainedNoSymlinks(sandboxRoot, rel);
      if (chk.exists) {
        const st = fs.lstatSync(chk.path);
        if (st.isFile() && !st.isSymbolicLink()) {
          fs.unlinkSync(chk.path);
          scrubbed.push(rel);
        }
      }
    } catch (e) {
      refused.push({ rel, reason: e?.message || String(e) });
    }
  }
  return { ok: refused.length === 0, scrubbed, refused };
}

export function whichBin(name, envPath = process.env.PATH || '') {
  for (const dir of String(envPath).split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.resolve(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

function cleanVersionLine(raw) {
  const s = String(raw || '').trim().split(/\r?\n/)[0] || '';
  return s.slice(0, 80) || 'unknown';
}

export function checkDockerAvailable(image = DEFAULT_DOCKER_IMAGE, env = process.env) {
  const dockerBin = whichBin('docker', env.PATH);
  if (!dockerBin) return { available: false, imageReady: false, reason: 'docker binary not found on PATH' };
  const clientEnv = buildDockerClientEnv(env);
  const info = spawnSync(dockerBin, ['info', '--format', '{{.ServerVersion}}'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
    env: clientEnv,
  });
  if (info.status !== 0) {
    return { available: false, imageReady: false, reason: (info.stderr || info.stdout || 'docker daemon unreachable').trim().slice(0, 200) };
  }
  const img = spawnSync(dockerBin, ['image', 'inspect', image], {
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
    timeout: 10_000,
    env: clientEnv,
  });
  return {
    available: true,
    dockerBin,
    imageReady: img.status === 0,
    reason: img.status === 0 ? null : `Docker image "${image}" not built yet`,
  };
}

// Spawns a child with closed stdin (unless stdinText is provided), caps stdout
// and stderr at maxOutputBytes (preventing OOM from noisy tools), kills the
// entire process group on timeout, overflow, or external cancel signal.
export function runProcessWithTimeout(cmd, args, {
  cwd,
  env,
  timeoutMs = 300_000,
  stdinText = null,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  cancelHooks = null,
} = {}) {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(cmd, args, {
      cwd,
      env,
      detached: true,
      stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let outputOverflow = false;
    let cancelled = false;
    let settled = false;

    const killTree = () => {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {
          try { child.kill('SIGKILL'); } catch {}
        }
      }
    };

    const onCancel = () => {
      cancelled = true;
      killTree();
    };
    if (cancelHooks) cancelHooks.add(onCancel);

    child.stdout?.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBytes + buf.length > maxOutputBytes) {
        const keep = Math.max(0, maxOutputBytes - stdoutBytes);
        if (keep > 0) stdoutChunks.push(buf.subarray(0, keep));
        stdoutBytes = maxOutputBytes;
        outputOverflow = true;
        killTree();
        return;
      }
      stdoutChunks.push(buf);
      stdoutBytes += buf.length;
    });

    child.stderr?.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes + buf.length > maxOutputBytes) {
        const keep = Math.max(0, maxOutputBytes - stderrBytes);
        if (keep > 0) stderrChunks.push(buf.subarray(0, keep));
        stderrBytes = maxOutputBytes;
        outputOverflow = true;
        killTree();
        return;
      }
      stderrChunks.push(buf);
      stderrBytes += buf.length;
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);

    const finish = (status, signal, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (cancelHooks) cancelHooks.delete(onCancel);
      resolve({
        status: error ? -1 : (outputOverflow ? 137 : (status ?? (timedOut ? 124 : 1))),
        signal,
        timedOut,
        outputOverflow,
        cancelled,
        error,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        durationMs: Date.now() - start,
      });
    };

    child.on('error', (err) => finish(-1, null, err));
    child.on('close', (code, signal) => finish(code, signal, null));

    if (stdinText !== null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinText, 'utf8');
    }
  });
}

function forceRemoveContainer(dockerBin, containerName, callerEnv) {
  if (!dockerBin || !containerName) return;
  try {
    spawnSync(dockerBin, ['rm', '-f', containerName], {
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 15_000,
      env: buildDockerClientEnv(callerEnv),
    });
  } catch {}
}

// Builds docker run argv & host client env cleanly separated:
// - Host docker client env keeps caller HOME/PATH/DOCKER_CONTEXT/DOCKER_CONFIG intact.
// - Non-secret container vars pass as "-e KEY=VALUE" (never clobbering host docker client env).
// - Secret provider keys (extraEnv) pass as bare "-e KEY" + spawnEnv[KEY] so secret values
//   NEVER appear in docker argv and never overwrite host Docker client variables.
export function buildDockerRunSpec({
  image,
  containerName,
  sandboxHostDir,
  repoRoot = null,
  workdir = '/proof-home',
  command,
  extraEnv = {},
  stdinText = null,
  callerEnv = process.env,
}) {
  const args = [
    'run',
    '--rm',
    '--name', containerName,
    '--user', resolveContainerUser(),
    '--init',
    '-w', workdir,
    '-v', `${sandboxHostDir}:/proof-home:rw`,
  ];
  if (repoRoot) {
    args.push('-v', `${repoRoot}:/repo:ro`);
  }
  if (stdinText !== null) args.push('-i');

  const baseContainerEnv = buildSandboxEnv('/proof-home', {
    basePath: '/opt/muse:/usr/local/bin:/usr/bin:/bin',
  });
  const spawnEnv = buildDockerClientEnv(callerEnv);

  for (const [k, v] of Object.entries(baseContainerEnv)) {
    args.push('-e', `${k}=${v}`);
  }

  for (const [k, v] of Object.entries(extraEnv)) {
    if (typeof v !== 'string') continue;
    if (DOCKER_CLIENT_RESERVED_KEYS.has(k)) {
      throw new HarnessProofError('HP_INTERNAL', `Refusing to pass Docker client env var "${k}" via secret extraEnv.`);
    }
    args.push('-e', k);
    spawnEnv[k] = v;
  }

  args.push(image, ...command);
  return { args, spawnEnv };
}

// Runs a command inside a named non-root Docker container and ALWAYS executes
// "docker rm -f <name>" on exit, timeout, or signal so containers never leak.
async function runDockerStep({
  dockerBin,
  image,
  containerName,
  sandboxHostDir,
  repoRoot = null, // MUST stay null for live LLM turns (Round-2 Guardrail #5)
  workdir = '/proof-home',
  command,
  extraEnv = {},
  stdinText = null,
  timeoutMs = 300_000,
  callerEnv = process.env,
  cancelHooks = null,
}) {
  const { args, spawnEnv } = buildDockerRunSpec({
    image,
    containerName,
    sandboxHostDir,
    repoRoot,
    workdir,
    command,
    extraEnv,
    stdinText,
    callerEnv,
  });

  const onCancel = () => forceRemoveContainer(dockerBin, containerName, callerEnv);
  if (cancelHooks) cancelHooks.add(onCancel);
  try {
    return await runProcessWithTimeout(dockerBin, args, {
      env: spawnEnv,
      timeoutMs,
      stdinText,
      cancelHooks,
    });
  } finally {
    if (cancelHooks) cancelHooks.delete(onCancel);
    forceRemoveContainer(dockerBin, containerName, callerEnv);
  }
}

// Builds explicit status-checked shell probe lines so a missing CLI emits
// "<harness>=MISSING" on its own line and never merges with the next harness.
export function buildDockerVersionProbeScript(requestedList) {
  return requestedList
    .map((h) => {
      const bin = HARNESS_META[h].bin;
      return `v=$(${bin} --version 2>/dev/null); s=$?; if [ $s -eq 0 ] && [ -n "$v" ]; then printf '%s=OK:%s\n' ${shellEscape(h)} "$(printf '%s\n' "$v" | head -n 1)"; else printf '%s=MISSING\n' ${shellEscape(h)}; fi`;
    })
    .join('; ');
}

export function parseDockerVersionProbeOutput(stdout, requestedList) {
  const detected = {};
  const missing = [];
  const byHarness = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const h = line.slice(0, eq).trim();
    const rest = line.slice(eq + 1).trim();
    byHarness.set(h, rest);
  }
  for (const h of requestedList) {
    const rec = byHarness.get(h);
    if (rec && rec.startsWith('OK:')) {
      const ver = rec.slice(3).trim();
      if (ver) {
        detected[h] = { bin: HARNESS_META[h].bin, version: cleanVersionLine(ver) };
        continue;
      }
    }
    missing.push({
      harness: h,
      code: 'HP_HARNESS_MISSING',
      reason: `${HARNESS_META[h]?.bin || h} missing or failed --version in container`,
    });
  }
  return { detected, missing };
}

export function detectHostHarnesses(requested, env = process.env) {
  const targets = requested.length === 1 && requested[0] === 'auto' ? [...CANONICAL_HARNESSES] : requested;
  const found = {};
  const missing = [];
  for (const h of targets) {
    const meta = HARNESS_META[h];
    const bin = whichBin(meta.bin, env.PATH);
    if (!bin) {
      missing.push({ harness: h, code: 'HP_HARNESS_MISSING', reason: `${meta.bin} not found on PATH` });
      continue;
    }
    if (h === 'muse') {
      const launch = inspectMuseLauncher(bin);
      if (launch.cold) {
        missing.push({
          harness: h,
          code: 'HP_MUSE_COLD_LAUNCHER',
          reason: 'Muse v4 launcher is cold (native binary missing); warm it once online with "muse --version"',
        });
        continue;
      }
    }
    const probeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-hp-verprobe-'));
    let ver;
    try {
      initSandboxDirs(probeTmp);
      ver = spawnSync(bin, ['--version'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000,
        env: buildSandboxEnv(probeTmp, { basePath: env.PATH || '' }),
      });
    } finally {
      try { fs.rmSync(probeTmp, { recursive: true, force: true }); } catch {}
    }
    if (ver.status !== 0) {
      const combined = (ver.stderr || ver.stdout || '').trim();
      if (h === 'muse' && combined.includes('installed binary is missing')) {
        missing.push({ harness: h, code: 'HP_MUSE_COLD_LAUNCHER', reason: 'Muse native binary missing' });
      } else {
        missing.push({ harness: h, code: 'HP_HARNESS_MISSING', reason: combined.slice(0, 160) || `${meta.bin} --version exited ${ver.status}` });
      }
      continue;
    }
    found[h] = { bin, version: cleanVersionLine(ver.stdout || ver.stderr) };
  }
  return { found, missing };
}

function getRepoCommit(repoRoot, sandboxTmp, env = process.env) {
  try {
    const gitEnv = buildSandboxEnv(sandboxTmp, { basePath: env.PATH || '' });
    const sha = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--short=12', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
      env: gitEnv,
    }).trim();
    const porcelain = execFileSync('git', ['-C', repoRoot, 'status', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
      env: gitEnv,
    }).trim();
    return porcelain ? `${sha}-dirty` : sha;
  } catch {
    return 'unknown';
  }
}

function getCatalogCount(repoRoot) {
  try {
    const skillsDir = path.join(repoRoot, 'skills');
    return fs.readdirSync(skillsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(skillsDir, e.name, 'SKILL.md')))
      .length;
  } catch {
    return 0;
  }
}

function isAnthropicModelId(modelId) {
  const m = String(modelId || '').trim().toLowerCase();
  return m.startsWith('anthropic:') || m.startsWith('anthropic/') || m.startsWith('claude-');
}

/**
 * Normalized per-model cost calculation via packages/core canonical pricing
 * (`canonicalLookup` + `priceAtPromptSize`). Handles Anthropic's separate
 * `input` / `cache_read` / `cache_write` token accounting vs OpenAI/Google's
 * inclusive `input` (`cached_input` subset of `input`).
 *
 * Returns `{ ok: false, code: 'HP_UNKNOWN_MODEL_PRICING', usd: null }` when
 * the model ID is unknown or missing so callers halt conservative spend tracking
 * instead of silently falling back to a wrong table rate.
 */
function priceSingleRequest(baseRow, modelId, usage, inputIncludesCache = null) {
  const rawIn = Number(usage.input ?? 0);
  const rawCacheRead = Number(usage.cache_read ?? usage.cached_input ?? 0);
  const rawCacheWrite = Number(usage.cache_write ?? 0);
  const rawOut = Number(usage.output ?? 0);
  if ([rawIn, rawCacheRead, rawCacheWrite, rawOut].some((n) => !Number.isFinite(n) || n < 0)) {
    return { ok: false, code: 'HP_EVENT_MALFORMED', usd: null, reason: 'non-finite or negative token counts' };
  }
  const inclusive = typeof inputIncludesCache === 'boolean'
    ? inputIncludesCache
    : (typeof usage.input_includes_cache === 'boolean' ? usage.input_includes_cache : !isAnthropicModelId(modelId));
  let uncached = 0;
  let cacheRead = 0;
  const cacheWrite = rawCacheWrite;
  if (inclusive) {
    cacheRead = Math.min(rawIn, rawCacheRead);
    uncached = Math.max(0, rawIn - cacheRead);
  } else {
    uncached = rawIn;
    cacheRead = rawCacheRead;
  }
  const totalPromptTokens = uncached + cacheRead + cacheWrite;
  if (totalPromptTokens === 0 && rawOut === 0) {
    return { ok: false, code: 'HP_EVENT_MALFORMED', usd: null, reason: 'zero total tokens' };
  }
  const rates = priceAtPromptSize(baseRow, totalPromptTokens);
  if (cacheWrite > 0 && rates.cache_write === undefined) {
    return {
      ok: false,
      code: 'HP_UNKNOWN_MODEL_PRICING',
      usd: null,
      reason: `Model "${modelId || '(none)'}" reported ${cacheWrite} cache_write tokens without a canonical cache_write rate`,
    };
  }
  const cacheReadRate = rates.cache_read ?? rates.input;
  const cacheWriteRate = rates.cache_write ?? rates.input;
  const usd = (uncached * rates.input + cacheRead * cacheReadRate + cacheWrite * cacheWriteRate + rawOut * rates.output) / 1_000_000;
  if (!Number.isFinite(usd)) {
    return { ok: false, code: 'HP_EVENT_MALFORMED', usd: null, reason: 'non-finite USD calculation' };
  }
  return {
    ok: true,
    usd,
    promptTokens: totalPromptTokens,
    longPromptTier: Boolean(baseRow.long_prompt && totalPromptTokens > baseRow.long_prompt.threshold_tokens),
  };
}

export function estimateModelUsd(modelId, tokens, { inputIncludesCache = null, requestUsages = null, requestUsageIncomplete = false, numTurns = null } = {}) {
  if (!tokens || typeof tokens !== 'object') {
    return { ok: false, code: 'HP_EVENT_MALFORMED', usd: null, reason: 'missing token usage object' };
  }
  const baseRow = canonicalLookup(modelId);
  if (!baseRow) {
    return {
      ok: false,
      code: 'HP_UNKNOWN_MODEL_PRICING',
      usd: null,
      reason: `No canonical pricing entry for model "${modelId || '(none)'}"`,
    };
  }

  // Refuse incomplete per-request usage breakdowns rather than pricing an understated subset.
  if (requestUsageIncomplete === true) {
    return {
      ok: false,
      code: 'HP_REQUEST_USAGE_MISMATCH',
      usd: null,
      reason: 'Incomplete or invalid per-request usage entries cannot be trusted for spend accounting',
    };
  }

  // Prefer per-request pricing when per-request usages are available AND reconcile
  // cleanly with the terminal aggregate tokens so partial breakdowns never understate spend.
  if (Array.isArray(requestUsages) && requestUsages.length > 0) {
    let totalUsd = 0;
    let totalPrompt = 0;
    let sumIn = 0;
    let sumCacheRead = 0;
    let sumCacheWrite = 0;
    let sumOut = 0;
    let anyLongPrompt = false;
    for (const reqU of requestUsages) {
      const r = priceSingleRequest(baseRow, modelId, reqU, inputIncludesCache);
      if (!r.ok) return r;
      totalUsd += r.usd;
      totalPrompt += r.promptTokens;
      sumIn += Number(reqU.input ?? 0);
      sumCacheRead += Number(reqU.cache_read ?? reqU.cached_input ?? 0);
      sumCacheWrite += Number(reqU.cache_write ?? 0);
      sumOut += Number(reqU.output ?? 0);
      if (r.longPromptTier) anyLongPrompt = true;
    }

    const aggIn = Number(tokens.input ?? 0);
    const aggCacheRead = Number(tokens.cache_read ?? tokens.cached_input ?? 0);
    const aggCacheWrite = Number(tokens.cache_write ?? 0);
    const aggOut = Number(tokens.output ?? 0);
    const aggValid = ![aggIn, aggCacheRead, aggCacheWrite, aggOut].some((n) => !Number.isFinite(n) || n < 0);
    const aggTotal = aggValid ? (aggIn + aggCacheRead + aggCacheWrite + aggOut) : 0;
    if (aggValid && aggTotal > 0) {
      const matchesAggregate = sumIn === aggIn && sumCacheRead === aggCacheRead && sumCacheWrite === aggCacheWrite && sumOut === aggOut;
      if (!matchesAggregate) {
        return {
          ok: false,
          code: 'HP_REQUEST_USAGE_MISMATCH',
          usd: null,
          reason: `Per-request usage totals (in=${sumIn}, cr=${sumCacheRead}, cw=${sumCacheWrite}, out=${sumOut}) disagree with terminal aggregate (in=${aggIn}, cr=${aggCacheRead}, cw=${aggCacheWrite}, out=${aggOut})`,
        };
      }
    }

    return {
      ok: true,
      code: null,
      usd: Number(totalUsd.toFixed(6)),
      modelId,
      promptTokens: totalPrompt,
      longPromptTier: anyLongPrompt,
      pricingBasis: 'per_request',
      requestCount: requestUsages.length,
    };
  }

  const single = priceSingleRequest(baseRow, modelId, tokens, inputIncludesCache);
  if (!single.ok) return single;

  // For models with a per-request long_prompt tier, aggregate multi-turn tokens
  // that exceed the threshold without per-request breakdowns cannot be priced accurately.
  const turns = typeof numTurns === 'number' && Number.isFinite(numTurns) ? numTurns : null;
  const isMultiTurnAggregate = Boolean((turns !== null && turns > 1) || tokens.aggregate === true);
  if (baseRow.long_prompt && single.promptTokens > baseRow.long_prompt.threshold_tokens && isMultiTurnAggregate) {
    return {
      ok: false,
      code: 'HP_TIERED_AGGREGATE_INDETERMINATE',
      usd: null,
      reason: `Cannot apply per-request long_prompt threshold (${baseRow.long_prompt.threshold_tokens}) to aggregate multi-turn tokens (${single.promptTokens} across ${turns ?? 'multiple'} turns)`,
    };
  }

  return {
    ok: true,
    code: null,
    usd: Number(single.usd.toFixed(6)),
    modelId,
    promptTokens: single.promptTokens,
    longPromptTier: single.longPromptTier,
    pricingBasis: 'single_or_flat',
  };
}

export function estimateUsd(harness, tokens, modelId = null, opts = {}) {
  if (!tokens || typeof tokens !== 'object') return null;
  if (harness === 'hermes') {
    const res = estimateModelUsd(modelId, tokens, opts);
    return res.ok ? res.usd : null;
  }
  if (modelId) {
    const res = estimateModelUsd(modelId, tokens, opts);
    if (res.ok) return res.usd;
  }
  const rates = EST_RATES_PER_MTOK[harness];
  if (!rates) return null;
  const rawIn = Number(tokens.input ?? 0);
  const rawCached = Number(tokens.cached_input ?? 0);
  const rawOut = Number(tokens.output ?? 0);
  if (!Number.isFinite(rawIn) || !Number.isFinite(rawCached) || !Number.isFinite(rawOut)) return null;
  if (rawIn < 0 || rawCached < 0 || rawOut < 0) return null;
  const cached = Math.min(rawIn, rawCached);
  const uncached = Math.max(0, rawIn - cached);
  const out = rawOut;
  if (uncached === 0 && cached === 0 && out === 0) return null;
  const usd = (uncached * rates.input + cached * rates.cached + out * rates.output) / 1_000_000;
  return Number.isFinite(usd) ? Number(usd.toFixed(6)) : null;
}

function shellEscape(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function safeReadContainedText(rootDir, relPath) {
  try {
    const chk = assertContainedNoSymlinks(rootDir, relPath);
    if (!chk.exists) return null;
    const st = fs.lstatSync(chk.path);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return fs.readFileSync(chk.path, 'utf8');
  } catch {
    return null;
  }
}

function readInstalledQrScript(sandboxRoot, harness, { resolverOnly = false } = {}) {
  const canonicalPath = path.join(sandboxRoot, '.gskills', 'skills', 'qr-code', 'scripts', 'qr.mjs');
  if (resolverOnly) return canonicalPath;
  const defaultPath = harness === 'claude-code'
    ? path.join(sandboxRoot, '.gskills', 'claude-marketplace', 'plugins', 'gsk', 'skills', 'qr-code', 'scripts', 'qr.mjs')
    : harness === 'grok'
      ? path.join(sandboxRoot, '.gskills', 'plugins', 'grok', 'gsk', 'skills', 'qr-code', 'scripts', 'qr.mjs')
      : harness === 'muse'
        ? path.join(sandboxRoot, '.gskills', 'plugins', 'muse', 'gsk', 'skills', 'qr-code', 'scripts', 'qr.mjs')
        : canonicalPath;

  if (harness === 'grok') {
    const regRaw = safeReadContainedText(sandboxRoot, path.join('.grok', 'installed-plugins', 'registry.json'));
    if (regRaw) {
      try {
        const reg = JSON.parse(regRaw);
        let instPath = null;
        if (reg?.repos && typeof reg.repos === 'object') {
          for (const repo of Object.values(reg.repos)) {
            if (repo?.plugins && typeof repo.plugins === 'object' && Object.hasOwn(repo.plugins, 'gsk')) {
              instPath = typeof repo.path === 'string' ? repo.path : null;
              break;
            }
          }
        }
        if (!instPath) {
          const entry = Array.isArray(reg.plugins)
            ? reg.plugins.find((p) => p.name === 'gsk')
            : reg.plugins?.gsk || reg.gsk;
          instPath = entry?.installed_path || entry?.installPath || entry?.path || null;
        }
        if (instPath) {
          const mapped = instPath.startsWith('/proof-home/')
            ? path.join(sandboxRoot, instPath.slice('/proof-home/'.length))
            : instPath;
          const cand = path.join(mapped, 'skills', 'qr-code', 'scripts', 'qr.mjs');
          const chk = assertContainedNoSymlinks(sandboxRoot, cand);
          if (chk.exists) return chk.path;
        }
      } catch {}
    }
  } else if (harness === 'muse') {
    const instRaw = safeReadContainedText(sandboxRoot, path.join('.local', 'share', 'muse', 'plugins', 'installed.json'));
    if (instRaw) {
      try {
        const doc = JSON.parse(instRaw);
        const entry = Array.isArray(doc.plugins)
          ? doc.plugins.find((p) => p.name === 'gsk' || p.id === 'gsk')
          : doc.plugins?.gsk || doc.gsk;
        const cachePath = entry?.cache_path || entry?.package_path || entry?.path;
        if (cachePath) {
          const mapped = cachePath.startsWith('/proof-home/')
            ? path.join(sandboxRoot, cachePath.slice('/proof-home/'.length))
            : (path.isAbsolute(cachePath) ? cachePath : path.join(sandboxRoot, '.local', 'share', 'muse', cachePath));
          for (const cand of [
            path.join(mapped, 'package', 'skills', 'qr-code', 'scripts', 'qr.mjs'),
            path.join(mapped, 'skills', 'qr-code', 'scripts', 'qr.mjs'),
          ]) {
            try {
              const chk = assertContainedNoSymlinks(sandboxRoot, cand);
              if (chk.exists) return chk.path;
            } catch {}
          }
        }
      } catch {}
    }
  }
  return defaultPath;
}

function readReceiptSkillCount(sandboxRoot) {
  const raw = safeReadContainedText(sandboxRoot, path.join('.gskills', 'install-receipt.json'));
  if (!raw) return null;
  try {
    const r = JSON.parse(raw);
    if (r?.skills && typeof r.skills === 'object') return Object.keys(r.skills).length;
    if (Array.isArray(r?.installed_skills)) return r.installed_skills.length;
  } catch {}
  return null;
}

export function snapshotCodexHookLog(sandboxRoot) {
  const counts = {};
  try {
    const dirChk = assertContainedNoSymlinks(sandboxRoot, path.join('.gskills', 'skill-index', 'logs'));
    if (!dirChk.exists || !fs.lstatSync(dirChk.path).isDirectory()) return counts;
    for (const f of fs.readdirSync(dirChk.path).filter((n) => n.endsWith('.jsonl')).sort()) {
      const raw = safeReadContainedText(sandboxRoot, path.join('.gskills', 'skill-index', 'logs', f)) ?? '';
      counts[f] = raw ? raw.split(/\r?\n/).filter((l) => l.trim().length > 0).length : 0;
    }
  } catch {}
  return counts;
}

export function readLatestCodexHookLog(sandboxRoot, { notBeforeMs = null, afterSnapshot = null } = {}) {
  try {
    const dirChk = assertContainedNoSymlinks(sandboxRoot, path.join('.gskills', 'skill-index', 'logs'));
    if (!dirChk.exists) return '';
    if (!fs.lstatSync(dirChk.path).isDirectory()) return '';
    const files = fs.readdirSync(dirChk.path).filter((f) => f.endsWith('.jsonl')).sort();
    if (!files.length) return '';
    const latestName = files[files.length - 1];
    const latestRel = path.join('.gskills', 'skill-index', 'logs', latestName);
    const raw = safeReadContainedText(sandboxRoot, latestRel) ?? '';
    if (!raw) return '';
    const nonEmptyLines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const skipLines = afterSnapshot && typeof afterSnapshot[latestName] === 'number'
      ? Math.min(nonEmptyLines.length, afterSnapshot[latestName])
      : 0;
    const candidateLines = nonEmptyLines.slice(skipLines);
    if (notBeforeMs === null) return candidateLines.join('\n');
    return candidateLines
      .filter((line) => {
        try {
          const row = JSON.parse(line);
          if (typeof row.at === 'string') {
            const ts = Date.parse(row.at);
            if (!Number.isFinite(ts) || ts < notBeforeMs) return false;
          }
        } catch {
          return false;
        }
        return true;
      })
      .join('\n');
  } catch {
    return '';
  }
}

// Verifies BOTH state removal AND adapter-level deregistration/hook cleanup
// using symlink-safe containment checks.
export function verifyCleanUninstall(sandboxRoot, harness) {
  const issues = [];
  const statePath = path.join(sandboxRoot, '.gskills', 'state.json');
  if (fs.existsSync(statePath)) issues.push('.gskills/state.json still present');

  if (harness === 'claude-code') {
    const instRaw = safeReadContainedText(sandboxRoot, path.join('.claude', 'plugins', 'installed_plugins.json'));
    if (instRaw) {
      try {
        const d = JSON.parse(instRaw);
        if (d?.plugins?.['gsk@gsk-local']) issues.push('claude installed_plugins.json still lists gsk@gsk-local');
      } catch { issues.push('claude installed_plugins.json invalid JSON'); }
    }
    const setRaw = safeReadContainedText(sandboxRoot, path.join('.claude', 'settings.json'));
    if (setRaw) {
      try {
        const s = JSON.parse(setRaw);
        if (s?.enabledPlugins?.['gsk@gsk-local']) issues.push('claude settings.json still enables gsk@gsk-local');
        if (JSON.stringify(s?.hooks ?? {}).includes('gskills-hook')) issues.push('claude settings.json still references gskills-hook');
      } catch { issues.push('claude settings.json invalid JSON'); }
    }
  } else if (harness === 'codex') {
    const hooksRaw = safeReadContainedText(sandboxRoot, path.join('.codex', 'hooks.json'));
    if (hooksRaw && hooksRaw.includes('gskills-hook.mjs')) {
      issues.push('codex hooks.json still references gskills-hook.mjs');
    }
    if (fs.existsSync(path.join(sandboxRoot, '.gskills', 'skills'))) {
      issues.push('.gskills/skills still present');
    }
  } else if (harness === 'grok') {
    const regRaw = safeReadContainedText(sandboxRoot, path.join('.grok', 'installed-plugins', 'registry.json'));
    if (regRaw) {
      try {
        const r = JSON.parse(regRaw);
        const hasInRepos = Boolean(
          r?.repos &&
          typeof r.repos === 'object' &&
          Object.entries(r.repos).some(([k, v]) =>
            k === 'gsk' ||
            v?.name === 'gsk' ||
            (Array.isArray(v?.plugins) && v.plugins.some((p) => p === 'gsk' || p?.name === 'gsk')) ||
            (v?.plugins && typeof v.plugins === 'object' && !Array.isArray(v.plugins) && Object.hasOwn(v.plugins, 'gsk')),
          ),
        );
        const hasInPlugins = Array.isArray(r.plugins)
          ? r.plugins.some((p) => p?.name === 'gsk')
          : Boolean(r?.plugins?.gsk || r?.gsk);
        if (hasInRepos || hasInPlugins) issues.push('grok registry.json still lists plugin gsk');
      } catch { issues.push('grok registry.json invalid JSON'); }
    }
    if (fs.existsSync(path.join(sandboxRoot, '.gskills', 'plugins', 'grok', 'gsk'))) {
      issues.push('.gskills/plugins/grok/gsk still present');
    }
  } else if (harness === 'muse') {
    const instRaw = safeReadContainedText(sandboxRoot, path.join('.local', 'share', 'muse', 'plugins', 'installed.json'));
    if (instRaw) {
      try {
        const d = JSON.parse(instRaw);
        const hasGsk = Array.isArray(d.plugins)
          ? d.plugins.some((p) => p?.name === 'gsk' || p?.id === 'gsk' || p?.plugin?.id === 'gsk' || p?.record?.id === 'gsk')
          : Boolean(d?.plugins?.gsk || d?.gsk);
        if (hasGsk) issues.push('muse installed.json still lists plugin gsk');
      } catch { issues.push('muse installed.json invalid JSON'); }
    }
    const museSetRaw = safeReadContainedText(sandboxRoot, path.join('.config', 'muse', 'settings.json'));
    if (museSetRaw) {
      try {
        const ms = JSON.parse(museSetRaw);
        if (JSON.stringify(ms?.hooks ?? {}).includes('gskills-hook')) {
          issues.push('muse settings.json still references gskills-hook');
        }
      } catch { issues.push('muse settings.json invalid JSON'); }
    }
  } else if (harness === 'hermes') {
    const cfgRaw = safeReadContainedText(sandboxRoot, path.join('.hermes', 'config.yaml'));
    if (cfgRaw) {
      if (cfgRaw.includes('gskills-hook.mjs')) issues.push('hermes config.yaml still references gskills-hook.mjs');
      if (cfgRaw.includes('.gskills/skills')) issues.push('hermes config.yaml still lists .gskills/skills');
    }
    const allowRaw = safeReadContainedText(sandboxRoot, path.join('.hermes', 'shell-hooks-allowlist.json'));
    if (allowRaw && allowRaw.includes('gskills-hook.mjs')) {
      issues.push('hermes shell-hooks-allowlist.json still approves gskills-hook.mjs');
    }
    if (fs.existsSync(path.join(sandboxRoot, '.gskills', 'skill-index', 'hermes-user'))) {
      issues.push('.gskills/skill-index/hermes-user still present');
    }
    if (fs.existsSync(path.join(sandboxRoot, '.gskills', 'skills'))) {
      issues.push('.gskills/skills still present');
    }
  }

  return { ok: issues.length === 0, issues };
}

export async function runProof(opts, { env = process.env, stderr = process.stderr } = {}) {
  const runId = randomBytes(4).toString('hex');
  const dateStr = new Date().toISOString().slice(0, 10);
  const createdDefaultOut = !opts.outDir;
  const outDir = opts.outDir || fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `gskills-harness-proof-${runId}-`)));
  const rawDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `gskills-proof-raw-${runId}-`)));
  fs.chmodSync(rawDir, 0o700);
  const cleanupEarly = () => {
    if (!opts.keepRaw) { try { fs.rmSync(rawDir, { recursive: true, force: true }); } catch {} }
    if (createdDefaultOut) { try { fs.rmSync(outDir, { recursive: true, force: true }); } catch {} }
  };
  const commit = getRepoCommit(opts.repoRoot, rawDir, env);
  const catalogTotal = getCatalogCount(opts.repoRoot);
  fs.mkdirSync(path.join(rawDir, 'logs'), { recursive: true, mode: 0o700 });

  const spend = { actual_usd: 0, estimated_usd: 0, unknown_usd: 0 };
  const candidateSecretEnvNames = new Set(STANDARD_SECRET_ENV_NAMES);

  // Run-level cancellation hooks for clean SIGINT/SIGTERM/SIGHUP/exit stop
  let cancelledSignal = null;
  const activeCancelHooks = new Set();
  const runAllCancelHooks = (sig) => {
    for (const fn of [...activeCancelHooks]) {
      try { fn(sig); } catch {}
    }
  };
  const handleSignal = (sig) => {
    if (cancelledSignal) {
      runAllCancelHooks(sig);
      return;
    }
    cancelledSignal = sig;
    runAllCancelHooks(sig);
  };
  const handleExit = () => runAllCancelHooks('EXIT');
  const checkCancelled = () => {
    if (cancelledSignal) {
      throw new HarnessProofError(
        'HP_INTERRUPTED',
        `Proof run interrupted by ${cancelledSignal}; stopping before launching further trials.`,
        {
          stage: 'signal',
          expected: 'uninterrupted proof run',
          observed: `received ${cancelledSignal}`,
          exitCode: cancelledSignal === 'SIGTERM' ? 143 : (cancelledSignal === 'SIGHUP' ? 129 : 130),
          spend,
        },
      );
    }
  };

  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
  process.on('SIGHUP', handleSignal);
  process.on('exit', handleExit);

  const rows = [];
  const rawTrialsMeta = [];
  let baselineSummary = null;
  let hostLabel = '';
  let pathReplacements = [
    { from: opts.repoRoot, to: '$REPO_ROOT' },
    { from: env.HOME || os.homedir(), to: '$HOST_HOME' },
  ];

  // Persists raw receipt + redaction-meta (only populated secret env names +
  // non-reversible commitments, NEVER raw values) into 0700 rawDir.
  const writeRawCheckpoint = () => {
    const populatedSecrets = collectSecretsFromEnv(env, [...candidateSecretEnvNames]);
    const commitments = {};
    for (const s of populatedSecrets) commitments[s.name] = s.commitment;
    const rawReceipt = {
      schema_version: 1,
      date: dateStr,
      commit,
      tier: opts.mode,
      scenario: opts.scenarios.join(','),
      host: hostLabel || `${process.platform} ${process.arch}`,
      spend,
      baseline: baselineSummary,
      rows,
    };
    fs.writeFileSync(path.join(rawDir, 'receipt-raw.json'), JSON.stringify(rawReceipt, null, 2) + '\n', 'utf8');
    fs.writeFileSync(
      path.join(rawDir, 'redaction-meta.json'),
      JSON.stringify({
        schema_version: 1,
        run_id: runId,
        out_dir: outDir,
        redacted_env_names: populatedSecrets.map((s) => s.name),
        redacted_env_commitments: commitments,
        path_replacements: pathReplacements,
        trials: rawTrialsMeta,
      }, null, 2) + '\n',
      'utf8',
    );
    return { rawReceipt, populatedSecrets };
  };

  const rawLogsDir = path.join(rawDir, 'logs');

  try {
    // Decide execution boundary (Docker vs host)
    let useDocker = false;
    let dockerInfo = { available: false, imageReady: false, reason: 'disabled' };
    if (opts.dockerMode === 'force' && opts.allowUnsandboxed) {
      cleanupEarly();
      throw new HarnessProofError(
        'HP_USAGE',
        'Conflicting flags: --docker requires container isolation and cannot be combined with --allow-unsandboxed.',
        {
          stage: 'sandbox',
          expected: 'Either --docker (sandboxed) or --allow-unsandboxed (unsandboxed host)',
          observed: '--docker with --allow-unsandboxed',
          fix: 'Remove --allow-unsandboxed to require Docker, or remove --docker to opt into unsandboxed host execution',
          spend,
        },
      );
    }
    if (opts.mode === 'live') {
      if (opts.allowUnsandboxed) {
        stderr.write('harness-proof: WARNING --allow-unsandboxed bypasses container isolation for approval-bypassing live runs.\n');
        useDocker = false;
      } else {
        if (opts.dockerMode === 'off') {
          cleanupEarly();
          throw new HarnessProofError(
            'HP_SANDBOX_REQUIRED',
            'Refusing approval-bypassing --live run without container isolation (--no-docker set).',
            {
              stage: 'sandbox',
              expected: 'Docker container boundary for --live approval-bypass runs',
              observed: '--no-docker without --allow-unsandboxed',
              fix: 'Run keyless offline verification instead: node tools/harness-proof/run.mjs --offline --harness auto (or enable Docker, or pass --allow-unsandboxed explicitly)',
              spend,
            },
          );
        }
        dockerInfo = checkDockerAvailable(opts.dockerImage, env);
        if (!dockerInfo.available || !dockerInfo.imageReady) {
          cleanupEarly();
          throw new HarnessProofError(
            'HP_SANDBOX_REQUIRED',
            `Refusing approval-bypassing --live run without ready Docker sandbox (${dockerInfo.reason}).`,
            {
              stage: 'sandbox',
              expected: `Docker daemon running and image ${opts.dockerImage} built`,
              observed: dockerInfo.reason,
              fix: dockerInfo.available
                ? `Build image: docker build -t ${opts.dockerImage} -f tools/harness-proof/Dockerfile tools/harness-proof  (or run keyless: node tools/harness-proof/run.mjs --offline --harness auto)`
                : 'Run keyless offline verification: node tools/harness-proof/run.mjs --offline --harness auto (or pass --allow-unsandboxed explicitly)',
              spend,
            },
          );
        }
        useDocker = true;
      }
    } else {
      if (opts.dockerMode === 'force') {
        dockerInfo = checkDockerAvailable(opts.dockerImage, env);
        if (!dockerInfo.available || !dockerInfo.imageReady) {
          cleanupEarly();
          throw new HarnessProofError('HP_SANDBOX_REQUIRED', `--docker requested but Docker image is unavailable (${dockerInfo.reason}).`, {
            stage: 'sandbox',
            expected: `Docker image ${opts.dockerImage}`,
            observed: dockerInfo.reason,
            fix: `docker build -t ${opts.dockerImage} -f tools/harness-proof/Dockerfile tools/harness-proof`,
          });
        }
        useDocker = true;
      } else if (opts.dockerMode === 'auto') {
        const hostProbe = detectHostHarnesses(opts.harnesses, env);
        if (Object.keys(hostProbe.found).length === 0) {
          dockerInfo = checkDockerAvailable(opts.dockerImage, env);
          if (dockerInfo.available && dockerInfo.imageReady) {
            useDocker = true;
          }
        }
      }
    }

    const chownRunner = shouldChownRunner(useDocker);
    hostLabel = useDocker
      ? `Linux ${process.arch} (Docker non-root)`
      : `${process.platform} ${process.arch} (host sandbox)`;

    // Resolve target harnesses & versions
    const requestedList = opts.harnesses.length === 1 && opts.harnesses[0] === 'auto'
      ? [...CANONICAL_HARNESSES]
      : opts.harnesses;
    let detected = {};
    let missingHarnesses = [];

    if (useDocker) {
      const verSandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `gskills-hp-ver-${runId}-`)));
      secureSandboxDir(verSandbox, { chownRunner });
      try {
        const probeCmd = buildDockerVersionProbeScript(requestedList);
        const r = await runDockerStep({
          dockerBin: dockerInfo.dockerBin,
          image: opts.dockerImage,
          containerName: `gskills-hp-${runId}-detect`,
          sandboxHostDir: verSandbox,
          command: ['bash', '-c', probeCmd],
          timeoutMs: 30_000,
          callerEnv: env,
          cancelHooks: activeCancelHooks,
        });
        checkCancelled();
        const parsedProbe = parseDockerVersionProbeOutput(r.stdout, requestedList);
        detected = parsedProbe.detected;
        missingHarnesses = parsedProbe.missing;
      } finally {
        fs.rmSync(verSandbox, { recursive: true, force: true });
      }
    } else {
      const res = detectHostHarnesses(opts.harnesses, env);
      detected = res.found;
      missingHarnesses = res.missing;
    }

    if (opts.explicitHarnesses && missingHarnesses.length > 0) {
      cleanupEarly();
      const first = missingHarnesses[0];
      throw new HarnessProofError(first.code, `Requested harness ${first.harness} unavailable: ${first.reason}`, {
        harness: first.harness,
        expected: `working ${HARNESS_META[first.harness]?.bin || first.harness} binary`,
        observed: first.reason,
        fix: first.code === 'HP_MUSE_COLD_LAUNCHER'
          ? 'Run "muse --version" once online to warm the Muse launcher, then retry.'
          : `Install ${first.harness} or omit it from --harness`,
        spend,
      });
    }
    const activeHarnesses = requestedList.filter((h) => Object.hasOwn(detected, h));
    if (activeHarnesses.length === 0) {
      cleanupEarly();
      const first = missingHarnesses[0];
      throw new HarnessProofError(
        first?.code || 'HP_HARNESS_MISSING',
        first ? `No supported harnesses detected (${first.harness}: ${first.reason}).` : 'No supported harnesses detected on PATH.',
        {
          stage: 'detect',
          expected: 'At least one of claude, codex, grok, muse, hermes on PATH (or built Docker image)',
          observed: missingHarnesses.map((m) => `${m.harness}: ${m.reason}`).join('; ') || 'none found',
          fix: `Install a supported harness CLI or build the proof container: docker build -t ${opts.dockerImage} -f tools/harness-proof/Dockerfile tools/harness-proof`,
          spend,
        },
      );
    }

    let anyFail = false;
    let anyPartial = false;
    let budgetReservedUsd = 0;

    for (const harness of activeHarnesses) {
      checkCancelled();
      const sandboxHostDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `gskills-hp-sb-${runId}-${harness}-`)));
      initSandboxDirs(sandboxHostDir, { chownRunner });
      pathReplacements.push({ from: sandboxHostDir, to: '$PROOF_HOME' });
      pathReplacements.push({ from: '/proof-home', to: '$PROOF_HOME' });

      const sandboxEffectiveRoot = useDocker ? '/proof-home' : sandboxHostDir;
      const repoEffectiveRoot = useDocker ? '/repo' : opts.repoRoot;
      const cliVersion = detected[harness].version;

      const execInstallOrOffline = async (stepName, cmd, args, { stdinText = null, cwd = sandboxEffectiveRoot, timeoutMs = 120_000, mountRepo = true } = {}) => {
        if (useDocker) {
          return runDockerStep({
            dockerBin: dockerInfo.dockerBin,
            image: opts.dockerImage,
            containerName: `gskills-hp-${runId}-${harness}-${stepName}`,
            sandboxHostDir,
            repoRoot: mountRepo ? opts.repoRoot : null,
            workdir: cwd,
            command: [cmd, ...args],
            stdinText,
            timeoutMs,
            callerEnv: env,
            cancelHooks: activeCancelHooks,
          });
        }
        return runProcessWithTimeout(cmd, args, {
          cwd,
          env: buildSandboxEnv(sandboxHostDir, { basePath: env.PATH || '' }),
          stdinText,
          timeoutMs,
          cancelHooks: activeCancelHooks,
        });
      };

      // Runs trusted read-only repo bin/gskills (never an agent-writable copy)
      // for post-live uninstall so an approval-bypassing turn cannot hijack uninstall.
      const runTrustedUninstall = async () => {
        const trustedGskillsBin = path.join(repoEffectiveRoot, 'bin', 'gskills');
        const uninstRes = await execInstallOrOffline('uninstall', trustedGskillsBin, ['uninstall', '--yes'], { timeoutMs: 60_000, mountRepo: true });
        fs.writeFileSync(path.join(rawDir, 'logs', `${harness}-uninstall.log`), uninstRes.stdout + '\n' + uninstRes.stderr, 'utf8');
        const cleanChk = verifyCleanUninstall(sandboxHostDir, harness);
        return {
          ok: uninstRes.status === 0 && cleanChk.ok,
          issues: uninstRes.status !== 0
            ? [`uninstall exited ${uninstRes.status}`, ...cleanChk.issues]
            : cleanChk.issues,
        };
      };

      try {
        // Enforce GBrain prerequisites BEFORE any install or paid live turn:
        // never silently run standalone and stamp a gbrain-split receipt.
        const needsGbrainScenario = opts.scenarios.some((sid) => Boolean(SCENARIOS[sid]?.requiresGbrain));
        const needsGbrainMode = harness === 'hermes' && opts.hermesMode === 'gbrain';
        if (needsGbrainScenario && !needsGbrainMode) {
          throw new HarnessProofError(
            'HP_GBRAIN_REQUIRED',
            `Scenario requires a GBrain-linked Hermes profile (${opts.scenarios.filter((sid) => SCENARIOS[sid]?.requiresGbrain).join(', ')}).`,
            {
              harness,
              stage: 'detect',
              expected: '--harness hermes --hermes-mode gbrain with a configured sandbox GBrain',
              observed: `harness=${harness}, hermesMode=${opts.hermesMode}`,
              fix: 'Install GBrain on PATH and re-run with --harness hermes --hermes-mode gbrain',
              spend,
            },
          );
        }
        if (needsGbrainMode) {
          const gbCheck = await execInstallOrOffline('gbrain-version', 'gbrain', ['--version'], { timeoutMs: 15_000 });
          if (gbCheck.status !== 0) {
            throw new HarnessProofError(
              'HP_GBRAIN_REQUIRED',
              'Refusing --hermes-mode gbrain: gbrain CLI is not installed or unavailable in this sandbox.',
              {
                harness,
                stage: 'detect',
                expected: 'working gbrain binary on PATH (or inside proof container)',
                observed: (gbCheck.stderr || gbCheck.stdout || `exit ${gbCheck.status}`).trim().slice(0, 140),
                fix: 'Install GBrain (>=0.60.833.0) in the execution environment before running --hermes-mode gbrain',
                spend,
              },
            );
          }
          const gbInit = await execInstallOrOffline('gbrain-init', 'gbrain', ['init', '--pglite', '--no-embedding'], { timeoutMs: 60_000 });
          const gbCfg = safeReadContainedText(sandboxHostDir, path.join('.gbrain', 'config.json'));
          if (gbInit.status !== 0 || !gbCfg) {
            throw new HarnessProofError(
              'HP_GBRAIN_REQUIRED',
              'Refusing --hermes-mode gbrain: failed to initialize isolated sandbox GBrain database.',
              {
                harness,
                stage: 'detect',
                expected: 'initialized $GBRAIN_HOME/.gbrain/config.json',
                observed: (gbInit.stderr || gbInit.stdout || `exit ${gbInit.status}`).trim().slice(0, 140),
                fix: 'Verify gbrain init --pglite --no-embedding works in this environment',
                spend,
              },
            );
          }
          // Seed a synthetic note into the isolated sandbox GBrain so gbrain-personal-agent
          // verifies real note retrieval and citation rather than an empty brain.
          const gbSeed = await execInstallOrOffline(
            'gbrain-seed-note',
            'gbrain',
            ['put', GBRAIN_PROOF_SEED.slug],
            { timeoutMs: 60_000, stdinText: GBRAIN_PROOF_SEED.body },
          );
          if (gbSeed.status !== 0) {
            throw new HarnessProofError(
              'HP_GBRAIN_REQUIRED',
              'Refusing --hermes-mode gbrain: failed to seed synthetic note into sandbox GBrain.',
              {
                harness,
                stage: 'detect',
                expected: `gbrain put ${GBRAIN_PROOF_SEED.slug} exit 0`,
                observed: (gbSeed.stderr || gbSeed.stdout || `exit ${gbSeed.status}`).trim().slice(0, 140),
                fix: 'Verify gbrain put works in this sandbox environment before running --hermes-mode gbrain',
                spend,
              },
            );
          }
          const gbSetup = await execInstallOrOffline('gbrain-setup-hermes', 'gbrain', ['setup', 'hermes'], { timeoutMs: 60_000 });
          if (gbSetup.status !== 0) {
            throw new HarnessProofError(
              'HP_GBRAIN_REQUIRED',
              'Refusing --hermes-mode gbrain: gbrain setup hermes failed in sandbox.',
              {
                harness,
                stage: 'detect',
                expected: 'gbrain setup hermes exit 0 writing # gbrain:turn-rule:begin',
                observed: (gbSetup.stderr || gbSetup.stdout || `exit ${gbSetup.status}`).trim().slice(0, 140),
                fix: 'Verify gbrain setup hermes works cleanly before running --hermes-mode gbrain',
                spend,
              },
            );
          }
        }

        // 1. Exact public installer route (same command users run in README.md)
        const installScript = path.join(repoEffectiveRoot, 'install.mjs');
        const installArgs = ['--yes', '--harness', harness];
        const isResolverOnlyMode =
          (harness === 'claude-code' && opts.claudeMode === 'resolver-only') ||
          (harness === 'muse' && opts.museMode === 'resolver-only') ||
          (harness === 'hermes' && opts.hermesMode === 'resolver-only');
        if (isResolverOnlyMode) {
          installArgs.push('--resolver-only');
        } else if (harness === 'hermes' && opts.hermesMode === 'gbrain') {
          // Linked installs default to the default set (briefing); include documents so the zero-model qr-code baseline is also installed.
          installArgs.push('--set', 'documents');
        }
        const installRes = await execInstallOrOffline('install', installScript, installArgs, { timeoutMs: 180_000 });
        checkCancelled();
        fs.writeFileSync(path.join(rawDir, 'logs', `${harness}-install.log`), installRes.stdout + '\n' + installRes.stderr, 'utf8');
        if (installRes.status !== 0) {
          anyFail = true;
          rows.push({
            harness,
            cli_version: cliVersion,
            host: hostLabel,
            backend: 'offline',
            model_observed: null,
            trust_mode: 'offline',
            commit,
            date: dateStr,
            tier: opts.mode,
            scenario: opts.scenarios.join(','),
            status: 'fail',
            catalog_checked: null,
            catalog_total: catalogTotal,
            install_ok: false,
            offline_discovery_ok: false,
            uninstall_ok: null,
            trials_passed: 0,
            trials_total: 0,
            pass_pow_k: null,
            skill_loaded_from: null,
            artifact_verdict: 'install_failed',
            terminal_status: 'install_failed',
            latency_ms: installRes.durationMs,
            tokens: null,
            cost_status: 'zero',
            cost_usd: 0,
            baseline_ms: null,
            baseline_cost_usd: 0,
            baseline_sha256: null,
            notes: `HP_INSTALL_FAILED: ${(installRes.stderr || installRes.stdout || '').trim().slice(0, 140)}`,
          });
          continue;
        }

        const installedCount = readReceiptSkillCount(sandboxHostDir) ?? 65;

        // 2. Doctor & check --installed (pre-live, installed binary)
        const gskillsBin = path.join(sandboxEffectiveRoot, '.gskills', 'app', 'bin', 'gskills');
        const doctorRes = await execInstallOrOffline('doctor', gskillsBin, ['doctor', '--json'], { timeoutMs: 60_000 });
        const checkRes = await execInstallOrOffline('check', gskillsBin, ['check', '--installed', '--json'], { timeoutMs: 60_000 });
        checkCancelled();
        fs.writeFileSync(path.join(rawDir, 'logs', `${harness}-doctor.log`), doctorRes.stdout + '\n' + doctorRes.stderr, 'utf8');
        fs.writeFileSync(path.join(rawDir, 'logs', `${harness}-check.log`), checkRes.stdout + '\n' + checkRes.stderr, 'utf8');

        // 3. Harness-native offline discovery
        let discoveryOk = doctorRes.status === 0 && checkRes.status === 0;
        let discoveryNote = '';

        if (harness === 'claude-code') {
          try {
            const instRaw = safeReadContainedText(sandboxHostDir, path.join('.claude', 'plugins', 'installed_plugins.json'));
            const setRaw = safeReadContainedText(sandboxHostDir, path.join('.claude', 'settings.json'));
            const instPlugins = instRaw ? JSON.parse(instRaw) : null;
            const settings = setRaw ? JSON.parse(setRaw) : null;
            if (opts.claudeMode === 'resolver-only') {
              const noPlugin = !instPlugins?.plugins?.['gsk@gsk-local'] && !settings?.enabledPlugins?.['gsk@gsk-local'];
              const hasReadSkillMatcher = Array.isArray(settings?.hooks?.PostToolUse) && settings.hooks.PostToolUse.some((g) => g?.matcher === 'Read|Skill');
              const resOut = await execInstallOrOffline('claude-resolve', gskillsBin, ['skills', 'resolve', '--text', 'make a QR code', '--harness', 'claude-code', '--catalog', 'claude-code-user', '--json'], { timeoutMs: 30_000 });
              let qrRanked = false;
              try {
                const parsed = JSON.parse(resOut.stdout);
                qrRanked = Array.isArray(parsed?.suggestions) && parsed.suggestions.some((s) => s.id === 'qr-code' || s.name === 'qr-code');
              } catch {}
              discoveryOk = discoveryOk && noPlugin && hasReadSkillMatcher && resOut.status === 0 && qrRanked;
              discoveryNote = discoveryOk ? 'resolver-only hooks (Read|Skill) + claude-code-user ok' : `claude resolver-only mismatch (noPlugin=${noPlugin}, matcher=${hasReadSkillMatcher}, qr=${qrRanked})`;
            } else {
              const dstSkill = safeReadContainedText(sandboxHostDir, path.join('.gskills', 'claude-marketplace', 'plugins', 'gsk', 'skills', 'qr-code', 'SKILL.md'));
              const srcSkill = fs.readFileSync(path.join(opts.repoRoot, 'skills', 'qr-code', 'SKILL.md'), 'utf8');
              const hasPlugin = Boolean(instPlugins?.plugins?.['gsk@gsk-local']);
              const enabled = settings?.enabledPlugins?.['gsk@gsk-local'] === true;
              const digestMatch = Boolean(dstSkill) && sha256Hex(srcSkill) === sha256Hex(dstSkill);
              discoveryOk = discoveryOk && hasPlugin && enabled && digestMatch;
              if (!discoveryOk) discoveryNote = `claude discovery failed (plugin=${hasPlugin}, enabled=${enabled}, digest=${digestMatch})`;
            }
          } catch (e) {
            discoveryOk = false;
            discoveryNote = `claude discovery error: ${e.message}`;
          }
        } else if (harness === 'codex') {
          const hooksRaw = safeReadContainedText(sandboxHostDir, path.join('.codex', 'hooks.json'));
          const hasHooks = Boolean(hooksRaw && hooksRaw.includes('gskills-hook.mjs'));
          const hookScript = path.join(sandboxEffectiveRoot, '.gskills', 'app', 'hooks', 'gskills-hook.mjs');
          const hookPayload = JSON.stringify({ prompt: SCENARIOS['qr-code'].promptFor('codex') }) + '\n';
          const hookRes = await execInstallOrOffline('codex-hook', 'bun', [hookScript, 'user-prompt', '--harness', 'codex'], {
            stdinText: hookPayload,
            timeoutMs: 30_000,
          });
          checkCancelled();
          fs.writeFileSync(path.join(rawDir, 'logs', 'codex-hook-dryrun.log'), hookRes.stdout + '\n' + hookRes.stderr, 'utf8');
          let qrRanked = false;
          try {
            const out = JSON.parse(hookRes.stdout);
            const ctx = out?.hookSpecificOutput?.additionalContext || '';
            const relIdx = ctx.indexOf('<relevant_skills>');
            qrRanked = relIdx >= 0 ? ctx.slice(relIdx).includes('qr-code') : ctx.includes('qr-code');
          } catch {}
          discoveryOk = discoveryOk && hasHooks && hookRes.status === 0 && qrRanked;
          discoveryNote = qrRanked ? `hook dry-run ${hookRes.durationMs}ms` : `codex hook failed (hooks=${hasHooks}, status=${hookRes.status})`;
        } else if (harness === 'grok') {
          const insp = await execInstallOrOffline('grok-inspect', 'grok', ['inspect', '--json'], { timeoutMs: 30_000 });
          checkCancelled();
          fs.writeFileSync(path.join(rawDir, 'logs', 'grok-inspect.log'), insp.stdout + '\n' + insp.stderr, 'utf8');
          let okGrok = false;
          try {
            const d = JSON.parse(insp.stdout);
            const plugin = Array.isArray(d.plugins) ? d.plugins.find((p) => p.name === 'gsk') : null;
            const collisions = Array.isArray(d.collisions) ? d.collisions.length : (Array.isArray(d.skillCollisions) ? d.skillCollisions.length : 0);
            okGrok = Boolean(plugin?.enabled === true && (plugin?.provides?.skills ?? d.skills?.length) >= installedCount && collisions === 0);
            discoveryNote = okGrok ? `plugin gsk enabled (${d.skills?.length ?? installedCount} skills, 0 collisions)` : 'grok inspect mismatch';
          } catch {
            discoveryNote = 'grok inspect invalid JSON';
          }
          discoveryOk = discoveryOk && insp.status === 0 && okGrok;
        } else if (harness === 'muse') {
          const pl = await execInstallOrOffline('muse-plugins', 'muse', ['plugins', 'list', '--json'], { timeoutMs: 30_000 });
          const echoWorkHost = path.join(sandboxHostDir, 'tmp', 'muse-echo');
          secureSandboxDir(echoWorkHost, { chownRunner });
          const echoWorkEffective = useDocker ? '/proof-home/tmp/muse-echo' : echoWorkHost;
          const ec = await execInstallOrOffline('muse-echo', 'muse', ['exec', '--json', '--provider', 'echo', '--workspace', echoWorkEffective, 'proof-echo'], { timeoutMs: 30_000 });
          checkCancelled();
          let okMuse = false;
          if (opts.museMode === 'resolver-only') {
            const resOut = await execInstallOrOffline('muse-resolve', gskillsBin, ['skills', 'resolve', '--text', 'make a QR code', '--harness', 'muse', '--catalog', 'muse-user', '--json'], { timeoutMs: 30_000 });
            fs.writeFileSync(path.join(rawDir, 'logs', 'muse-offline.log'), [pl.stdout, ec.stdout, ec.stderr, resOut.stdout].join('\n---\n'), 'utf8');
            try {
              const pDoc = JSON.parse(pl.stdout);
              const noGskPlugin = !Array.isArray(pDoc.plugins) || !pDoc.plugins.some((p) => (p.name === 'gsk' || p.id === 'gsk' || p.plugin?.id === 'gsk' || p.record?.id === 'gsk'));
              const museSetRaw = safeReadContainedText(sandboxHostDir, path.join('.config', 'muse', 'settings.json'));
              const museSet = museSetRaw ? JSON.parse(museSetRaw) : null;
              const schemaOk = museSet?.schema_version === 1 && Boolean(museSet?.hooks?.UserPromptSubmit) && Boolean(museSet?.hooks?.SessionStart) && Boolean(museSet?.hooks?.PostToolUse);
              const noWarn = !/UnsupportedHandler|unknown handler field|ignoring unknown top-level member|unsupported settings schema version|malformed settings file/i.test(ec.stderr);
              const echoParsed = parseMuseEvents(ec.stdout, { exitCode: ec.status });
              const resJson = JSON.parse(resOut.stdout);
              const qrRanked = Array.isArray(resJson?.suggestions) && resJson.suggestions.some((s) => s.id === 'qr-code' || s.name === 'qr-code');
              let smokeOk = !opts.museSettingsSmoke;
              if (opts.museSettingsSmoke) {
                let smokeRes = null;
                if (useDocker) {
                  const smExec = await execInstallOrOffline(
                    'muse-settings-smoke',
                    'node',
                    [path.join(repoEffectiveRoot, 'tools', 'harness-proof', 'muse-settings-smoke.mjs')],
                    { timeoutMs: 60_000 },
                  );
                  try { smokeRes = JSON.parse(smExec.stdout); } catch {}
                } else {
                  smokeRes = runMuseSettingsSmoke({ env });
                }
                if (smokeRes) {
                  fs.writeFileSync(path.join(rawDir, 'logs', 'muse-settings-smoke.json'), JSON.stringify(smokeRes, null, 2) + '\n', 'utf8');
                }
                smokeOk = Boolean(smokeRes && smokeRes.ok && !smokeRes.skipped && validateMuseSettingsSmokeResult(smokeRes).ok);
              }
              okMuse = noGskPlugin && schemaOk && noWarn && echoParsed.terminalOk && resOut.status === 0 && qrRanked && smokeOk;
              discoveryNote = okMuse
                ? 'resolver-only v1 settings, 0 schema warnings, echo JSONL + muse-user ok'
                : `muse resolver-only mismatch (noPlugin=${noGskPlugin}, schema=${schemaOk}, noWarn=${noWarn}, echo=${echoParsed.terminalOk}, qr=${qrRanked}, smoke=${smokeOk})`;
            } catch (e) {
              discoveryNote = `muse resolver-only parse error: ${e.message}`;
            }
            discoveryOk = discoveryOk && pl.status === 0 && ec.status === 0 && okMuse;
          } else {
            const sl = await execInstallOrOffline('muse-skills', 'muse', ['skills', 'list', '--source', 'plugin', '--json'], { timeoutMs: 30_000 });
            const qrDirHost = path.dirname(path.dirname(readInstalledQrScript(sandboxHostDir, 'muse')));
            const qrDirEffective = useDocker ? '/proof-home/' + path.relative(sandboxHostDir, qrDirHost) : qrDirHost;
            const sv = await execInstallOrOffline('muse-validate', 'muse', ['skills', 'validate', qrDirEffective, '--json'], { timeoutMs: 30_000 });
            checkCancelled();
            fs.writeFileSync(path.join(rawDir, 'logs', 'muse-offline.log'), [pl.stdout, sl.stdout, sv.stdout, ec.stdout].join('\n---\n'), 'utf8');
            try {
              const pDoc = JSON.parse(pl.stdout);
              const sDoc = JSON.parse(sl.stdout);
              const vDoc = JSON.parse(sv.stdout);
              const hasGskPlugin = Array.isArray(pDoc.plugins) && pDoc.plugins.some((p) => (p.name === 'gsk' || p.id === 'gsk' || p.plugin?.id === 'gsk' || p.record?.id === 'gsk') && p.active !== false && p.record?.enabled !== false);
              const gskSkills = (sDoc.skills || []).filter((s) => String(s.name || '').startsWith('plugin:gsk:'));
              const noDiags = !Array.isArray(sDoc.diagnostics) || sDoc.diagnostics.length === 0;
              const validQr = vDoc.valid === true;
              const echoParsed = parseMuseEvents(ec.stdout, { exitCode: ec.status });
              let smokeOk = !opts.museSettingsSmoke;
              if (opts.museSettingsSmoke) {
                let smokeRes = null;
                if (useDocker) {
                  const smExec = await execInstallOrOffline(
                    'muse-settings-smoke',
                    'node',
                    [path.join(repoEffectiveRoot, 'tools', 'harness-proof', 'muse-settings-smoke.mjs')],
                    { timeoutMs: 60_000 },
                  );
                  try { smokeRes = JSON.parse(smExec.stdout); } catch {}
                } else {
                  smokeRes = runMuseSettingsSmoke({ env });
                }
                if (smokeRes) {
                  fs.writeFileSync(path.join(rawDir, 'logs', 'muse-settings-smoke.json'), JSON.stringify(smokeRes, null, 2) + '\n', 'utf8');
                }
                smokeOk = Boolean(smokeRes && smokeRes.ok && !smokeRes.skipped && validateMuseSettingsSmokeResult(smokeRes).ok);
              }
              okMuse = hasGskPlugin && gskSkills.length === installedCount && noDiags && validQr && echoParsed.terminalOk && smokeOk;
              discoveryNote = okMuse ? `${gskSkills.length} plugin:gsk skills, 0 diags, echo JSONL ok` : `muse offline mismatch (plugin=${hasGskPlugin}, count=${gskSkills.length}/${installedCount}, valid=${validQr}, echo=${echoParsed.terminalOk}, smoke=${smokeOk})`;
            } catch (e) {
              discoveryNote = `muse offline parse error: ${e.message}`;
            }
            discoveryOk = discoveryOk && pl.status === 0 && sl.status === 0 && sv.status === 0 && ec.status === 0 && okMuse;
          }
        } else if (harness === 'hermes') {
          const cfgRaw = safeReadContainedText(sandboxHostDir, path.join('.hermes', 'config.yaml')) || '';
          const cfgPathRes = await execInstallOrOffline('hermes-config-path', 'hermes', ['config', 'path'], { timeoutMs: 30_000 });
          const hooksDocRes = await execInstallOrOffline('hermes-hooks-doctor', 'hermes', ['hooks', 'doctor'], { timeoutMs: 30_000 });
          const hookScript = path.join(sandboxEffectiveRoot, '.gskills', 'app', 'hooks', 'gskills-hook.mjs');
          const hookPayload = JSON.stringify({
            session_id: 'hp-offline-1',
            extra: {
              user_message: SCENARIOS['qr-code'].promptFor('hermes'),
              platform: 'cli',
              is_first_turn: true,
            },
          }) + '\n';
          const hookRes = await execInstallOrOffline('hermes-hook', 'bun', [hookScript, 'pre-llm-call', '--harness', 'hermes'], {
            stdinText: hookPayload,
            timeoutMs: 30_000,
          });
          checkCancelled();
          fs.writeFileSync(
            path.join(rawDir, 'logs', 'hermes-offline.log'),
            [cfgPathRes.stdout, hooksDocRes.stdout + '\n' + hooksDocRes.stderr, hookRes.stdout + '\n' + hookRes.stderr].join('\n---\n'),
            'utf8',
          );
          const hooksDocParsed = parseHermesHooksDoctor(hooksDocRes.stdout, {
            expectHooks: true,
            exitCode: hooksDocRes.status,
            stderr: hooksDocRes.stderr,
          });
          const hasHookInCfg = cfgRaw.includes('gskills-hook.mjs');
          const hasGbrainMarker = cfgRaw.includes('# gbrain:turn-rule:begin');
          const hasExtDir = cfgRaw.includes('.gskills/skills');
          let gbrainSplitStateOk = true;
          if (opts.hermesMode === 'gbrain') {
            try {
              const stRaw = safeReadContainedText(sandboxHostDir, path.join('.gskills', 'state.json'));
              const stDoc = stRaw ? JSON.parse(stRaw) : null;
              gbrainSplitStateOk = stDoc?.harnesses?.hermes?.gbrain_coexistence === 'gbrain-split';
            } catch {
              gbrainSplitStateOk = false;
            }
          }
          const cfgModeOk = opts.hermesMode === 'resolver-only'
            ? (!hasExtDir && hasHookInCfg)
            : opts.hermesMode === 'gbrain'
              ? (hasExtDir && hasGbrainMarker && !hasHookInCfg && gbrainSplitStateOk)
              : (hasExtDir && hasHookInCfg);
          let qrRanked = opts.hermesMode === 'gbrain';
          if (opts.hermesMode !== 'gbrain') {
            try {
              const out = JSON.parse(hookRes.stdout);
              const ctx = String(out?.system_prompt_suffix || out?.context || out?.content || '');
              const relIdx = ctx.indexOf('<relevant_skills>');
              qrRanked = relIdx >= 0 ? ctx.slice(relIdx).includes('qr-code') : ctx.includes('qr-code');
            } catch {}
          }
          let floorOk = true;
          let floorIssues = [];
          if (opts.hermesFloorSmoke) {
            const floorRes = verifyHermesFloorCompat({
              versionOutput: cliVersion,
              configPathOutput: cfgPathRes.stdout,
              configYaml: cfgRaw,
              expectedSkillsDir: opts.hermesMode === 'resolver-only' ? null : '.gskills/skills',
              expectExternalDirs: opts.hermesMode !== 'resolver-only',
              expectHooks: true,
            });
            floorOk = floorRes.ok;
            floorIssues = floorRes.issues;
          }
          discoveryOk = discoveryOk && cfgPathRes.status === 0 && hooksDocRes.status === 0 && hooksDocParsed.ok && cfgModeOk && (opts.hermesMode === 'gbrain' || hookRes.status === 0) && qrRanked && floorOk;
          discoveryNote = discoveryOk
            ? `hermes (${opts.hermesMode}) hooks doctor ok (${hooksDocParsed.passedChecks} checks), hook ${hookRes.durationMs}ms${opts.hermesFloorSmoke ? ', floor compat ok' : ''}`
            : `hermes offline mismatch (cfgMode=${cfgModeOk}, hooksDoc=${hooksDocParsed.ok ? 'ok' : hooksDocParsed.errors.join(' | ')}, qr=${qrRanked}${floorIssues.length ? ', floor=' + floorIssues.join(' | ') : ''})`;
        }

        // 4. Zero-model direct helper baseline from installed skill copy
        const installedQrHost = readInstalledQrScript(sandboxHostDir, harness, { resolverOnly: isResolverOnlyMode });
        const installedQrEffective = useDocker ? '/proof-home/' + path.relative(sandboxHostDir, installedQrHost) : installedQrHost;
        const baseSvgHost = path.join(sandboxHostDir, 'tmp', `baseline-${harness}.svg`);
        const baseSvgEffective = useDocker ? `/proof-home/tmp/baseline-${harness}.svg` : baseSvgHost;
        const baseRes = await execInstallOrOffline('baseline', 'node', [installedQrEffective, BASELINE_QR_URL, '--svg', baseSvgEffective], { timeoutMs: 30_000 });
        checkCancelled();
        const baseVerify = baseRes.status === 0
          ? verifyQrSvg(baseSvgHost, BASELINE_QR_URL, { isFile: true, containRoot: sandboxHostDir })
          : { ok: false, verdict: 'baseline_exec_failed', reason: (baseRes.stderr || baseRes.stdout).trim() };
        if (!baselineSummary && baseVerify.ok) {
          baselineSummary = {
            scenario: 'qr-code',
            url: BASELINE_QR_URL,
            verdict: baseVerify.verdict,
            latency_ms: baseRes.durationMs,
            cost_usd: 0,
            sha256: baseVerify.sha256,
          };
        }

        // 5. Optional --live trials
        if (opts.mode === 'offline') {
          const uninst = await runTrustedUninstall();
          const rowPass = discoveryOk && baseVerify.ok && uninst.ok;
          if (!rowPass) anyFail = true;
          rows.push({
            harness,
            cli_version: cliVersion,
            host: hostLabel,
            backend: 'offline',
            model_observed: null,
            trust_mode: 'offline',
            commit,
            date: dateStr,
            tier: 'offline',
            scenario: 'qr-code',
            status: rowPass ? 'pass' : 'fail',
            catalog_checked: installedCount,
            catalog_total: catalogTotal,
            install_ok: true,
            offline_discovery_ok: discoveryOk,
            uninstall_ok: uninst.ok,
            trials_passed: 0,
            trials_total: 0,
            pass_pow_k: null,
            skill_loaded_from: null,
            artifact_verdict: baseVerify.verdict,
            terminal_status: 'offline_ok',
            latency_ms: baseRes.durationMs,
            tokens: null,
            cost_status: 'zero',
            cost_usd: 0,
            baseline_ms: baseRes.durationMs,
            baseline_cost_usd: 0,
            baseline_sha256: baseVerify.sha256 ?? null,
            notes: uninst.ok ? (discoveryNote || 'clean uninstall verified') : `uninstall issues: ${uninst.issues.join('; ')}`,
          });
          continue;
        }

        // Stop before any paid live trials when the required zero-model baseline failed
        if (!baseVerify.ok) {
          const uninst = await runTrustedUninstall();
          throw new HarnessProofError(
            'HP_VERIFIER_FAILED',
            `Refusing paid live trials for ${harness}: required zero-model baseline failed (${baseVerify.verdict}).`,
            {
              harness,
              stage: 'verify',
              expected: 'zero-model qr.mjs baseline grid_exact',
              observed: baseVerify.reason || baseVerify.verdict,
              fix: 'Verify the installed skill set includes qr-code and run --offline first.',
              side_effects: uninst.ok ? 'sandbox uninstalled cleanly' : `uninstall issues: ${uninst.issues.join('; ')}`,
              spend,
            },
          );
        }

        // --live mode for this harness
        const resolvedGrokBackend = harness === 'grok'
          ? (opts.grokBackend || (env.XAI_API_KEY ? 'native' : (env.OPENROUTER_API_KEY ? 'openrouter' : 'native')))
          : null;

        const probeInv = buildLiveInvocation(harness, {
          prompt: 'probe',
          workDir: sandboxEffectiveRoot,
          grokBackend: resolvedGrokBackend || 'native',
          grokOpenRouterModel: opts.grokOpenRouterModel,
          codexHookTrust: opts.codexHookTrust,
          hermesMode: opts.hermesMode,
          model: opts.models[harness] || null,
        });

        // Fail fast before any paid Hermes trial if the requested model has no canonical pricing entry.
        if (harness === 'hermes' && !opts.hardCap && !canonicalLookup(probeInv.requestedModel)) {
          await runTrustedUninstall();
          throw new HarnessProofError(
            'HP_UNKNOWN_MODEL_PRICING',
            `Refusing live Hermes run: model "${probeInv.requestedModel}" is missing from canonical pricing.`,
            {
              harness,
              stage: 'budget',
              expected: 'a model ID present in packages/core/src/util/model-pricing.ts',
              observed: probeInv.requestedModel,
              fix: 'Pass --model hermes=<canonical-model-id> (for example anthropic:claude-opus-5-5)',
              spend,
            },
          );
        }

        // --hard-cap skips legs without native dollar caps (still fails if offline checks failed!)
        if (opts.hardCap && !probeInv.supportsHardBudgetCap) {
          const uninst = await runTrustedUninstall();
          const offlineOk = discoveryOk && baseVerify.ok && uninst.ok;
          if (!offlineOk) anyFail = true;
          else anyPartial = true;
          rows.push({
            harness,
            cli_version: cliVersion,
            host: hostLabel,
            backend: 'offline_only',
            model_observed: null,
            trust_mode: probeInv.trustMode,
            commit,
            date: dateStr,
            tier: 'live',
            scenario: opts.scenarios.join(','),
            status: offlineOk ? 'offline_only' : 'fail',
            catalog_checked: installedCount,
            catalog_total: catalogTotal,
            install_ok: true,
            offline_discovery_ok: discoveryOk,
            uninstall_ok: uninst.ok,
            trials_passed: 0,
            trials_total: 0,
            pass_pow_k: false,
            skill_loaded_from: null,
            artifact_verdict: baseVerify.verdict,
            terminal_status: 'skipped_hard_cap',
            latency_ms: baseRes.durationMs,
            tokens: null,
            cost_status: 'zero',
            cost_usd: 0,
            baseline_ms: baseRes.durationMs,
            baseline_cost_usd: 0,
            baseline_sha256: baseVerify.sha256 ?? null,
            notes: offlineOk
              ? 'Skipped live turn under --hard-cap (no native dollar budget cap; offline checks passed)'
              : `Offline check failed under --hard-cap (${discoveryNote || uninst.issues.join('; ') || baseVerify.verdict})`,
          });
          continue;
        }

        const authKeyVal = env[probeInv.authEnvVar];
        if (!authKeyVal) {
          stderr.write(formatErrorEnvelope(new HarnessProofError(
            'HP_LIVE_SKIPPED',
            `Skipping live run for ${harness}: ${probeInv.authEnvVar} is unset.`,
            {
              harness,
              stage: 'live',
              expected: `${probeInv.authEnvVar} configured in environment`,
              observed: `${probeInv.authEnvVar} unset`,
              fix: `Export ${probeInv.authEnvVar} and re-run --live, or pass --allow-partial to accept offline_only rows.`,
              spend,
            },
          ), { json: opts.json }) + '\n');
          const uninst = await runTrustedUninstall();
          const offlineOk = discoveryOk && baseVerify.ok && uninst.ok;
          if (!offlineOk) anyFail = true;
          else anyPartial = true;
          rows.push({
            harness,
            cli_version: cliVersion,
            host: hostLabel,
            backend: 'offline_only',
            model_observed: null,
            trust_mode: probeInv.trustMode,
            commit,
            date: dateStr,
            tier: 'live',
            scenario: opts.scenarios.join(','),
            status: offlineOk ? 'offline_only' : 'fail',
            catalog_checked: installedCount,
            catalog_total: catalogTotal,
            install_ok: true,
            offline_discovery_ok: discoveryOk,
            uninstall_ok: uninst.ok,
            trials_passed: 0,
            trials_total: 0,
            pass_pow_k: false,
            skill_loaded_from: null,
            artifact_verdict: baseVerify.verdict,
            terminal_status: 'offline_only',
            latency_ms: baseRes.durationMs,
            tokens: null,
            cost_status: 'zero',
            cost_usd: 0,
            baseline_ms: baseRes.durationMs,
            baseline_cost_usd: 0,
            baseline_sha256: baseVerify.sha256 ?? null,
            notes: offlineOk
              ? `HP_LIVE_SKIPPED: ${probeInv.authEnvVar} unset (offline checks passed)`
              : `HP_LIVE_SKIPPED: ${probeInv.authEnvVar} unset; offline checks FAILED (${discoveryNote || uninst.issues.join('; ') || baseVerify.verdict})`,
          });
          continue;
        }

        candidateSecretEnvNames.add(probeInv.authEnvVar);

        // Prepare OpenRouter config for Grok (preserving [plugins] enabled!)
        if (harness === 'grok' && resolvedGrokBackend === 'openrouter') {
          const grokCfgPath = path.join(sandboxHostDir, '.grok', 'config.toml');
          const existing = safeReadContainedText(sandboxHostDir, path.join('.grok', 'config.toml')) || '';
          const updated = upsertGrokOpenRouterConfig(existing, {
            modelName: opts.models.grok || opts.grokOpenRouterModel,
            profile: 'or-grok',
          });
          fs.writeFileSync(grokCfgPath, updated, 'utf8');
        }

        // Run each scenario for --trials iterations
        for (const scenarioId of opts.scenarios) {
          checkCancelled();
          const scenario = SCENARIOS[scenarioId];
          let trialsPassed = 0;
          let trialsAttempted = 0;
          let lastArtifactVerdict = 'not_run';
          let lastTerminalStatus = 'not_run';
          let lastSkillLoadedFrom = null;
          let observedModel = null;
          let totalLatency = 0;
          const aggTokens = { input: 0, cached_input: 0, output: 0 };
          let scenarioActualUsd = 0;
          let scenarioEstUsd = 0;
          let scenarioCostStatus = 'unknown';
          const notesList = [];

          const pushScenarioRow = ({ forcedStatus = null, forcedTerminal = null } = {}) => {
            const passPowK = !forcedStatus && trialsAttempted === opts.trials && trialsPassed === opts.trials;
            const rowPass = !forcedStatus && discoveryOk && baseVerify.ok && passPowK;
            if (!rowPass) anyFail = true;
            rows.push({
              harness,
              cli_version: cliVersion,
              host: hostLabel,
              backend: probeInv.backend,
              model_observed: (harness === 'grok' && resolvedGrokBackend === 'openrouter' && observedModel === 'or-grok')
                ? `${probeInv.requestedModel} (via or-grok)`
                : (observedModel || probeInv.requestedModel),
              trust_mode: probeInv.trustMode,
              commit,
              date: dateStr,
              tier: 'live',
              scenario: scenarioId,
              status: forcedStatus || (rowPass ? 'pass' : 'fail'),
              catalog_checked: installedCount,
              catalog_total: catalogTotal,
              install_ok: true,
              offline_discovery_ok: discoveryOk,
              uninstall_ok: null,
              trials_passed: trialsPassed,
              trials_total: opts.trials,
              pass_pow_k: passPowK,
              skill_loaded_from: lastSkillLoadedFrom,
              artifact_verdict: lastArtifactVerdict,
              terminal_status: forcedTerminal || lastTerminalStatus,
              latency_ms: Math.round(totalLatency / Math.max(1, trialsAttempted)),
              tokens: aggTokens,
              cost_status: (scenarioActualUsd > 0 && scenarioEstUsd > 0) ? 'estimated' : scenarioCostStatus,
              cost_usd: (scenarioActualUsd > 0 || scenarioEstUsd > 0)
                ? Number((scenarioActualUsd + scenarioEstUsd).toFixed(6))
                : null,
              baseline_ms: baseRes.durationMs,
              baseline_cost_usd: 0,
              baseline_sha256: baseVerify.sha256 ?? null,
              notes: notesList.join('; ') || discoveryNote || null,
            });
          };

          for (let t = 1; t <= opts.trials; t++) {
            if (cancelledSignal) {
              if (trialsAttempted > 0) pushScenarioRow({ forcedStatus: 'fail', forcedTerminal: 'interrupted' });
              checkCancelled();
            }
            const remaining = opts.maxBudgetUsd - (spend.actual_usd + spend.estimated_usd + budgetReservedUsd);
            if (remaining < 0.01) {
              notesList.push(`stopped before t${t}: budget cap $${opts.maxBudgetUsd.toFixed(2)} reached`);
              pushScenarioRow({ forcedStatus: 'fail', forcedTerminal: 'budget_exceeded' });
              throw new HarnessProofError(
                'HP_BUDGET_EXCEEDED',
                `Stopping before ${harness}/${scenarioId} trial ${t}: --max-budget-usd ($${opts.maxBudgetUsd.toFixed(2)}) exhausted.`,
                {
                  harness,
                  stage: 'budget',
                  expected: 'remaining budget >= $0.01',
                  observed: `actual=$${spend.actual_usd.toFixed(4)} estimated=$${spend.estimated_usd.toFixed(4)} unknown_legs=${spend.unknown_usd}`,
                  fix: `Raise --max-budget-usd or reduce --trials. Partial diagnostics preserved in ${rawDir}; re-render with: node tools/harness-proof/render.mjs --from ${rawDir}`,
                  side_effects: `Preserved completed trials and raw logs in ${rawDir} (mode 0700).`,
                  spend,
                },
              );
            }

            // Strict ceiling: never round UP above remaining budget
            const trialCap = Math.min(1.0, Math.max(0.01, Math.floor(remaining * 100) / 100));
            // Retain the FULL authorized dollar cap for native-capped legs (Claude)
            // so even a timeout after billing cannot undercount remaining budget.
            const trialReserve = probeInv.supportsHardBudgetCap
              ? trialCap
              : Math.min(remaining, ESTIMATED_TURN_RESERVE_USD);
            budgetReservedUsd += trialReserve;

            // Fresh initially empty per-trial work directory (Round-2 Guardrail #5).
            // Verify zero symlinks under trials/ BEFORE any host mkdir/chmod/chown
            // so a prior approval-bypassing container turn cannot redirect chmod/chown outside sandbox!
            const trialSlug = `${harness}-${scenarioId}-t${t}`;
            const trialsRootRel = 'trials';
            const trialParentRel = path.join(trialsRootRel, trialSlug);
            const trialWorkRel = path.join(trialParentRel, 'work');
            let trialParentHost;
            let trialWorkHost;
            try {
              const trialsChk = assertContainedNoSymlinks(sandboxHostDir, trialsRootRel);
              if (!trialsChk.exists || !fs.lstatSync(trialsChk.path).isDirectory()) {
                throw new HarnessProofError('HP_INTERNAL', 'Sandbox trials/ root is missing or not a directory.', { harness, spend });
              }
              const parentChk = assertContainedNoSymlinks(sandboxHostDir, trialParentRel);
              if (parentChk.exists) {
                throw new HarnessProofError('HP_INTERNAL', `Trial directory ${trialParentRel} already exists before launch (possible tampering).`, { harness, spend });
              }
              trialParentHost = parentChk.path;
              fs.mkdirSync(trialParentHost, { mode: 0o700 });
              fs.chmodSync(trialParentHost, 0o700);
              if (chownRunner) { try { fs.chownSync(trialParentHost, 10001, 10001); } catch {} }

              const workChk = assertContainedNoSymlinks(sandboxHostDir, trialWorkRel);
              if (workChk.exists) {
                throw new HarnessProofError('HP_INTERNAL', `Trial work directory ${trialWorkRel} already exists before launch.`, { harness, spend });
              }
              trialWorkHost = workChk.path;
              fs.mkdirSync(trialWorkHost, { mode: 0o700 });
              fs.chmodSync(trialWorkHost, 0o700);
              if (chownRunner) { try { fs.chownSync(trialWorkHost, 10001, 10001); } catch {} }
            } catch (dirErr) {
              budgetReservedUsd = Math.max(0, budgetReservedUsd - trialReserve);
              if (trialsAttempted > 0) pushScenarioRow({ forcedStatus: 'fail', forcedTerminal: 'internal_error' });
              throw dirErr;
            }
            if (fs.readdirSync(trialWorkHost).length !== 0) {
              budgetReservedUsd = Math.max(0, budgetReservedUsd - trialReserve);
              if (trialsAttempted > 0) pushScenarioRow({ forcedStatus: 'fail', forcedTerminal: 'internal_error' });
              throw new HarnessProofError('HP_INTERNAL', `Trial directory ${trialWorkHost} was not initially empty.`, { harness, spend });
            }

            const trialWorkEffective = useDocker ? `/proof-home/trials/${trialSlug}/work` : trialWorkHost;
            const inv = buildLiveInvocation(harness, {
              prompt: scenario.promptFor(harness),
              workDir: trialWorkEffective,
              maxTurns: opts.maxTurns,
              trialBudgetUsd: trialCap,
              model: opts.models[harness] || null,
              grokBackend: resolvedGrokBackend || 'native',
              grokOpenRouterModel: opts.grokOpenRouterModel,
              codexHookTrust: opts.codexHookTrust,
              hermesMode: opts.hermesMode,
            });

            const preTrialHookSnapshot = (harness === 'codex' || harness === 'hermes') ? snapshotCodexHookLog(sandboxHostDir) : null;
            const turnStartedAtMs = Date.now();
            let liveRes;
            const singleSecretEnv = { [inv.authEnvVar]: authKeyVal };

            try {
              if (useDocker) {
                // CRITICAL Round-2 Guardrail #5: repoRoot MUST be null here so the
                // live approval-bypassing container CANNOT access the repo checkout!
                if (inv.authSteps.length > 0) {
                  const authStep = inv.authSteps[0];
                  const safeShellScript = [
                    'cleanup() { rm -f /proof-home/.codex/auth.json /proof-home/.grok/auth.json /proof-home/.config/muse/auth.json /proof-home/.claude/.credentials.json /proof-home/.hermes/.env /proof-home/.hermes/auth.json; }',
                    'trap cleanup EXIT',
                    `printf '%s' "$${authStep.stdinEnvVar}" | ${authStep.cmd} ${authStep.args.map(shellEscape).join(' ')} >/dev/null || exit 1`,
                    `${inv.cmd} ${inv.args.map(shellEscape).join(' ')}`,
                  ].join('\n');
                  liveRes = await runDockerStep({
                    dockerBin: dockerInfo.dockerBin,
                    image: opts.dockerImage,
                    containerName: `gskills-hp-${runId}-${trialSlug}`,
                    sandboxHostDir,
                    repoRoot: null,
                    workdir: trialWorkEffective,
                    command: ['bash', '-c', safeShellScript],
                    extraEnv: singleSecretEnv,
                    timeoutMs: opts.timeoutSec * 1000,
                    callerEnv: env,
                    cancelHooks: activeCancelHooks,
                  });
                } else {
                  liveRes = await runDockerStep({
                    dockerBin: dockerInfo.dockerBin,
                    image: opts.dockerImage,
                    containerName: `gskills-hp-${runId}-${trialSlug}`,
                    sandboxHostDir,
                    repoRoot: null,
                    workdir: trialWorkEffective,
                    command: [inv.cmd, ...inv.args],
                    extraEnv: singleSecretEnv,
                    timeoutMs: opts.timeoutSec * 1000,
                    callerEnv: env,
                    cancelHooks: activeCancelHooks,
                  });
                }
              } else {
                const childEnv = buildSandboxEnv(sandboxHostDir, {
                  basePath: env.PATH || '',
                  extraEnv: singleSecretEnv,
                });
                for (const authStep of inv.authSteps) {
                  const ar = await runProcessWithTimeout(authStep.cmd, authStep.args, {
                    cwd: trialWorkHost,
                    env: childEnv,
                    stdinText: authKeyVal,
                    timeoutMs: 30_000,
                    cancelHooks: activeCancelHooks,
                  });
                  if (ar.status !== 0) {
                    if (trialsAttempted > 0) pushScenarioRow({ forcedStatus: 'fail', forcedTerminal: 'auth_failed' });
                    throw new HarnessProofError('HP_AUTH_FAILED', `Auth step ${authStep.cmd} failed for ${harness}.`, { harness, spend });
                  }
                }
                liveRes = await runProcessWithTimeout(inv.cmd, inv.args, {
                  cwd: trialWorkHost,
                  env: childEnv,
                  timeoutMs: opts.timeoutSec * 1000,
                  cancelHooks: activeCancelHooks,
                });
              }
            } finally {
              budgetReservedUsd = Math.max(0, budgetReservedUsd - trialReserve);
              scrubTransientAuth(sandboxHostDir);
            }

            trialsAttempted += 1;

            // Persist raw logs in private 0700 rawDir (never into --out!)
            const stdoutLogRel = path.join('logs', `${trialSlug}.stdout.jsonl`);
            const stderrLogRel = path.join('logs', `${trialSlug}.stderr.log`);
            fs.writeFileSync(path.join(rawDir, stdoutLogRel), liveRes.stdout || '', 'utf8');
            fs.writeFileSync(path.join(rawDir, stderrLogRel), liveRes.stderr || '', 'utf8');

            let hookLogText = '';
            let hookLogRel = null;
            if (harness === 'codex' || harness === 'hermes') {
              hookLogText = readLatestCodexHookLog(sandboxHostDir, { notBeforeMs: turnStartedAtMs, afterSnapshot: preTrialHookSnapshot });
              if (hookLogText) {
                hookLogRel = path.join('logs', `${trialSlug}.hook.jsonl`);
                fs.writeFileSync(path.join(rawDir, hookLogRel), hookLogText, 'utf8');
              }
            }

            rawTrialsMeta.push({
              harness,
              scenario: scenarioId,
              trial: t,
              exit_code: liveRes.status,
              expected_skill: scenario.expectedSkill,
              stdout_log: stdoutLogRel,
              stderr_log: stderrLogRel,
              hook_log: hookLogRel,
            });

            // Parse event stream even on timeout/overflow so partial token usage is accounted
            const baseParsed = parseHarnessEvents(harness, liveRes.stdout, {
              exitCode: liveRes.status,
              expectedSkill: scenario.expectedSkill,
              timedOut: liveRes.timedOut,
              hookLogText,
            });
            const parsed = liveRes.timedOut
              ? { ...baseParsed, ok: false, terminalOk: false, terminalStatus: harness === 'hermes' ? 'timeout_incomplete' : 'timeout' }
              : liveRes.outputOverflow
                ? { ...baseParsed, ok: false, terminalOk: false, terminalStatus: 'output_overflow' }
                : liveRes.cancelled
                  ? { ...baseParsed, ok: false, terminalOk: false, terminalStatus: 'interrupted' }
                  : baseParsed;

            if (parsed.modelObserved) observedModel = parsed.modelObserved;
            totalLatency += liveRes.durationMs;
            if (parsed.tokens) {
              const tIn = Number(parsed.tokens.input ?? 0);
              const tCached = Number(parsed.tokens.cached_input ?? 0);
              const tOut = Number(parsed.tokens.output ?? 0);
              if (Number.isFinite(tIn) && tIn >= 0) aggTokens.input += tIn;
              if (Number.isFinite(tCached) && tCached >= 0) aggTokens.cached_input += tCached;
              if (Number.isFinite(tOut) && tOut >= 0) aggTokens.output += tOut;
            }

            // Conservative budget accounting:
            // - Interrupted/timed-out/overflowed turns ALWAYS take the penalty branch even if
            //   a partial intermediate cost_usd was emitted before termination.
            // - Native dollar-capped legs (Claude): charge at least full authorized trialCap.
            // - Uncapped legs (Codex, Grok, Muse): any timeout, overflow, cancellation, or
            //   unparseable token usage consumes the remaining budget so no further paid trial runs.
            const isIncompleteTurn = liveRes.timedOut || liveRes.outputOverflow || liveRes.cancelled || !parsed.terminalOk || parsed.spendUnknown === true;
            const pricingModelId = parsed.modelObserved || inv.requestedModel;
            const reportedActualUsd = parsed.costStatus === 'actual' && Number.isFinite(parsed.costUsd) && parsed.costUsd >= 0
              ? parsed.costUsd
              : null;
            if (!isIncompleteTurn && reportedActualUsd !== null) {
              spend.actual_usd += reportedActualUsd;
              scenarioActualUsd += reportedActualUsd;
              if (scenarioCostStatus === 'unknown') scenarioCostStatus = 'actual';
            } else {
              const estOpts = { requestUsages: parsed.requestUsages, requestUsageIncomplete: parsed.requestUsageIncomplete, numTurns: parsed.numTurns };
              const estDetail = harness === 'hermes' ? estimateModelUsd(pricingModelId, parsed.tokens, estOpts) : null;
              const est = estDetail ? (estDetail.ok ? estDetail.usd : null) : estimateUsd(harness, parsed.tokens, pricingModelId, estOpts);
              const isUnmeasured = isIncompleteTurn || est === null;
              if (harness === 'hermes' && !isIncompleteTurn && est === null) {
                notesList.push(`t${t}: ${estDetail?.code || 'HP_UNKNOWN_MODEL_PRICING'} (${pricingModelId || 'unknown'})`);
              }
              if (!isUnmeasured) {
                spend.estimated_usd += est;
                scenarioEstUsd += est;
                scenarioCostStatus = 'estimated';
              } else {
                spend.unknown_usd += 1;
                const partialCost = Math.max(reportedActualUsd ?? 0, est ?? 0);
                const penalty = probeInv.supportsHardBudgetCap
                  ? Math.max(partialCost, trialCap)
                  : Math.max(partialCost, remaining);
                spend.estimated_usd += penalty;
                scenarioEstUsd += penalty;
                scenarioCostStatus = 'estimated';
              }
            }

            if (cancelledSignal) {
              notesList.push(`t${t}: interrupted (${cancelledSignal})`);
              pushScenarioRow({ forcedStatus: 'fail', forcedTerminal: 'interrupted' });
              checkCancelled();
            }

            // Verify scenario artifact & unforced activation anchored at immutable sandboxHostDir
            // so even a mid-turn replacement of trials/<slug>/work with a symlink is refused.
            let artifactRes;
            if (scenarioId === 'qr-code') {
              artifactRes = verifyQrSvg(path.join(trialWorkHost, 'proof.svg'), scenario.expectedUrlFor(harness), {
                isFile: true,
                notBeforeMs: turnStartedAtMs,
                containRoot: sandboxHostDir,
              });
            } else if (scenarioId === 'automate-workflow') {
              artifactRes = verifyAutomateWorkflow(trialWorkHost, opts.repoRoot, {
                notBeforeMs: turnStartedAtMs,
                containRoot: sandboxHostDir,
              });
            } else if (scenarioId === 'gbrain-personal-agent') {
              artifactRes = verifyGbrainPersonalAgent(path.join(trialWorkHost, 'brief.md'), {
                skillInvocations: parsed.skillInvocations,
                brainQueries: parsed.brainQueries ?? [],
                brainQueryOutputs: parsed.brainQueryOutputs ?? [],
                requiredTerms: GBRAIN_PROOF_SEED.requiredTerms,
                notBeforeMs: turnStartedAtMs,
                containRoot: sandboxHostDir,
              });
            } else {
              artifactRes = verifyNegativeControl(path.join(trialWorkHost, 'haiku.txt'), {
                skillInvocations: parsed.skillInvocations,
                notBeforeMs: turnStartedAtMs,
                containRoot: sandboxHostDir,
              });
            }

            const requireCodexHook = harness === 'codex' && opts.codexHookTrust === 'bypass' && Boolean(scenario.expectedSkill);
            const hookOk = !requireCodexHook || parsed.hookDelivered === true;
            const activationOk = scenario.expectedSkill ? (parsed.expectedLoaded && hookOk) : parsed.skillInvocations.length === 0;
            const trialOk = parsed.terminalOk && activationOk && artifactRes.ok;
            if (trialOk) trialsPassed += 1;

            lastTerminalStatus = parsed.terminalStatus;
            lastArtifactVerdict = artifactRes.verdict;
            if (parsed.skillLoadedFrom) lastSkillLoadedFrom = parsed.skillLoadedFrom;
            if (!trialOk) {
              const reason = !parsed.terminalOk
                ? `terminal=${parsed.terminalStatus}`
                : (!hookOk
                  ? 'codex UserPromptSubmit hook did not deliver during trial'
                  : (!activationOk ? `expected_skill=${scenario.expectedSkill || 'none'} got=[${parsed.skillInvocations.join(',')}]` : artifactRes.reason));
              notesList.push(`t${t}: ${reason}`);
            }
          }

          pushScenarioRow();
        }

        // Clean uninstall check via trusted read-only repo binary (never agent-writable copy)
        const uninst = await runTrustedUninstall();
        for (const row of rows) {
          if (row.harness === harness && row.uninstall_ok === null) {
            row.uninstall_ok = uninst.ok;
            if (!uninst.ok) {
              row.status = 'fail';
              row.notes = [row.notes, `uninstall issues: ${uninst.issues.join('; ')}`].filter(Boolean).join('; ');
              anyFail = true;
            }
          }
        }
      } finally {
        const scrubRes = scrubTransientAuth(sandboxHostDir);
        if (opts.keepSandbox) {
          if (scrubRes.ok) {
            stderr.write(`harness-proof: --keep-sandbox retained ${sandboxHostDir} (transient auth files scrubbed).\n`);
          } else {
            stderr.write(`harness-proof: WARNING --keep-sandbox retained ${sandboxHostDir}; refused symlink scrub on: ${scrubRes.refused.map((r) => r.rel).join(', ')}.\n`);
          }
        } else {
          if (useDocker) {
            await runDockerStep({
              dockerBin: dockerInfo.dockerBin,
              image: opts.dockerImage,
              containerName: `gskills-hp-${runId}-${harness}-rm`,
              sandboxHostDir,
              command: ['bash', '-c', 'rm -rf /proof-home/* /proof-home/.[!.]* /proof-home/..?* 2>/dev/null || true'],
              timeoutMs: 30_000,
              callerEnv: env,
            });
          }
          try { fs.rmSync(sandboxHostDir, { recursive: true, force: true }); } catch {}
        }
      }
    }

    // Persist raw checkpoint and atomically redact/validate all traces + outputs before writing outDir
    const { rawReceipt, populatedSecrets } = writeRawCheckpoint();
    const rendered = writeProofOutputs(outDir, rawReceipt, {
      htmlPath: opts.htmlPath,
      secrets: populatedSecrets,
      pathReplacements,
      rawDir,
      rawLogsDir,
    });

    if (!opts.keepRaw) {
      try { fs.rmSync(rawDir, { recursive: true, force: true }); } catch {}
    }

    const exitCode = anyFail
      ? EXITS.fail
      : (anyPartial && !opts.allowPartial ? EXITS.partial : EXITS.ok);

    return {
      ok: exitCode === EXITS.ok,
      exitCode,
      outDir,
      rawDir: opts.keepRaw ? rawDir : null,
      receiptPath: rendered.receiptPath,
      matrixPath: rendered.matrixPath,
      htmlPath: rendered.htmlPath,
      receipt: rendered.receipt,
    };
  } catch (err) {
    // Checkpoint completed trials & raw logs on mid-run aborts (budget stop,
    // SIGINT/SIGTERM, auth failure) so paid work is never lost and render.mjs --from works.
    if (rows.length > 0 || rawTrialsMeta.length > 0) {
      try {
        const { rawReceipt, populatedSecrets } = writeRawCheckpoint();
        try {
          writeProofOutputs(outDir, rawReceipt, {
            htmlPath: opts.htmlPath,
            secrets: populatedSecrets,
            pathReplacements,
            rawDir,
            rawLogsDir,
          });
        } catch {
          // If redaction itself refused, rawDir remains preserved at 0700
        }
        if (err instanceof HarnessProofError && !err.side_effects.includes(rawDir)) {
          err.side_effects = `Preserved partial receipt & raw logs in ${rawDir} (mode 0700); exported partial receipt to ${outDir}.`;
          if (!err.fix.includes('--from')) {
            err.fix = (err.fix ? err.fix + ' ' : '') + `Re-render without re-billing: node tools/harness-proof/render.mjs --from ${rawDir}`;
          }
        }
      } catch {}
    } else {
      cleanupEarly();
    }
    throw err;
  } finally {
    process.removeListener('SIGINT', handleSignal);
    process.removeListener('SIGTERM', handleSignal);
    process.removeListener('SIGHUP', handleSignal);
    process.removeListener('exit', handleExit);
  }
}

export function formatRunSummary(res) {
  const lines = [
    `Output directory: ${res.outDir}`,
    `Receipt:          ${res.receiptPath}`,
    `Matrix:           ${res.matrixPath}`,
  ];
  if (res.htmlPath) lines.push(`HTML proof card:  ${res.htmlPath}`);
  if (res.rawDir) lines.push(`Raw diagnostics:  ${res.rawDir}`);
  for (const r of res.receipt?.rows ?? []) {
    const trials = r.trials_total ? ` (${r.trials_passed}/${r.trials_total})` : '';
    lines.push(`  [${r.status.toUpperCase()}] ${r.harness} (${r.cli_version}) — ${r.backend} / ${r.artifact_verdict}${trials}`);
  }
  return lines.join('\n') + '\n';
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(HELP_TEXT);
      process.exit(EXITS.ok);
    }
    const res = await runProof(opts);
    if (opts.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    } else {
      process.stdout.write(formatRunSummary(res));
    }
    process.exit(res.exitCode);
  } catch (err) {
    process.stderr.write(formatErrorEnvelope(err, { json: Boolean(opts?.json) }) + '\n');
    process.exit(err instanceof HarnessProofError ? err.exitCode : EXITS.fail);
  }
}
