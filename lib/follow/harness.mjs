// The environment markers agent harnesses set in the commands they run, so
// gskills can tell it is inside one and ask for a person's yes elsewhere. Each
// entry names the variable and where the harness documents it. A harness that
// sets none of these is not detected; the yes still needs a terminal.
export const HARNESS_MARKERS = [
  { harness: 'Claude Code', env: 'CLAUDECODE', source: 'https://code.claude.com/docs/en/env-vars (CLAUDECODE is set to 1 in the commands Claude Code runs)' },
  { harness: 'Codex', env: 'CODEX_SANDBOX', source: 'https://github.com/openai/codex/blob/main/codex-rs/core/src/spawn.rs (CODEX_SANDBOX_ENV_VAR, set for sandboxed commands)' },
  { harness: 'Codex', env: 'CODEX_SANDBOX_NETWORK_DISABLED', source: 'https://github.com/openai/codex/blob/main/codex-rs/core/src/spawn.rs (set when a command runs without network)' },
  { harness: 'Gemini CLI', env: 'GEMINI_CLI', source: 'https://geminicli.com/docs/tools/shell/ (GEMINI_CLI=1 in the commands it runs)' },
  { harness: 'Cursor', env: 'CURSOR_AGENT', source: 'https://cursor.com/docs/agent/tools/terminal (CURSOR_AGENT in the agent\'s terminal)' },
  { harness: 'Grok Build', env: 'GROK_HOOK_EVENT', source: 'Grok Build hooks reference (docs/10-hooks.md; GROK_HOOK_EVENT is set when Grok runs a hook command)' },
  { harness: 'Grok Build', env: 'GROK_SESSION_ID', source: 'Grok Build hooks reference (docs/10-hooks.md; GROK_SESSION_ID identifies the active Grok session in hook environments)' },
  { harness: 'Grok Build', env: 'GROK_WORKSPACE_ROOT', source: 'Grok Build hooks reference (docs/10-hooks.md; GROK_WORKSPACE_ROOT is set in Grok hook environments)' },
  { harness: 'Hermes Agent', env: 'HERMES_AGENT', source: 'Hermes Agent environment marker set in agent shell sessions' },
  { harness: 'Hermes Agent', env: 'HERMES_SESSION_ID', source: 'Hermes Agent session identifier exported in agent and hook environments' },
];

// The first harness whose marker is set, or null.
export function detectHarness(env = process.env) {
  const hit = HARNESS_MARKERS.find((m) => typeof env[m.env] === 'string' && env[m.env] !== '');
  return hit ? { harness: hit.harness, marker: hit.env } : null;
}
