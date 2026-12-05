import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { EffectiveCodexHook, HostRuntimeData } from '../host.js';
import { validateCodexHooks } from './codex-schema.js';
import { tokenize } from './hook-toml.js';

export function codexTrustPrefix(p: string, env: NodeJS.ProcessEnv = process.env) {
  return env.CODEX_HOME ? join(realpathSync(dirname(p)), basename(p)) : resolve(p);
}

function decode(value: string): unknown {
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

async function boundedText(p: string) {
  if ((await stat(p)).size > 1024 * 1024) throw new Error('Hook configuration is too large.');
  return readFile(p, 'utf8');
}

export async function codexInventory(
  runtime: HostRuntimeData,
  event: 'SessionStart' | 'UserPromptSubmit',
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<EffectiveCodexHook[]> {
  const approvals = new Map<string, Map<string, unknown>>();
  const projectDecisions = new Map<string, boolean>();
  const ancestry: string[] = [];
  for (let cur = resolve(cwd); ; cur = dirname(cur)) {
    ancestry.unshift(cur);
    if (
      dirname(cur) === cur ||
      (await stat(join(cur, '.git')).then(
        () => true,
        () => false,
      ))
    )
      break;
  }
  try {
    let table: string[] = [];
    for (const st of tokenize(await boundedText(runtime.paths.codexConfigFile))) {
      if (st.type === 'header') {
        table = st.array ? [] : st.path;
        continue;
      }
      const keys = [...table, ...st.key];
      if (keys.length === 4 && keys[0] === 'hooks' && keys[1] === 'state') {
        const row = approvals.get(keys[2]) ?? new Map();
        row.set(keys[3], decode(st.value));
        approvals.set(keys[2], row);
      }
      if (keys.length === 3 && keys[0] === 'projects' && keys[2] === 'trust_level')
        projectDecisions.set(resolve(keys[1]), decode(st.value) === 'trusted');
    }
  } catch {
    approvals.clear();
    projectDecisions.clear();
  }
  const projectFiles: string[] = [];
  let projectTrusted = false;
  for (const path of ancestry) {
    if (projectDecisions.has(path)) projectTrusted = projectDecisions.get(path)!;
    if (projectTrusted) projectFiles.push(join(path, '.codex', 'hooks.json'));
    else projectFiles.length = 0;
  }
  const out: EffectiveCodexHook[] = [];
  const managed = new Set(runtime.paths.codexManagedHooks ?? []);
  for (const path of new Set([...managed, runtime.paths.codexHooksFile, ...projectFiles])) {
    try {
      const doc = JSON.parse(await boundedText(path));
      validateCodexHooks(doc);
      const groups = doc.hooks?.[event] ?? [];
      for (const [gi, g] of groups.entries())
        for (const [hi, h] of (g.hooks ?? []).entries()) {
          if (h.type !== 'command') continue;
          const command =
            process.platform === 'win32' ? (h.commandWindows ?? h.command_windows ?? h.command) : h.command;
          if (!managed.has(path)) {
            const label = event === 'SessionStart' ? 'session_start' : 'user_prompt_submit';
            const state = approvals.get(codexTrustPrefix(path, env) + ':' + label + ':' + gi + ':' + hi);
            const prior = state?.get('trusted_hash');
            if (typeof prior !== 'string' || state?.get('enabled') === false) continue;
            const handler = {
              ...(h.additionalContextLimit !== undefined && h.additionalContextLimit !== 2500
                ? { additionalContextLimit: h.additionalContextLimit }
                : {}),
              async: h.async ?? false,
              command,
              ...(h.statusMessage !== undefined ? { statusMessage: h.statusMessage } : {}),
              timeout: Math.max(1, h.timeout ?? 600),
              type: 'command',
            };
            const identity = {
              event_name: label,
              hooks: [handler],
              ...(event === 'SessionStart' && g.matcher != null ? { matcher: g.matcher } : {}),
            };
            if (prior !== 'sha256:' + createHash('sha256').update(JSON.stringify(identity)).digest('hex')) continue;
          }
          out.push({ command });
        }
    } catch {
      continue;
    }
  }
  return out;
}
