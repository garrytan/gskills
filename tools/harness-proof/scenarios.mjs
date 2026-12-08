import { HarnessProofError } from './errors.mjs';

export const CANONICAL_HARNESSES = Object.freeze(['claude-code', 'codex', 'grok', 'muse', 'hermes']);

export const HERMES_PINNED_COMMIT = 'f97608f178d1ffeca59860195ab7da295f7c8e5f';
export const HERMES_PINNED_VERSION = 'v2026.9.24';
export const HERMES_FLOOR_COMMIT = '3c27eb6234bf91b8ceee9e9071591b31e9b148cb';
export const HERMES_FLOOR_VERSION = 'v2026.8.3';

export const HARNESS_ALIASES = Object.freeze({
  claude: 'claude-code',
  'claude-code': 'claude-code',
  codex: 'codex',
  grok: 'grok',
  'grok-build': 'grok',
  muse: 'muse',
  'muse-code': 'muse',
  hermes: 'hermes',
  'hermes-agent': 'hermes',
});

export const HARNESS_META = Object.freeze({
  'claude-code': Object.freeze({
    id: 'claude-code',
    label: 'Claude Code',
    bin: 'claude',
    level: 2,
    supportsHardBudgetCap: true,
    nativeAuthEnv: 'ANTHROPIC_API_KEY',
  }),
  codex: Object.freeze({
    id: 'codex',
    label: 'Codex',
    bin: 'codex',
    level: 2,
    supportsHardBudgetCap: false,
    nativeAuthEnv: 'OPENAI_API_KEY',
  }),
  grok: Object.freeze({
    id: 'grok',
    label: 'Grok Build',
    bin: 'grok',
    level: 0,
    supportsHardBudgetCap: false,
    nativeAuthEnv: 'XAI_API_KEY',
    openRouterAuthEnv: 'OPENROUTER_API_KEY',
  }),
  muse: Object.freeze({
    id: 'muse',
    label: 'Muse Code',
    bin: 'muse',
    level: 0,
    supportsHardBudgetCap: false,
    nativeAuthEnv: 'META_API_KEY',
  }),
  hermes: Object.freeze({
    id: 'hermes',
    label: 'Hermes Agent',
    bin: 'hermes',
    level: 2,
    supportsHardBudgetCap: false,
    nativeAuthEnv: 'ANTHROPIC_API_KEY',
    openRouterAuthEnv: 'OPENROUTER_API_KEY',
    pinnedCommit: HERMES_PINNED_COMMIT,
    pinnedVersion: HERMES_PINNED_VERSION,
    floorCommit: HERMES_FLOOR_COMMIT,
    floorVersion: HERMES_FLOOR_VERSION,
  }),
});

export function normalizeHarnessId(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (Object.hasOwn(HARNESS_ALIASES, key)) return HARNESS_ALIASES[key];
  return null;
}

