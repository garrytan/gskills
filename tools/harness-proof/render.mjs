#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXITS, formatErrorEnvelope, HarnessProofError } from './errors.mjs';
import { parseHarnessEvents } from './parsers.mjs';
import { assertRedacted, collectSecretsFromEnv, redactText, secretCommitment } from './verify.mjs';

export const ALLOWED_RECEIPT_FIELDS = Object.freeze([
  'harness',
  'cli_version',
  'host',
  'backend',
  'model_observed',
  'trust_mode',
  'commit',
  'date',
  'tier',
  'scenario',
  'status',
  'catalog_checked',
  'catalog_total',
  'install_ok',
  'offline_discovery_ok',
  'uninstall_ok',
  'trials_passed',
  'trials_total',
  'pass_pow_k',
  'skill_loaded_from',
  'artifact_verdict',
  'terminal_status',
  'latency_ms',
  'tokens',
  'cost_status',
  'cost_usd',
  'baseline_ms',
  'baseline_cost_usd',
  'baseline_sha256',
  'notes',
]);

function cleanStr(val, maxLen = 240) {
  if (val == null) return null;
  const s = String(val).replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function cleanNum(val) {
  if (val == null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function cleanBool(val) {
  if (val == null) return null;
  return Boolean(val);
}

function cleanTokens(val) {
  if (!val || typeof val !== 'object') return null;
  const input = cleanNum(val.input);
  const cached_input = cleanNum(val.cached_input);
  const output = cleanNum(val.output);
  if (input === null && cached_input === null && output === null) return null;
  return {
    input: input ?? 0,
    cached_input: cached_input ?? 0,
    output: output ?? 0,
  };
}

export function sanitizeReceiptRow(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    harness: cleanStr(r.harness, 40),
    cli_version: cleanStr(r.cli_version, 80),
    host: cleanStr(r.host, 80),
    backend: cleanStr(r.backend, 40),
    model_observed: cleanStr(r.model_observed, 100),
    trust_mode: cleanStr(r.trust_mode, 80),
    commit: cleanStr(r.commit, 64),
    date: cleanStr(r.date, 32),
    tier: cleanStr(r.tier, 24),
    scenario: cleanStr(r.scenario, 40),
    status: cleanStr(r.status, 32),
    catalog_checked: cleanNum(r.catalog_checked),
    catalog_total: cleanNum(r.catalog_total),
    install_ok: cleanBool(r.install_ok),
    offline_discovery_ok: cleanBool(r.offline_discovery_ok),
    uninstall_ok: cleanBool(r.uninstall_ok),
    trials_passed: cleanNum(r.trials_passed),
    trials_total: cleanNum(r.trials_total),
    pass_pow_k: cleanBool(r.pass_pow_k),
    skill_loaded_from: cleanStr(r.skill_loaded_from, 160),
    artifact_verdict: cleanStr(r.artifact_verdict, 64),
    terminal_status: cleanStr(r.terminal_status, 40),
    latency_ms: cleanNum(r.latency_ms),
    tokens: cleanTokens(r.tokens),
    cost_status: cleanStr(r.cost_status, 24),
    cost_usd: cleanNum(r.cost_usd),
    baseline_ms: cleanNum(r.baseline_ms),
    baseline_cost_usd: cleanNum(r.baseline_cost_usd),
    baseline_sha256: cleanStr(r.baseline_sha256, 64),
    notes: cleanStr(r.notes, 200),
  };
}

export function sanitizeReceipt(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rows = Array.isArray(src.rows) ? src.rows.map(sanitizeReceiptRow) : [];
  return {
    schema_version: 1,
    date: cleanStr(src.date, 32),
    commit: cleanStr(src.commit, 64),
    tier: cleanStr(src.tier, 24),
    scenario: cleanStr(src.scenario, 80),
    host: cleanStr(src.host, 80),
    spend: {
      actual_usd: cleanNum(src.spend?.actual_usd) ?? 0,
      estimated_usd: cleanNum(src.spend?.estimated_usd) ?? 0,
      unknown_usd: cleanNum(src.spend?.unknown_usd) ?? 0,
    },
    baseline: src.baseline
      ? {
          scenario: cleanStr(src.baseline.scenario, 40),
          url: cleanStr(src.baseline.url, 120),
          verdict: cleanStr(src.baseline.verdict, 40),
          latency_ms: cleanNum(src.baseline.latency_ms),
          cost_usd: cleanNum(src.baseline.cost_usd) ?? 0,
          sha256: cleanStr(src.baseline.sha256, 64),
        }
      : null,
    rows,
  };
}

export function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeMarkdownCell(val) {
  if (val == null || val === '') return '—';
  return String(val)
    .replace(/[\r\n]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/`/g, '\\`')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .trim();
}

function fmtCost(row) {
  if (row.cost_usd != null) {
    const prefix = row.cost_status === 'estimated' ? '~$' : '$';
    return prefix + Number(row.cost_usd).toFixed(4);
  }
  if (row.cost_status === 'zero') return '$0.0000';
  return row.cost_status || 'unknown';
}

function fmtTrials(row) {
  if (row.trials_total == null || row.trials_total === 0) return 'offline only';
  const base = `${row.trials_passed ?? 0}/${row.trials_total}`;
  return row.trials_total > 1 ? `${base} (pass^${row.trials_total}: ${row.pass_pow_k ? 'yes' : 'no'})` : base;
}

function fmtBool(v) {
  if (v === true) return 'PASS';
  if (v === false) return 'FAIL';
  return '—';
}

export function renderMatrixMarkdown(rawReceipt) {
  const receipt = sanitizeReceipt(rawReceipt);
  const lines = [
    '# Harness Proof Matrix',
    '',
    `- **Date:** ${escapeMarkdownCell(receipt.date)}`,
    `- **Commit:** ${escapeMarkdownCell(receipt.commit)}`,
    `- **Tier:** ${escapeMarkdownCell(receipt.tier)}`,
    `- **Host:** ${escapeMarkdownCell(receipt.host)}`,
    `- **Total Spend:** actual=$${receipt.spend.actual_usd.toFixed(4)}, estimated=$${receipt.spend.estimated_usd.toFixed(4)}, unknown_legs=${receipt.spend.unknown_usd}`,
  ];
  if (receipt.baseline) {
    lines.push(
      `- **Zero-Model Direct Baseline (${escapeMarkdownCell(receipt.baseline.scenario)}):** ${escapeMarkdownCell(receipt.baseline.verdict)} in ${receipt.baseline.latency_ms ?? '—'} ms ($0.00, sha256 ${escapeMarkdownCell(receipt.baseline.sha256?.slice(0, 12))})`,
    );
  }
  lines.push('');
  lines.push('| Harness | CLI | Host / Backend / Model | Install | Offline Discovery | Live Trials | Artifact | Terminal | Latency | Cost | Status |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|');
  for (const row of receipt.rows) {
    const backendModel = [row.host, row.backend, row.model_observed].filter(Boolean).join(' / ');
    const lat = row.latency_ms != null ? `${row.latency_ms} ms` : '—';
    lines.push(
      '| ' + [
        escapeMarkdownCell(row.harness),
        escapeMarkdownCell(row.cli_version),
        escapeMarkdownCell(backendModel),
        escapeMarkdownCell(fmtBool(row.install_ok)),
        escapeMarkdownCell(fmtBool(row.offline_discovery_ok)),
        escapeMarkdownCell(fmtTrials(row)),
        escapeMarkdownCell(row.artifact_verdict),
        escapeMarkdownCell(row.terminal_status),
        escapeMarkdownCell(lat),
        escapeMarkdownCell(fmtCost(row)),
        escapeMarkdownCell(row.status),
      ].join(' | ') + ' |',
    );
  }
  lines.push('');
  return lines.join('\n');
}

export function renderProofHtml(rawReceipt) {
  const receipt = sanitizeReceipt(rawReceipt);
  const rowsHtml = receipt.rows.map((row) => {
    const badgeClass =
      row.status === 'pass' ? 'badge-pass' :
      row.status === 'offline_only' ? 'badge-offline' : 'badge-fail';
    const backendModel = [row.host, row.backend, row.model_observed].filter(Boolean).join(' / ') || '—';
    const lat = row.latency_ms != null ? `${row.latency_ms} ms` : '—';
    return `<tr>
      <td><strong>${escapeHtml(row.harness || '—')}</strong></td>
      <td><code>${escapeHtml(row.cli_version || '—')}</code></td>
      <td>${escapeHtml(backendModel)}</td>
      <td>${escapeHtml(fmtBool(row.install_ok))}</td>
      <td>${escapeHtml(fmtBool(row.offline_discovery_ok))}</td>
      <td>${escapeHtml(fmtTrials(row))}</td>
      <td><code>${escapeHtml(row.artifact_verdict || '—')}</code></td>
      <td><code>${escapeHtml(row.terminal_status || '—')}</code></td>
      <td>${escapeHtml(lat)}</td>
      <td>${escapeHtml(fmtCost(row))}</td>
      <td><span class="badge ${badgeClass}">${escapeHtml(row.status || 'unknown')}</span></td>
    </tr>`;
  }).join('\n');

  const baselineHtml = receipt.baseline
    ? `<p class="meta"><strong>Zero-model baseline:</strong> ${escapeHtml(receipt.baseline.scenario)} — ${escapeHtml(receipt.baseline.verdict)} in ${escapeHtml(String(receipt.baseline.latency_ms ?? '—'))} ms ($0.00, sha256 <code>${escapeHtml((receipt.baseline.sha256 || '').slice(0, 12))}</code>)</p>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>gskills Harness Proof Card</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 2rem auto; max-width: 1120px; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.5rem; margin-bottom: 0.25rem; }
  .meta { color: #555; font-size: 0.9rem; margin: 0.25rem 0; }
  table { border-collapse: collapse; width: 100%; margin-top: 1.25rem; font-size: 0.875rem; }
  th, td { border: 1px solid #d0d7de; padding: 0.5rem 0.65rem; text-align: left; }
  th { background: rgba(127, 127, 127, 0.12); }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.82rem; }
  .badge { display: inline-block; padding: 0.15rem 0.45rem; border-radius: 4px; font-weight: 600; font-size: 0.78rem; }
  .badge-pass { background: #dafbe1; color: #116329; }
  .badge-offline { background: #fff8c5; color: #7d4e00; }
  .badge-fail { background: #ffebe9; color: #82071e; }
</style>
</head>
<body>
  <h1>gskills Harness Proof Card</h1>
  <p class="meta"><strong>Date:</strong> ${escapeHtml(receipt.date || '—')} &middot; <strong>Commit:</strong> <code>${escapeHtml(receipt.commit || '—')}</code> &middot; <strong>Tier:</strong> ${escapeHtml(receipt.tier || '—')} &middot; <strong>Host:</strong> ${escapeHtml(receipt.host || '—')}</p>
  <p class="meta"><strong>Spend:</strong> actual=$${escapeHtml(receipt.spend.actual_usd.toFixed(4))}, estimated=$${escapeHtml(receipt.spend.estimated_usd.toFixed(4))}, unknown_legs=${escapeHtml(String(receipt.spend.unknown_usd))}</p>
  ${baselineHtml}
  <table>
    <thead>
      <tr>
        <th>Harness</th>
        <th>CLI</th>
        <th>Host / Backend / Model</th>
        <th>Install</th>
        <th>Offline Discovery</th>
        <th>Live Trials</th>
        <th>Artifact</th>
        <th>Terminal</th>
        <th>Latency</th>
        <th>Cost</th>
        <th>Status</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>
</body>
</html>
`;
}

// Redacts and validates traces ONE FILE AT A TIME into a private 0700 staging
// directory (bounding heap memory even across large multi-trial runs) BEFORE
// publishing any byte to outDir, and returns the checked post-redaction receipt.
export function writeProofOutputs(outDir, receipt, {
  htmlPath = null,
  secrets = [],
  pathReplacements = [],
  rawDir = null,
  rawLogsDir = null,
  rawTraces = null, // optional [{ name, content }] for in-memory callers
} = {}) {
  // Redact raw receipt strings BEFORE sanitizeReceipt truncates fields so a secret
  // straddling a length cut can never survive as an unredacted fragment.
  const preRedactedRaw = JSON.parse(
    redactText(JSON.stringify(receipt ?? {}), { secrets, pathReplacements }),
  );
  const clean = sanitizeReceipt(preRedactedRaw);
  const stageParent = rawDir && fs.existsSync(rawDir) ? rawDir : path.dirname(path.resolve(outDir));
  fs.mkdirSync(stageParent, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(stageParent, '.hp-stage-'));
  fs.chmodSync(stageDir, 0o700);
  const stagedTraces = [];

  try {
    const stageTracesDir = path.join(stageDir, 'traces');
    if (rawLogsDir && fs.existsSync(rawLogsDir)) {
      const files = fs.readdirSync(rawLogsDir).sort();
      for (const file of files) {
        const full = path.join(rawLogsDir, file);
        const st = fs.lstatSync(full);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        const target = path.join(outDir, 'traces', file);
        const rawText = fs.readFileSync(full, 'utf8');
        const red = assertRedacted(
          redactText(rawText, { secrets, pathReplacements }),
          secrets,
          { rawDir, tracePath: target },
        );
        fs.mkdirSync(stageTracesDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(stageTracesDir, file), red, 'utf8');
        stagedTraces.push({ name: file, staged: path.join(stageTracesDir, file), target });
      }
    } else if (Array.isArray(rawTraces)) {
      for (const item of rawTraces) {
        const target = path.join(outDir, 'traces', item.name);
        const red = assertRedacted(
          redactText(item.content, { secrets, pathReplacements }),
          secrets,
          { rawDir, tracePath: target },
        );
        fs.mkdirSync(stageTracesDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(stageTracesDir, item.name), red, 'utf8');
        stagedTraces.push({ name: item.name, staged: path.join(stageTracesDir, item.name), target });
      }
    }

    const receiptJson = assertRedacted(
      redactText(JSON.stringify(clean, null, 2) + '\n', { secrets, pathReplacements }),
      secrets,
      { rawDir, tracePath: path.join(outDir, 'receipt.json') },
    );
    const redactedReceipt = JSON.parse(receiptJson);
    const matrixMd = assertRedacted(
      redactText(renderMatrixMarkdown(redactedReceipt), { secrets, pathReplacements }),
      secrets,
      { rawDir, tracePath: path.join(outDir, 'matrix.md') },
    );
    let htmlOut = null;
    if (htmlPath) {
      htmlOut = assertRedacted(
        redactText(renderProofHtml(redactedReceipt), { secrets, pathReplacements }),
        secrets,
        { rawDir, tracePath: htmlPath },
      );
    }

    // Only publish into outDir after every trace and output passed assertRedacted cleanly
    const outTracesDir = path.join(outDir, 'traces');
    if (fs.existsSync(outTracesDir)) {
      const markerPath = path.join(outDir, 'receipt.json');
      let validMarker = false;
      try {
        const st = fs.lstatSync(markerPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          const prev = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
          validMarker = Boolean(prev && typeof prev === 'object' && prev.schema_version === 1 && Array.isArray(prev.rows));
        }
      } catch {}
      if (!validMarker) {
        throw new HarnessProofError(
          'HP_USAGE',
          `Refusing to clear existing traces/ directory in ${outDir} because no valid harness-proof receipt.json marker was found there.`,
          {
            stage: 'render',
            expected: 'An empty --out directory or an existing harness-proof output directory containing receipt.json',
            observed: outDir,
            fix: 'Pass a fresh --out directory or remove the unrelated traces/ directory manually.',
          },
        );
      }
    }
    fs.mkdirSync(outDir, { recursive: true });
    fs.rmSync(outTracesDir, { recursive: true, force: true });
    if (stagedTraces.length > 0) {
      fs.mkdirSync(outTracesDir, { recursive: true });
      for (const t of stagedTraces) {
        fs.copyFileSync(t.staged, t.target);
      }
    }
    fs.writeFileSync(path.join(outDir, 'receipt.json'), receiptJson, 'utf8');
    fs.writeFileSync(path.join(outDir, 'matrix.md'), matrixMd, 'utf8');
    if (htmlPath && htmlOut != null) {
      fs.mkdirSync(path.dirname(path.resolve(htmlPath)), { recursive: true });
      fs.writeFileSync(htmlPath, htmlOut, 'utf8');
    }
    return {
      receiptPath: path.join(outDir, 'receipt.json'),
      matrixPath: path.join(outDir, 'matrix.md'),
      htmlPath: htmlPath || null,
      sanitizedTraces: stagedTraces.map((t) => t.target),
      receipt: redactedReceipt,
    };
  } finally {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
  }
}

// Re-sanitizes and re-renders receipt.json, matrix.md, traces, and optional HTML
// from a private raw diagnostics directory without paying for any new model turns.
// Fails closed with HP_REDACTION_REFUSED BEFORE writing anything if any secret
// env var recorded in redaction-meta.json is missing, too short, or changed.
export function reRenderFromRawDir(rawDir, { outDir = null, htmlPath = null, env = process.env } = {}) {
  const metaPath = path.join(rawDir, 'redaction-meta.json');
  if (!fs.existsSync(metaPath)) {
    throw new HarnessProofError('HP_USAGE', `No redaction-meta.json found in ${rawDir}.`, {
      stage: 'render',
      expected: 'A raw diagnostics directory created by tools/harness-proof/run.mjs',
      observed: rawDir,
      fix: 'Pass --from <raw-dir> pointing to a directory containing redaction-meta.json',
    });
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  if (!Array.isArray(meta.redacted_env_names) || !meta.redacted_env_names.every((n) => typeof n === 'string' && n.length > 0)) {
    throw new HarnessProofError(
      'HP_REDACTION_REFUSED',
      'Refusing to re-render raw diagnostics: redaction-meta.json has missing or invalid redacted_env_names.',
      {
        stage: 'redact',
        expected: 'Array of non-empty secret env var names in redaction-meta.json',
        observed: typeof meta.redacted_env_names,
        fix: `Re-run tools/harness-proof/run.mjs to regenerate ${rawDir}`,
        side_effects: `Preserved raw diagnostics in ${rawDir} (mode 0700); nothing written to export dir.`,
      },
    );
  }
  if (!meta.redacted_env_commitments || typeof meta.redacted_env_commitments !== 'object' || Array.isArray(meta.redacted_env_commitments)) {
    throw new HarnessProofError(
      'HP_REDACTION_REFUSED',
      'Refusing to re-render raw diagnostics: redaction-meta.json has missing or invalid redacted_env_commitments.',
      {
        stage: 'redact',
        expected: 'Object mapping each redacted env var name to its SHA-256 commitment',
        observed: typeof meta.redacted_env_commitments,
        fix: `Re-run tools/harness-proof/run.mjs to regenerate ${rawDir}`,
        side_effects: `Preserved raw diagnostics in ${rawDir} (mode 0700); nothing written to export dir.`,
      },
    );
  }
  const redactedEnvNames = meta.redacted_env_names;
  const recordedCommitments = meta.redacted_env_commitments;
  const nameSet = new Set(redactedEnvNames);
  const extraCommitments = Object.keys(recordedCommitments).filter((k) => !nameSet.has(k));
  if (extraCommitments.length > 0) {
    throw new HarnessProofError(
      'HP_REDACTION_REFUSED',
      `Refusing to re-render raw diagnostics: commitment key(s) missing from redacted_env_names: ${extraCommitments.join(', ')}.`,
      {
        stage: 'redact',
        expected: 'redacted_env_names and redacted_env_commitments keys must match',
        observed: `extra commitments: ${extraCommitments.join(', ')}`,
        fix: `Re-run tools/harness-proof/run.mjs to regenerate ${rawDir}`,
        side_effects: `Preserved raw diagnostics in ${rawDir} (mode 0700); nothing written to export dir.`,
      },
    );
  }

  // Fail closed when any persisted secret name lacks a valid original commitment, is unset, or changed
  const missingOrChanged = [];
  for (const name of redactedEnvNames) {
    const expectedCommitment = recordedCommitments[name];
    const val = env[name];
    if (typeof expectedCommitment !== 'string' || expectedCommitment.length < 16) {
      missingOrChanged.push(`${name} (missing commitment in redaction-meta.json)`);
    } else if (typeof val !== 'string' || val.length < 6) {
      missingOrChanged.push(`${name} (unset)`);
    } else if (secretCommitment(name, val) !== expectedCommitment) {
      missingOrChanged.push(`${name} (value differs from original run)`);
    }
  }
  if (missingOrChanged.length > 0) {
    throw new HarnessProofError(
      'HP_REDACTION_REFUSED',
      `Refusing to re-render raw diagnostics: required redaction env var(s) unavailable: ${missingOrChanged.join(', ')}.`,
      {
        stage: 'redact',
        expected: `Original env values set for: ${redactedEnvNames.join(', ')}`,
        observed: missingOrChanged.join(', '),
        fix: `Export the original ${redactedEnvNames.join(', ')} environment variable(s) and re-run: node tools/harness-proof/render.mjs --from ${rawDir}`,
        side_effects: `Preserved raw diagnostics in ${rawDir} (mode 0700); nothing written to export dir.`,
      },
    );
  }

  const secrets = collectSecretsFromEnv(env, redactedEnvNames);
  const pathReplacements = Array.isArray(meta.path_replacements) ? meta.path_replacements : [];

  const targetOut = outDir || meta.out_dir || path.join(rawDir, 'rendered');
  const receiptRawPath = path.join(rawDir, 'receipt-raw.json');
  if (!fs.existsSync(receiptRawPath)) {
    throw new HarnessProofError('HP_USAGE', `No receipt-raw.json found in ${rawDir}.`, {
      stage: 'render',
      expected: 'receipt-raw.json inside raw diagnostics directory',
      observed: receiptRawPath,
      fix: 'Re-run tools/harness-proof/run.mjs to produce raw diagnostics',
    });
  }
  const rawReceipt = JSON.parse(fs.readFileSync(receiptRawPath, 'utf8'));

  const rawLogsDir = path.join(rawDir, 'logs');

  // Re-verify raw event log parses one file at a time if raw trial metadata exists
  if (Array.isArray(meta.trials)) {
    for (const t of meta.trials) {
      if (!t.stdout_log || !fs.existsSync(path.join(rawDir, t.stdout_log))) continue;
      const rawStdout = fs.readFileSync(path.join(rawDir, t.stdout_log), 'utf8');
      const hookLog = t.hook_log && fs.existsSync(path.join(rawDir, t.hook_log))
        ? fs.readFileSync(path.join(rawDir, t.hook_log), 'utf8')
        : '';
      parseHarnessEvents(t.harness, rawStdout, {
        exitCode: t.exit_code ?? 0,
        expectedSkill: t.expected_skill ?? null,
        hookLogText: hookLog,
      });
    }
  }

  return writeProofOutputs(targetOut, rawReceipt, {
    htmlPath,
    secrets,
    pathReplacements,
    rawDir,
    rawLogsDir,
  });
}

function parseCliArgs(argv) {
  const o = { from: null, out: null, html: null, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new HarnessProofError('HP_USAGE', `Option ${a} requires a value.`);
      return argv[++i];
    };
    if (a === '--from') o.from = next();
    else if (a === '--out') o.out = next();
    else if (a === '--html') o.html = next();
    else if (a === '--json') o.json = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else throw new HarnessProofError('HP_USAGE', `Unknown option "${a}".`, { fix: 'Use: node tools/harness-proof/render.mjs --from <raw-dir> [--out <dir>] [--html <file>]' });
  }
  return o;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('Usage: node tools/harness-proof/render.mjs --from <raw-dir> [--out <dir>] [--html <file>] [--json]');
      process.exit(EXITS.ok);
    }
    if (!opts.from) {
      throw new HarnessProofError('HP_USAGE', 'Missing required --from <raw-dir> option.', {
        fix: 'Run: node tools/harness-proof/render.mjs --from <raw-dir> [--out <dir>] [--html <file>]',
      });
    }
    const res = reRenderFromRawDir(path.resolve(opts.from), {
      outDir: opts.out ? path.resolve(opts.out) : null,
      htmlPath: opts.html ? path.resolve(opts.html) : null,
    });
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    } else {
      console.log(`Rendered receipt: ${res.receiptPath}`);
      console.log(`Rendered matrix:  ${res.matrixPath}`);
      if (res.htmlPath) console.log(`Rendered HTML:    ${res.htmlPath}`);
    }
  } catch (err) {
    console.error(formatErrorEnvelope(err, { json: Boolean(opts?.json) }));
    process.exit(err instanceof HarnessProofError ? err.exitCode : EXITS.fail);
  }
}
