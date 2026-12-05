const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const events = new Set([
  'PreModelRequest',
  'PostModelRequest',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PreCompact',
  'PostCompact',
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'SubagentStart',
  'SubagentStop',
  'Stop',
  'Interrupt',
]);
const fields: Record<string, string[]> = {
  command: [
    'command',
    'commandWindows',
    'command_windows',
    'timeout',
    'async',
    'statusMessage',
    'additionalContextLimit',
  ],
  mcp_tool: ['server', 'tool', 'input', 'timeout', 'statusMessage'],
  prompt: [],
  agent: [],
};
const allowed = (x: Record<string, unknown>, keys: string[]) => Object.keys(x).every((k) => keys.includes(k));
function tomlValue(v: unknown): boolean {
  if (
    v === null ||
    (typeof v === 'number' && (!Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))))
  )
    return false;
  return Array.isArray(v) ? v.every(tomlValue) : object(v) ? Object.values(v).every(tomlValue) : true;
}
export function validateCodexHooks(doc: unknown): void {
  const bad = () => {
    throw new Error('Invalid Codex hooks.json: leaving both files unchanged.');
  };
  if (
    !object(doc) ||
    !allowed(doc, ['description', 'hooks']) ||
    (doc.description != null && typeof doc.description !== 'string')
  )
    return bad();
  if (doc.hooks === undefined) return;
  if (!object(doc.hooks)) return bad();
  for (const [event, groups] of Object.entries(doc.hooks)) {
    if (!events.has(event) || !Array.isArray(groups)) return bad();
    for (const group of groups) {
      if (
        !object(group) ||
        !allowed(group, ['hooks', 'matcher']) ||
        (group.matcher != null && typeof group.matcher !== 'string')
      )
        return bad();
      if (group.hooks === undefined) continue;
      if (!Array.isArray(group.hooks)) return bad();
      for (const h of group.hooks) {
        if (
          !object(h) ||
          typeof h.type !== 'string' ||
          !Object.hasOwn(fields, h.type) ||
          !allowed(h, ['type', ...fields[h.type]])
        )
          return bad();
        if (
          (h.type === 'command' && typeof h.command !== 'string') ||
          (h.type === 'mcp_tool' &&
            (typeof h.tool !== 'string' ||
              typeof h.server !== 'string' ||
              (h.input !== undefined && (!object(h.input) || !tomlValue(h.input)))))
        )
          return bad();
        if (
          ['timeout', 'additionalContextLimit'].some(
            (k) => h[k] !== undefined && !(typeof h[k] === 'number' && Number.isSafeInteger(h[k]) && h[k] >= 0),
          )
        )
          return bad();
        if (
          (h.async !== undefined && typeof h.async !== 'boolean') ||
          ['commandWindows', 'command_windows', 'statusMessage'].some(
            (k) => h[k] !== undefined && typeof h[k] !== 'string',
          )
        )
          return bad();
      }
    }
  }
}