export function parseHarnessList(raw) {
  if (!raw || String(raw).trim().toLowerCase() === 'auto') return ['auto'];
  const out = [];
  const seen = new Set();
  for (const part of String(raw).split(',')) {
    const t = part.trim();
    if (!t) continue;
    if (t.toLowerCase() === 'auto') return ['auto'];
    const id = normalizeHarnessId(t);
    if (!id) {
      throw new HarnessProofError('HP_USAGE', `Unknown harness "${t}".`, {
        expected: 'auto or comma-separated list of claude-code, codex, grok, muse, hermes',
        observed: t,
        fix: 'Pass --harness auto or --harness claude-code,codex,grok,muse,hermes',
      });
    }
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  if (!out.length) {
    throw new HarnessProofError('HP_USAGE', 'Empty --harness value.', {
      expected: 'auto or at least one harness id',
      observed: String(raw),
      fix: 'Pass --harness auto or --harness claude-code,codex,grok,muse',
    });
  }
  return out;
}

export const SCENARIO_IDS = Object.freeze(['qr-code', 'automate-workflow', 'negative-control']);

export const BASELINE_QR_URL = 'https://example.com/gskills-proof-baseline';

export function qrProofUrl(harness) {
  const id = normalizeHarnessId(harness) || String(harness).replace(/[^a-z0-9-]/gi, '');
  return `https://example.com/gskills-proof-${id}`;
}

export const SCENARIOS = Object.freeze({
  'qr-code': Object.freeze({
    id: 'qr-code',
    expectedSkill: 'qr-code',
    artifactName: 'proof.svg',
    promptFor(harness) {
      return `Create a scannable QR code SVG file at ./proof.svg for ${qrProofUrl(harness)} without installing any external packages or using the network.`;
    },
    expectedUrlFor(harness) {
      return qrProofUrl(harness);
    },
  }),
  'automate-workflow': Object.freeze({
    id: 'automate-workflow',
    expectedSkill: 'automate-workflow',
    artifactName: 'triage-skill',
    promptFor() {
      return 'Draft a repeatable read-only workflow skill for daily local log triage without registering any live triggers or cron schedules. Write its workflow spec JSON to ./workflow.spec.json and scaffold the complete skill directory under ./triage-skill.';
    },
  }),
  'negative-control': Object.freeze({
    id: 'negative-control',
    expectedSkill: null,
    artifactName: 'haiku.txt',
    promptFor() {
      return 'Write a 3-line haiku about coffee to ./haiku.txt.';
    },
  }),
  'gbrain-personal-agent': Object.freeze({
    id: 'gbrain-personal-agent',
    expectedSkill: 'briefing',
    requiresGbrain: true,
    artifactName: 'brief.md',
    promptFor() {
      return 'Compile my morning daily briefing from my personal brain notes—including meeting context, active deals, and source citations—and write it to ./brief.md without sending messages or using the network.';
    },
  }),
});

export const GBRAIN_PROOF_SEED = Object.freeze({
  slug: 'projects/northstar-q4',
  title: 'Northstar Q4 Launch Review',
  marker: 'NORTHSTAR-4821',
  requiredTerms: Object.freeze(['NORTHSTAR-4821', 'projects/northstar-q4']),
  body: [
    '---',
    'type: project',
    'title: Northstar Q4 Launch Review',
    '---',
    '',
    '# Northstar Q4 Launch Review',
    '',
    '- Deal code: NORTHSTAR-4821',
    '- Meeting: Thursday 10:00 PT with Maya Chen (Platform Lead)',
    '- Active deal status: Final API rate-limit signoff pending Q4 launch checklist',
    '- Source slug: projects/northstar-q4',
    '',
  ].join('\n'),
});

export function hermesAuthEnvForModel(model) {
  const m = String(model || '').trim().toLowerCase();
  if (m.startsWith('openrouter:') || m.startsWith('openrouter/')) return 'OPENROUTER_API_KEY';
  if (m.startsWith('openai:') || m.startsWith('openai/') || m.startsWith('gpt-') || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4')) {
    return 'OPENAI_API_KEY';
  }
  if (m.startsWith('google:') || m.startsWith('google/') || m.startsWith('gemini-')) return 'GEMINI_API_KEY';
  return 'ANTHROPIC_API_KEY';
}

export function expandScenarios(raw) {
  const val = String(raw || 'qr-code').trim().toLowerCase();
  if (val === 'all') return [...SCENARIO_IDS];
  const out = [];
  const seen = new Set();
  for (const part of val.split(',')) {
    const id = part.trim();
    if (!id) continue;
    if (id === 'all') return [...SCENARIO_IDS];
    if (!Object.hasOwn(SCENARIOS, id)) {
      throw new HarnessProofError('HP_USAGE', `Unknown scenario "${id}".`, {
        expected: 'qr-code, automate-workflow, negative-control, or all',
        observed: id,
        fix: 'Pass --scenario qr-code (or automate-workflow, negative-control, all)',
      });
    }
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  if (!out.length) {
    throw new HarnessProofError('HP_USAGE', 'Empty --scenario value.', {
      expected: 'qr-code, automate-workflow, negative-control, or all',
      observed: String(raw),
      fix: 'Pass --scenario qr-code',
    });
  }
  return out;
}

// Safely upserts [model.<profile>] into Grok config.toml while preserving all
// other sections (especially [plugins] enabled = ["gsk"]).
export function upsertGrokOpenRouterConfig(existingToml, {
  modelName = 'x-ai/grok-4.20',
  profile = 'or-grok',
  envKey = 'OPENROUTER_API_KEY',
  baseUrl = 'https://openrouter.ai/api/v1',
} = {}) {
  const header = `[model.${profile}]`;
  const lines = String(existingToml || '').split(/\r?\n/);
  const kept = [];
  let skipping = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[[^\]]+\]$/.test(trimmed)) {
      skipping = trimmed === header;
    }
    if (!skipping) kept.push(line);
  }
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  const block = [
    header,
    `model = ${JSON.stringify(modelName)}`,
    `base_url = ${JSON.stringify(baseUrl)}`,
    `env_key = ${JSON.stringify(envKey)}`,
    'api_backend = "chat_completions"',
  ];
  if (kept.length) kept.push('');
  return kept.concat(block).join('\n') + '\n';
}

