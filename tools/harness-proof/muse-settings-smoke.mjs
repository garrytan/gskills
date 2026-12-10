#!/usr/bin/env node
// Offline ($0, keyless) closed-schema Muse Code settings smoke harness.
// Verifies that settings.json emitted by editMuseHooks parses cleanly under a
// real Muse Code binary with zero unknown-field/unknown-member warnings, that
// muse exec --json --provider echo invokes SessionStart and UserPromptSubmit
// hooks, and that closed-schema violations trigger the expected Muse warnings
// and rejections. Skips cleanly when no muse binary is installed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { editMuseHooks } from '../../lib/core/hooks.js';
import { which } from '../../lib/install/util.mjs';

export const MUSE_SMOKE_SCHEMA_VERSION = 1;

const PROVIDER_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'XAI_API_KEY',
  'VOYAGE_API_KEY',
];

const FORBIDDEN_WARNING_PATTERNS = [
  /UnsupportedHandler/i,
  /unknown handler field/i,
  /ignoring unknown top-level member/i,
  /unsupported settings schema version/i,
  /malformed settings file/i,
];

function stripKeys(baseEnv) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv ?? {})) {
    if (PROVIDER_KEYS.includes(k)) continue;
    out[k] = v;
  }
  return out;
}

function redactOutput(text, replacements) {
  let out = String(text ?? '');
  for (const [needle, token] of replacements) {
    if (!needle) continue;
    out = out.split(needle).join(token);
  }
  return out.trim();
}

function runMuse(museBin, args, env, cwd, timeoutMs) {
  const r = spawnSync(museBin, args, {
    env,
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
  });
  return {
    status: r.signal ? -1 : (r.status ?? (r.error ? -1 : 0)),
    signal: r.signal ?? null,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    error: r.error ? String(r.error.message ?? r.error) : (r.signal ? 'terminated by signal ' + r.signal : null),
  };
}

function findForbiddenWarnings(stderr) {
  const hits = [];
  for (const re of FORBIDDEN_WARNING_PATTERNS) {
    if (re.test(stderr)) hits.push(re.source);
  }
  return hits;
}

function assertValidGeneratedSettings(doc) {
  const issues = [];
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return ['settings.json root is not an object'];
  }
  if (doc.schema_version !== 1) {
    issues.push('schema_version is ' + JSON.stringify(doc.schema_version) + ', expected 1');
  }
  for (const key of Object.keys(doc)) {
    if (key !== 'schema_version' && key !== 'hooks') {
      issues.push('unexpected top-level key: ' + key);
    }
  }
  const hooks = doc.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) {
    issues.push('hooks is missing or not an object');
    return issues;
  }
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PostToolUse']) {
    const groups = hooks[ev];
    if (!Array.isArray(groups) || groups.length !== 1) {
      issues.push(ev + ' expected 1 hook group');
      continue;
    }
    const g = groups[0];
    if (ev === 'PostToolUse') {
      if (g.matcher !== 'Read|read_file') issues.push('PostToolUse matcher expected Read|read_file');
    } else if (Object.hasOwn(g, 'matcher')) {
      issues.push(ev + ' must omit matcher');
    }
    if (!Array.isArray(g.hooks) || g.hooks.length !== 1) {
      issues.push(ev + ' expected 1 handler');
      continue;
    }
    const h = g.hooks[0];
    if (Object.hasOwn(h, '_gskills')) issues.push(ev + ' handler contains forbidden _gskills field');
    if (h.type !== 'command') issues.push(ev + ' handler type expected command');
    if (!Number.isInteger(h.timeout) || h.timeout <= 0) issues.push(ev + ' handler timeout must be positive integer seconds');
    for (const k of Object.keys(h)) {
      if (!['type', 'command', 'timeout'].includes(k)) issues.push(ev + ' handler contains unexpected key: ' + k);
    }
  }
  return issues;
}

