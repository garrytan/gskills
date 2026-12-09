import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants as fsConstants } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

export interface BoundedSubprocessOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly maxOutputBytes?: number;
  readonly input?: string | Buffer;
  /** Optional periodic predicate polled while child runs; returning true immediately kills the process group with quotaExceeded=true. */
  readonly quotaCheck?: () => boolean;
  /** Poll interval in milliseconds for quotaCheck (default 100ms, min 20ms). */
  readonly quotaPollMs?: number;
}

export interface BoundedSubprocessResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly overflow: boolean;
  readonly quotaExceeded: boolean;
  readonly spawnError?: string;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export function runBoundedSubprocess(
  command: string,
  args: readonly string[],
  opts: BoundedSubprocessOptions = {},
): Promise<BoundedSubprocessResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const killGraceMs = opts.killGraceMs ?? 500;
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let overflow = false;
    let quotaExceeded = false;
    let outBytes = 0;
    let errBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let sigkillTimer: ReturnType<typeof setTimeout> | null = null;
    let quotaTimer: ReturnType<typeof setInterval> | null = null;

    const finish = (result: BoundedSubprocessResult) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      if (quotaTimer) clearInterval(quotaTimer);
      resolve(result);
    };

    const useProcessGroup = process.platform !== 'win32';
    let child;
    try {
      child = spawn(command, [...args], {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        shell: false,
        detached: useProcessGroup,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err: unknown) {
      finish({
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        overflow: false,
        quotaExceeded: false,
        spawnError: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const sendSignal = (sig: NodeJS.Signals) => {
      if (useProcessGroup && typeof child.pid === 'number' && child.pid > 0) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {}
      }
      try {
        child.kill(sig);
      } catch {}
    };

    let terminating = false;
    const terminate = () => {
      if (terminating) return;
      terminating = true;
      sendSignal('SIGTERM');
      sigkillTimer = setTimeout(() => {
        sendSignal('SIGKILL');
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        if (!settled) {
          finish({
            code: null,
            signal: 'SIGKILL',
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            timedOut,
            overflow,
            quotaExceeded,
          });
        }
      }, killGraceMs);
      sigkillTimer.unref?.();
    };

    if (timeoutMs > 0) {
      killTimer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      killTimer.unref?.();
    }

    if (typeof opts.quotaCheck === 'function') {
      const pollMs = Math.max(20, opts.quotaPollMs ?? 100);
      const checkQuota = () => {
        if (settled || quotaExceeded) return;
        try {
          if (opts.quotaCheck!()) {
            quotaExceeded = true;
            terminate();
          }
        } catch {
          // ignore transient stat errors during file creation/rename
        }
      };
      quotaTimer = setInterval(checkQuota, pollMs);
      quotaTimer.unref?.();
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (overflow) return;
      if (outBytes + chunk.length > maxOutputBytes) {
        overflow = true;
        terminate();
        return;
      }
      outBytes += chunk.length;
      stdoutChunks.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (overflow) return;
      if (errBytes + chunk.length > maxOutputBytes) {
        overflow = true;
        terminate();
        return;
      }
      errBytes += chunk.length;
      stderrChunks.push(chunk);
    });

    child.on('error', (err) => {
      finish({
        code: null,
        signal: null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        overflow,
        quotaExceeded,
        spawnError: err.message,
      });
    });

    child.on('close', (code, signal) => {
      finish({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        overflow,
        quotaExceeded,
      });
    });

    if (opts.input !== undefined && child.stdin) {
      child.stdin.end(opts.input);
    } else if (child.stdin) {
      child.stdin.end();
    }
  });
}

export function findExecutableOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!name) return null;
  if (isAbsolute(name)) {
    try {
      accessSync(name, fsConstants.X_OK);
      return name;
    } catch {
      return null;
    }
  }
  const pathVal = env.PATH ?? '';
  if (!pathVal) return null;
  const exts =
    process.platform === 'win32'
      ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const dir of pathVal.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      try {
        accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}

export type ToolBackendStatus = 'ok' | 'missing' | 'broken' | 'disabled';

export interface IngestionToolBackend {
  readonly name: string;
  readonly present: boolean;
  readonly runnable: boolean;
  readonly status: ToolBackendStatus;
  readonly path: string | null;
  readonly version: string | null;
  readonly error?: string;
  readonly langs?: readonly string[];
  readonly has_eng?: boolean;
}

export interface IngestionToolsProbe {
  readonly text_ready: boolean;
  readonly ocr_ready: boolean;
  readonly policy_disabled: boolean;
  readonly runnable_backends: readonly string[];
  readonly missing_prerequisites: readonly string[];
  readonly backends: {
    readonly pdftotext: IngestionToolBackend;
    readonly pdfinfo: IngestionToolBackend;
    readonly pdftoppm: IngestionToolBackend;
    readonly tesseract: IngestionToolBackend;
    readonly ocrmypdf: IngestionToolBackend;
  };
  readonly install_hints: {
    readonly darwin: string;
    readonly linux: string;
  };
}

export const INGESTION_INSTALL_HINTS = Object.freeze({
  darwin: 'brew install poppler tesseract ocrmypdf',
  linux: 'sudo apt-get install -y poppler-utils tesseract-ocr tesseract-ocr-eng ocrmypdf',
});

const probeCache = new Map<string, IngestionToolsProbe>();

export function clearCapabilityProbeCache(): void {
  probeCache.clear();
}

