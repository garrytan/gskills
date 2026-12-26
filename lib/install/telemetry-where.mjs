// Where a machine is, and whether it lasts: the usage counts start by
// themselves only outside Europe, on a machine that isn't rebuilt each time.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Every place that has to be asked first. Europe/* and Arctic/* are never in
// ELSEWHERE; ASK holds the European places filed under other names. Iceland's
// zone can also show up as Africa/Abidjan, which it is a link to.
const ELSEWHERE = /^(Africa|America|Antarctica|Asia|Atlantic|Australia|Indian|Pacific)\/[A-Za-z_/-]+$/;
const ASK = new Set([
  'Atlantic/Reykjavik', 'Africa/Abidjan', 'Atlantic/Canary', 'Atlantic/Madeira', 'Atlantic/Azores', 'Atlantic/Faroe', 'Atlantic/Faeroe', 'Atlantic/Jan_Mayen',
  'Asia/Nicosia', 'Asia/Famagusta', 'Asia/Istanbul', 'Africa/Ceuta',
  'America/Cayenne', 'America/Guadeloupe', 'America/Marigot', 'America/Martinique', 'America/Miquelon', 'America/St_Barthelemy', 'Indian/Mayotte', 'Indian/Reunion',
]);

export const timeZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''; } catch { return ''; } };

// Europe, UTC, no time zone, and anything not known to be somewhere else.
export const asksFirst = (zone = timeZone()) => !ELSEWHERE.test(zone ?? '') || ASK.has(zone);

// The address of a stand-in server on this machine, or null.
export function standInUrl(env) {
  try {
    const u = new URL(env.GSKILLS_TELEMETRY_URL);
    return u.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname) ? u.href : null;
  } catch { return null; }
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
export const inTemp = (dir) => [os.tmpdir(), '/tmp'].some((t) => (real(dir) + path.sep).startsWith(real(t) + path.sep));

const MARKS = [
  'CODESPACES', 'GITPOD_WORKSPACE_ID', 'REMOTE_CONTAINERS', 'DEVCONTAINER', 'KUBERNETES_SERVICE_HOST', 'container', 'CLAUDE_CODE_REMOTE', 'CLOUD_SHELL', 'DEVSHELL_PROJECT_ID', 'AWS_EXECUTION_ENV',
  'REPL_ID', 'REPLIT_DEV_DOMAIN', 'CODER_WORKSPACE_ID', 'CODER_WORKSPACE_NAME', 'DAYTONA_SANDBOX_ID', 'DAYTONA_WS_ID', 'E2B_SANDBOX', 'E2B_SANDBOX_ID', 'MODAL_TASK_ID', 'MODAL_SANDBOX_ID',
  'FLY_MACHINE_ID', 'VERCEL', 'RENDER', 'RAILWAY_ENVIRONMENT', 'DYNO', 'COLAB_RELEASE_TAG', 'KAGGLE_KERNEL_RUN_TYPE',
];

// A container, a cloud agent's machine, or a home in a temporary folder: there
// somebody who has used gskills for a year looks new every time.
export function shortLived(paths, env) {
  // Tests run in containers and temporary folders too. They name their own root,
  // which counts only together with a stand-in server.
  const testRoot = standInUrl(env) ? env.GSKILLS_TELEMETRY_TEST_ROOT : null;
  const root = testRoot || '/';
  if (!testRoot && (inTemp(paths.gskills) || fs.existsSync(path.join(paths.home, '.capy')))) return true;
  if (MARKS.some((k) => env[k]) || Object.keys(env).some((k) => /^(CAPY|E2B|DAYTONA|CODER|GITPOD|MODAL|SPRITE)_/.test(k) && env[k])) return true;
  if (['.dockerenv', 'run/.containerenv', '.e2b', 'workspaces/.codespaces'].some((f) => fs.existsSync(path.join(root, f)))) return true;
  const text = (f) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } };
  if (/docker|containerd|kubepods|lxc|libpod/.test(text('proc/1/cgroup') + text('proc/self/cgroup'))) return true;
  return text('proc/mounts').split('\n').some((line) => { const [, at, type] = line.split(' '); return at === '/' && ['overlay', 'overlayfs', '9p', 'virtiofs', 'tmpfs', 'ramfs'].includes(type); });
}