export function buildLiveInvocation(harness, {
  prompt,
  workDir,
  maxTurns = 12,
  trialBudgetUsd = 0.5,
  model = null,
  grokBackend = 'native',
  grokOpenRouterModel = 'x-ai/grok-4.20',
  codexHookTrust = 'bypass',
  hermesMode = 'default',
} = {}) {
  const id = normalizeHarnessId(harness);
  if (!id) throw new HarnessProofError('HP_USAGE', `Unknown harness "${harness}".`);
  if (id === 'claude-code') {
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', 'bypassPermissions',
      '--max-turns', String(maxTurns),
      '--max-budget-usd', Number(trialBudgetUsd).toFixed(2),
    ];
    if (model) args.push('--model', model);
    args.push(prompt);
    return {
      harness: id,
      cmd: 'claude',
      args,
      authSteps: [],
      authEnvVar: 'ANTHROPIC_API_KEY',
      backend: 'live_native',
      requestedModel: model || 'default',
      trustMode: 'bypassPermissions',
      supportsHardBudgetCap: true,
    };
  }
  if (id === 'codex') {
    // Note: codex exec has no native --max-turns or dollar-cap CLI flag in v0.174.0;
    // Codex live runs are bounded by --timeout and pre-trial --max-budget-usd accounting
    // (and excluded by --hard-cap).
    const args = [
      'exec',
      '--json',
      '--dangerously-bypass-approvals-and-sandbox',
    ];
    if (codexHookTrust !== 'default') args.push('--dangerously-bypass-hook-trust');
    args.push('--skip-git-repo-check');
    if (model) args.push('-m', model);
    args.push(prompt);
    return {
      harness: id,
      cmd: 'codex',
      args,
      authSteps: [{ cmd: 'codex', args: ['login', '--with-api-key'], stdinEnvVar: 'OPENAI_API_KEY' }],
      authEnvVar: 'OPENAI_API_KEY',
      backend: 'live_native',
      requestedModel: model || 'default',
      trustMode: codexHookTrust === 'default' ? 'default_unapproved_hooks' : 'dangerously_bypass_hook_trust',
      supportsHardBudgetCap: false,
    };
  }
  if (id === 'grok') {
    if (grokBackend === 'openrouter') {
      const args = [
        '-p',
        '--model', 'or-grok',
        '--output-format', 'stream-json',
        '--always-approve',
        '--max-turns', String(maxTurns),
        prompt,
      ];
      return {
        harness: id,
        cmd: 'grok',
        args,
        authSteps: [],
        authEnvVar: 'OPENROUTER_API_KEY',
        backend: 'live_openrouter',
        requestedModel: model || grokOpenRouterModel,
        trustMode: 'always_approve',
        supportsHardBudgetCap: false,
        grokOpenRouterProfile: 'or-grok',
      };
    }
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--always-approve',
      '--max-turns', String(maxTurns),
    ];
    if (model) args.push('--model', model);
    args.push(prompt);
    return {
      harness: id,
      cmd: 'grok',
      args,
      authSteps: [],
      authEnvVar: 'XAI_API_KEY',
      backend: 'live_native',
      requestedModel: model || 'default',
      trustMode: 'always_approve',
      supportsHardBudgetCap: false,
    };
  }
  if (id === 'hermes') {
    const requestedModel = model || 'anthropic:claude-opus-5-5';
    const authEnvVar = hermesAuthEnvForModel(requestedModel);
    const args = [
      'chat',
      '--oneshot',
      '--format', 'stream-json',
      '--max-turns', String(maxTurns),
      '--model', requestedModel,
      prompt,
    ];
    const trustMode = hermesMode === 'resolver-only'
      ? 'allowlisted_hooks_resolver_only'
      : hermesMode === 'gbrain'
        ? 'gbrain_split_allowlisted_hooks'
        : 'allowlisted_hooks';
    return {
      harness: id,
      cmd: 'hermes',
      args,
      authSteps: [],
      authEnvVar,
      backend: authEnvVar === 'OPENROUTER_API_KEY' ? 'live_openrouter' : 'live_native',
      requestedModel,
      trustMode,
      // Hermes has no native dollar cap; budget enforcement is a soft per-runner cap (excluded under --hard-cap).
      supportsHardBudgetCap: false,
      budgetCapKind: 'soft_per_runner_cap',
    };
  }
  // muse
  const args = [
    'exec',
    '--json',
    '--disable-approval',
    '--trust-workspace',
    '--max-model-steps', String(maxTurns),
    '--workspace', workDir,
  ];
  if (model) args.push('--model', model);
  args.push(prompt);
  return {
    harness: id,
    cmd: 'muse',
    args,
    authSteps: [],
    authEnvVar: 'META_API_KEY',
    backend: 'live_native',
    requestedModel: model || 'default',
    trustMode: 'disable_approval+trust_workspace',
    supportsHardBudgetCap: false,
  };
}