function probeSingleBinary(
  name: string,
  versionArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  disabled: boolean,
): IngestionToolBackend {
  if (disabled) {
    return {
      name,
      present: false,
      runnable: false,
      status: 'disabled',
      path: null,
      version: null,
    };
  }
  const binPath = findExecutableOnPath(name, env);
  if (!binPath) {
    return {
      name,
      present: false,
      runnable: false,
      status: 'missing',
      path: null,
      version: null,
    };
  }
  const res = spawnSync(binPath, [...versionArgs], {
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
    shell: false,
  });
  const combined = ((res.stdout || '') + '\n' + (res.stderr || '')).trim();
  const firstLine = combined.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? null;
  if (res.error || res.status !== 0) {
    const errMsg = res.error ? res.error.message : firstLine || `exit ${res.status}`;
    return {
      name,
      present: true,
      runnable: false,
      status: 'broken',
      path: binPath,
      version: firstLine,
      error: errMsg,
    };
  }
  return {
    name,
    present: true,
    runnable: true,
    status: 'ok',
    path: binPath,
    version: firstLine,
  };
}

function probeTesseract(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  disabled: boolean,
): IngestionToolBackend {
  const base = probeSingleBinary('tesseract', ['--version'], env, timeoutMs, disabled);
  if (!base.runnable || !base.path) {
    return { ...base, langs: [], has_eng: false };
  }
  const res = spawnSync(base.path, ['--list-langs'], {
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
    shell: false,
  });
  if (res.error || res.status !== 0) {
    return {
      ...base,
      runnable: false,
      status: 'broken',
      langs: [],
      has_eng: false,
      error: res.error ? res.error.message : (res.stderr || res.stdout || 'failed --list-langs').trim(),
    };
  }
  const lines = ((res.stdout || '') + '\n' + (res.stderr || ''))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.toLowerCase().startsWith('list of available'));
  const langs = [...new Set(lines)];
  const hasEng = langs.includes('eng');
  return {
    ...base,
    runnable: hasEng,
    status: hasEng ? 'ok' : 'broken',
    langs,
    has_eng: hasEng,
    ...(hasEng ? {} : { error: 'tesseract is missing eng language traineddata' }),
  };
}

export interface ProbeIngestionToolsOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly cache?: boolean;
  readonly timeoutMs?: number;
  readonly policyDisabled?: boolean;
}

export function probeIngestionTools(opts: ProbeIngestionToolsOptions = {}): IngestionToolsProbe {
  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? 3000;
  const policyDisabled =
    opts.policyDisabled === true ||
    env.GSKILLS_DISABLE_OCR === '1' ||
    env.GSKILLS_BOOKS_DISABLE_OCR === '1' ||
    env.GSKILLS_OCR_POLICY === 'disabled';
  const textPolicyDisabled = env.GSKILLS_DISABLE_PDF_TOOLS === '1';
  const cacheKey = `${env.PATH ?? ''}|ocr=${policyDisabled ? 1 : 0}|pdf=${textPolicyDisabled ? 1 : 0}`;

  if (opts.cache !== false && probeCache.has(cacheKey)) {
    return probeCache.get(cacheKey)!;
  }

  const pdftotext = probeSingleBinary('pdftotext', ['-v'], env, timeoutMs, textPolicyDisabled);
  const pdfinfo = probeSingleBinary('pdfinfo', ['-v'], env, timeoutMs, textPolicyDisabled);
  const pdftoppm = probeSingleBinary('pdftoppm', ['-v'], env, timeoutMs, textPolicyDisabled);
  const tesseract = probeTesseract(env, timeoutMs, policyDisabled);
  const ocrmypdf = probeSingleBinary('ocrmypdf', ['--version'], env, timeoutMs, policyDisabled);

  const textReady = pdftotext.runnable;
  const ocrReady = !policyDisabled && (ocrmypdf.runnable || (pdftoppm.runnable && tesseract.runnable && tesseract.has_eng === true));

  const runnableBackends: string[] = [];
  if (pdftotext.runnable) runnableBackends.push('pdftotext');
  if (pdfinfo.runnable) runnableBackends.push('pdfinfo');
  if (pdftoppm.runnable) runnableBackends.push('pdftoppm');
  if (tesseract.runnable) runnableBackends.push('tesseract');
  if (ocrmypdf.runnable) runnableBackends.push('ocrmypdf');

  const missing: string[] = [];
  if (!pdftotext.runnable && pdftotext.status !== 'disabled') missing.push('pdftotext');
  if (!pdfinfo.runnable && pdfinfo.status !== 'disabled') missing.push('pdfinfo');
  if (!policyDisabled && !ocrReady) {
    if (!ocrmypdf.runnable) {
      if (!pdftoppm.runnable && pdftoppm.status !== 'disabled') missing.push('pdftoppm');
      if (!tesseract.runnable) {
        missing.push(tesseract.present && !tesseract.has_eng ? 'tesseract-eng' : 'tesseract');
      }
      missing.push('ocrmypdf');
    }
  }

  const result: IngestionToolsProbe = {
    text_ready: textReady,
    ocr_ready: ocrReady,
    policy_disabled: policyDisabled,
    runnable_backends: runnableBackends,
    missing_prerequisites: [...new Set(missing)],
    backends: {
      pdftotext,
      pdfinfo,
      pdftoppm,
      tesseract,
      ocrmypdf,
    },
    install_hints: INGESTION_INSTALL_HINTS,
  };

  if (opts.cache !== false) {
    probeCache.set(cacheKey, result);
  }
  return result;
}