export function runMuseSettingsSmoke({ museBin = null, env = process.env, timeoutMs = 15_000 } = {}) {
  const resolvedBin = museBin || env.MUSE_BIN || which('muse', env);
  if (!resolvedBin || !fs.existsSync(resolvedBin)) {
    return {
      schema_version: MUSE_SMOKE_SCHEMA_VERSION,
      skipped: true,
      ok: true,
      reason: 'muse binary not found on PATH',
      muse_version: null,
      probes: {},
    };
  }

  const bunBin = which('bun', env) || (path.basename(process.execPath) === 'bun' ? process.execPath : null);
  if (!bunBin || !fs.existsSync(bunBin)) {
    return {
      schema_version: MUSE_SMOKE_SCHEMA_VERSION,
      skipped: true,
      ok: true,
      reason: 'bun binary not found on PATH',
      muse_version: null,
      probes: {},
    };
  }
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-muse-smoke-'));
  const replacements = [
    [fs.realpathSync(sandbox), '<SANDBOX>'],
    [sandbox, '<SANDBOX>'],
    [fs.realpathSync(resolvedBin), '<MUSE_BIN>'],
    [resolvedBin, '<MUSE_BIN>'],
    [fs.realpathSync(bunBin), '<BUN_BIN>'],
    [bunBin, '<BUN_BIN>'],
  ];

  try {
    const homeDir = path.join(sandbox, 'home');
    const xdgConfig = path.join(homeDir, '.config');
    const xdgData = path.join(homeDir, '.local', 'share');
    const museConfigDir = path.join(xdgConfig, 'muse');
    const settingsPath = path.join(museConfigDir, 'settings.json');
    const workDir = path.join(sandbox, 'work');
    const fakeGskills = path.join(homeDir, '.gskills');
    const fakeApp = path.join(fakeGskills, 'app');
    const markerDir = path.join(sandbox, 'markers');
    fs.mkdirSync(museConfigDir, { recursive: true });
    fs.mkdirSync(xdgData, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(path.join(fakeApp, 'hooks'), { recursive: true });
    fs.mkdirSync(markerDir, { recursive: true });

    const hookScript = path.join(fakeApp, 'hooks', 'gskills-hook.mjs');
    fs.writeFileSync(
      hookScript,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        'const event = process.argv[2] || "unknown";',
        'const markerDir = ' + JSON.stringify(markerDir) + ';',
        'fs.mkdirSync(markerDir, { recursive: true });',
        'fs.writeFileSync(path.join(markerDir, event + ".seen"), JSON.stringify({ event, gskills_home: process.env.GSKILLS_HOME ?? null }) + "\\n");',
        'process.stdout.write(JSON.stringify({ continue: true }) + "\\n");',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    const probeEnv = {
      ...stripKeys(env),
      HOME: homeDir,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      MUSE_NO_AUTO_UPDATE: '1',
    };

    const verRes = runMuse(resolvedBin, ['--version'], probeEnv, workDir, timeoutMs);
    const museVersion = redactOutput(verRes.stdout || verRes.stderr, replacements);

    const target = { home: fakeGskills, app: fakeApp, bun: bunBin };
    editMuseHooks(settingsPath, target, false);
    const generatedDoc = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    const structuralIssues = assertValidGeneratedSettings(generatedDoc);

    const pluginsRes = runMuse(resolvedBin, ['plugins', 'list', '--json'], probeEnv, workDir, timeoutMs);
    const skillsRes = runMuse(resolvedBin, ['skills', 'list', '--json'], probeEnv, workDir, timeoutMs);
    const execRes = runMuse(resolvedBin, ['exec', '--json', '--provider', 'echo', 'hello'], probeEnv, workDir, timeoutMs);
    const sessionStartFired = fs.existsSync(path.join(markerDir, 'session-start.seen'));
    const userPromptFired = fs.existsSync(path.join(markerDir, 'user-prompt.seen'));
    const validWarnings = [
      ...findForbiddenWarnings(pluginsRes.stderr),
      ...findForbiddenWarnings(skillsRes.stderr),
      ...findForbiddenWarnings(execRes.stderr),
    ];

    const validProbe = {
      ok:
        structuralIssues.length === 0 &&
        pluginsRes.status === 0 &&
        skillsRes.status === 0 &&
        execRes.status === 0 &&
        validWarnings.length === 0 &&
        sessionStartFired &&
        userPromptFired,
      structural_issues: structuralIssues,
      plugins_list_exit: pluginsRes.status,
      skills_list_exit: skillsRes.status,
      exec_echo_exit: execRes.status,
      session_start_hook_fired: sessionStartFired,
      user_prompt_hook_fired: userPromptFired,
      forbidden_warnings: validWarnings,
      stderr_sample: redactOutput([pluginsRes.stderr, skillsRes.stderr, execRes.stderr].filter(Boolean).join('\n'), replacements),
      settings_sample: JSON.parse(redactOutput(JSON.stringify(generatedDoc), replacements)),
    };

    const badHandlerDoc = structuredClone(generatedDoc);
    badHandlerDoc.hooks.UserPromptSubmit[0].hooks[0]._gskills = true;
    fs.writeFileSync(settingsPath, JSON.stringify(badHandlerDoc, null, 2) + '\n', 'utf8');
    const badHandlerRes = runMuse(resolvedBin, ['exec', '--json', '--provider', 'echo', 'hello'], probeEnv, workDir, timeoutMs);
    const badHandlerMatched = /UnsupportedHandler|unknown handler field/i.test(badHandlerRes.stderr);
    const unknownHandlerProbe = {
      ok: badHandlerMatched,
      exit: badHandlerRes.status,
      matched_warning: badHandlerMatched,
      stderr: redactOutput(badHandlerRes.stderr, replacements),
    };

    const badTopDoc = { ...structuredClone(generatedDoc), unrecognized_extra_field: true };
    fs.writeFileSync(settingsPath, JSON.stringify(badTopDoc, null, 2) + '\n', 'utf8');
    const badTopRes = runMuse(resolvedBin, ['exec', '--json', '--provider', 'echo', 'hello'], probeEnv, workDir, timeoutMs);
    const badTopMatched = /ignoring unknown top-level member/i.test(badTopRes.stderr);
    const unknownTopLevelProbe = {
      ok: badTopMatched,
      exit: badTopRes.status,
      matched_warning: badTopMatched,
      stderr: redactOutput(badTopRes.stderr, replacements),
    };

    const v2Doc = { ...structuredClone(generatedDoc), schema_version: 2 };
    fs.writeFileSync(settingsPath, JSON.stringify(v2Doc, null, 2) + '\n', 'utf8');
    const v2Res = runMuse(resolvedBin, ['exec', '--json', '--provider', 'echo', 'hello'], probeEnv, workDir, timeoutMs);
    const v2Matched = v2Res.status !== 0 && /unsupported settings schema version/i.test(v2Res.stderr);
    const schemaV2Probe = {
      ok: v2Matched,
      exit: v2Res.status,
      matched_error: v2Matched,
      stderr: redactOutput(v2Res.stderr, replacements),
    };

    fs.writeFileSync(settingsPath, '{malformed-json', 'utf8');
    const badJsonRes = runMuse(resolvedBin, ['exec', '--json', '--provider', 'echo', 'hello'], probeEnv, workDir, timeoutMs);
    const badJsonMatched = badJsonRes.status !== 0 && /malformed settings file/i.test(badJsonRes.stderr);
    const malformedJsonProbe = {
      ok: badJsonMatched,
      exit: badJsonRes.status,
      matched_error: badJsonMatched,
      stderr: redactOutput(badJsonRes.stderr, replacements),
    };

    const probes = {
      valid_v1_generated: validProbe,
      unknown_handler_field_rejected: unknownHandlerProbe,
      unknown_top_level_key_warned: unknownTopLevelProbe,
      schema_version_2_rejected: schemaV2Probe,
      malformed_json_rejected: malformedJsonProbe,
    };

    const ok = Object.values(probes).every((p) => p.ok);
    return {
      schema_version: MUSE_SMOKE_SCHEMA_VERSION,
      skipped: false,
      ok,
      muse_version: museVersion,
      probes,
    };
  } finally {
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch {}
  }
}

export function validateMuseSettingsSmokeResult(result, { allowSkipped = false } = {}) {
  const issues = [];
  if (!result || typeof result !== 'object') return { ok: false, issues: ['result must be an object'] };
  if (result.schema_version !== MUSE_SMOKE_SCHEMA_VERSION) issues.push('unexpected schema_version');
  if (result.skipped) {
    if (!allowSkipped) issues.push('smoke skipped: ' + (result.reason ?? 'muse binary unavailable'));
    return { ok: Boolean(allowSkipped && result.ok && issues.length === 0), skipped: true, issues };
  }
  if (!result.ok) issues.push('smoke overall ok is false');
  if (typeof result.muse_version !== 'string' || !result.muse_version) issues.push('missing muse_version');
  const p = result.probes ?? {};
  const requiredProbes = [
    'valid_v1_generated',
    'unknown_handler_field_rejected',
    'unknown_top_level_key_warned',
    'schema_version_2_rejected',
    'malformed_json_rejected',
  ];
  for (const name of requiredProbes) {
    if (!p[name]?.ok) issues.push('probe ' + name + ' did not pass');
  }
  const valid = p.valid_v1_generated;
  if (valid) {
    if (valid.plugins_list_exit !== 0 || valid.skills_list_exit !== 0 || valid.exec_echo_exit !== 0) {
      issues.push('valid_v1_generated did not exit 0 across muse commands');
    }
    if (!valid.session_start_hook_fired || !valid.user_prompt_hook_fired) {
      issues.push('valid_v1_generated did not fire SessionStart and UserPromptSubmit under muse exec --provider echo');
    }
    if ((valid.forbidden_warnings ?? []).length > 0) {
      issues.push('valid_v1_generated emitted forbidden warnings');
    }
    const sampleIssues = assertValidGeneratedSettings(valid.settings_sample);
    for (const si of sampleIssues) issues.push('settings_sample: ' + si);
  }
  return { ok: issues.length === 0, skipped: false, issues };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  let museBin = null;
  let outFile = null;
  let allowSkip = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--muse-bin' && i + 1 < argv.length) museBin = argv[++i];
    else if (argv[i] === '--out' && i + 1 < argv.length) outFile = argv[++i];
    else if (argv[i] === '--allow-skip') allowSkip = true;
  }
  const result = runMuseSettingsSmoke({ museBin });
  const text = JSON.stringify(result, null, 2) + '\n';
  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    fs.writeFileSync(outFile, text, 'utf8');
  } else {
    process.stdout.write(text);
  }
  const passed = Boolean(result.ok && (!result.skipped || allowSkip));
  process.exit(passed ? 0 : 1);
}
