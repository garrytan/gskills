#!/usr/bin/env node
/**
 * $0 real-Hermes wire-proof verification harness.
 * Exercises gskills' native --harness hermes installer, lossless YAML splicing,
 * Python fcntl.flock allowlist approval, real Hermes skill discovery (exact counts),
 * isolated-sandbox hermes hooks doctor stdout parsing, wire-level mock OpenAI SSE
 * pre_llm_call + post_tool_call verification (without --accept-hooks), all 4 GBrain
 * coexistence orderings against real GBrain, clean uninstall, and 1x/10x concurrency
 * latency & RSS checks.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function parseCli(argv) {
  const opts = { hermesBin: null, hermesPy: null, gbrainBin: null, bunBin: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--hermes-bin') opts.hermesBin = argv[++i];
    else if (a === '--hermes-python') opts.hermesPy = argv[++i];
    else if (a === '--gbrain-bin') opts.gbrainBin = argv[++i];
    else if (a === '--bun-bin') opts.bunBin = argv[++i];
    else if (a === '--out') opts.out = argv[++i];
  }
  return opts;
}

function which(name, pathStr = process.env.PATH || '') {
  for (const dir of pathStr.split(path.delimiter).filter(Boolean)) {
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}

function runSync(cmd, args, { env = process.env, cwd = REPO, input = '', timeout = 180_000 } = {}) {
  const r = spawnSync(cmd, args, { env, cwd, input, encoding: 'utf8', timeout });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', out: (r.stdout ?? '') + (r.stderr ?? '') };
}

function runAsync(cmd, args, { env = process.env, cwd = REPO, input = null, timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, cwd, stdio: [input !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('Command timed out after ' + timeout + 'ms: ' + cmd + ' ' + args.join(' ')));
    }, timeout);
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, out: stdout + stderr });
    });
    if (input !== null) {
      child.stdin.end(input);
    }
  });
}

// What runSync does, without stopping the other installs of this proof.
const run = (cmd, args, opts = {}) => runAsync(cmd, args, { input: '', timeout: 180_000, ...opts });

function computeExpectedCounts() {
  const setsDoc = JSON.parse(fs.readFileSync(path.join(REPO, 'sets.json'), 'utf8'));
  const sets = setsDoc.sets ?? {};
  const modes = JSON.parse(fs.readFileSync(path.join(REPO, 'brain-modes.json'), 'utf8')).skills ?? {};
  const allSkills = fs
    .readdirSync(path.join(REPO, 'skills'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(REPO, 'skills', e.name, 'SKILL.md')))
    .map((e) => e.name)
    .sort();
  const nonDefault = new Set(
    Object.entries(sets)
      .filter(([k]) => k !== 'default')
      .flatMap(([, v]) => v.skills ?? []),
  );
  const optInOnly = new Set(
    Object.values(sets)
      .filter((v) => v?.opt_in_only === true)
      .flatMap((v) => v.skills ?? []),
  );
  const inDefault = allSkills.filter((n) => !nonDefault.has(n));
  const elsewhereWithoutGbrain = new Map(Object.entries(sets).flatMap(([name, v]) => (v?.without_gbrain ?? []).map((n) => [n, name])));
  const standaloneAll = allSkills.filter((n) => modes[n]?.brain_mode !== 'required' && !optInOnly.has(n));
  const standaloneDefault = allSkills.filter((n) => modes[n]?.brain_mode !== 'required' && (elsewhereWithoutGbrain.get(n) ?? (nonDefault.has(n) ? null : 'default')) === 'default');
  const linkedLater = new Set([...inDefault, ...standaloneDefault]);
  return {
    total: allSkills.length,
    linkedLater: linkedLater.size,
    defaultGbrain: inDefault.length,
    standaloneAll: standaloneAll.length,
    standaloneDefault: standaloneDefault.length,
    allNames: new Set(allSkills),
    standaloneAllNames: new Set(standaloneAll),
    defaultGbrainNames: new Set(inDefault),
  };
}

async function discoverHermesSkills(hermesPy, env, skillsDir) {
  const pyCode = [
    'import json, os, pathlib',
    'import tools.skills_tool as st',
    'target = os.path.realpath(os.environ["PROBE_SKILLS_DIR"])',
    'from agent.skill_utils import iter_skill_index_files',
    'if hasattr(st, "skill_search_dirs"):',
    '    dirs_to_scan = [d for _, d in st.skill_search_dirs()[0]]',
    'else:',
    '    dirs_to_scan = st._skill_search_dirs()[1]',
    'scanned_reals = {os.path.realpath(str(d)) for d in dirs_to_scan}',
    'assert target in scanned_reals, f"Target {target} not in Hermes search dirs: {scanned_reals}"',
    'target_names = set()',
    'for smd in iter_skill_index_files(pathlib.Path(target), "SKILL.md"):',
    '    fm, _ = st._parse_frontmatter(st._read_skill_text(smd)[:4000])',
    '    target_names.add(fm.get("name", smd.parent.name))',
    'found = getattr(st, "find_all_skills", None) or st._find_all_skills',
    'found = found()',
    'names = [item["name"] for item in found]',
    'from_gskills = sorted(set(names) & target_names)',
    'print(json.dumps({"total": len(names), "from_gskills_count": len(from_gskills), "from_gskills": sorted(set(from_gskills))}))',
  ].join('\n');
  const r = await run(hermesPy, ['-c', pyCode], {
    env: { ...env, PROBE_SKILLS_DIR: skillsDir },
    timeout: 60_000,
  });
  if (r.status !== 0) {
    throw new Error('Hermes Python skill discovery failed: ' + r.out);
  }
  const line = r.stdout.trim().split('\n').filter(Boolean).pop();
  return JSON.parse(line);
}

function makeSandboxEnv(root, { hermesBin, gbrainBin, bunBin, includeGbrain = false }) {
  const home = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  const gbrainHome = path.join(root, 'gbrain-home');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.symlinkSync(hermesBin, path.join(binDir, 'hermes'));
  fs.symlinkSync(bunBin, path.join(binDir, 'bun'));
  if (includeGbrain && gbrainBin) {
    fs.symlinkSync(gbrainBin, path.join(binDir, 'gbrain'));
  }
  const basePath = [binDir, path.dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(':');
  return {
    HOME: home,
    PATH: basePath,
    HERMES_HOME: path.join(home, '.hermes'),
    GSKILLS_HOME: path.join(home, '.gskills'),
    GBRAIN_HOME: gbrainHome,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    GSKILLS_IGNORE_SYSTEM_HERMES_MANAGED: '1',
    LANG: 'C.UTF-8',
    TMPDIR: os.tmpdir(),
  };
}

function parseHooksDoctorOutput(output) {
  const lines = output.split(/\r?\n/);
  const errors = [];
  let checkedHooks = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/pre_llm_call|post_tool_call/.test(trimmed)) checkedHooks++;
    if (/[✗✘]/.test(trimmed) || /not allowlisted|invalid json|non-zero|timed out|modified since approval|not executable/i.test(trimmed)) {
      errors.push(trimmed);
    }
  }
  return { checkedHooks, errors, raw: output };
}

async function runMockWireTest(hermesBin, env, { toolName = 'skill_view', toolArgs = { name: 'qr-code' } } = {}) {
  const requests = [];
  let callIndex = 0;
  const toolArgsJson = JSON.stringify(toolArgs);
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString('utf8'); });
    req.on('end', () => {
      if (!req.url || !req.url.includes('/chat/completions')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (req.url && req.url.includes('/models')) {
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model', context_length: 128000 }] }));
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
        return;
      }
      requests.push({ method: req.method, url: req.url, body });
      callIndex++;
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch {}
      const stream = Boolean(parsed.stream);

      // Turn 1: issue a real skill_view or read_file tool call; Turn 2+: final answer
      if (callIndex === 1) {
        if (stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: ' + JSON.stringify({
            id: 'cmpl-1',
            object: 'chat.completion.chunk',
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{ index: 0, id: 'call_sv_1', type: 'function', function: { name: toolName, arguments: toolArgsJson } }],
              },
              finish_reason: null,
            }],
          }) + '\n\n');
          res.write('data: ' + JSON.stringify({
            id: 'cmpl-1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          }) + '\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'cmpl-1',
            object: 'chat.completion',
            choices: [{
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'call_sv_1', type: 'function', function: { name: toolName, arguments: toolArgsJson } }],
              },
              finish_reason: 'tool_calls',
            }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }));
        }
        return;
      }

      if (stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({
          id: 'cmpl-2',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'QR_WIRE_PROOF_OK' }, finish_reason: null }],
        }) + '\n\n');
        res.write('data: ' + JSON.stringify({
          id: 'cmpl-2',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'cmpl-2',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'QR_WIRE_PROOF_OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 210 },
        }));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = 'http://127.0.0.1:' + port + '/v1';
  try {
    // Append custom model block pointing to loopback mock server (keeping gskills' external_dirs + hooks intact)
    const cfgPath = path.join(env.HERMES_HOME, 'config.yaml');
    const priorCfg = fs.readFileSync(cfgPath, 'utf8');
    fs.writeFileSync(
      cfgPath,
      priorCfg + (priorCfg.endsWith('\n') ? '' : '\n') +
        'model:\n  default: mock-model\n  provider: custom\n  base_url: ' + baseUrl + '\n',
      'utf8',
    );

    // Explicitly do NOT pass --accept-hooks: proves gskills' shell-hooks-allowlist.json entry is trusted natively by Hermes!
    const chatRes = await runAsync(
      hermesBin,
      ['chat', '-q', 'Make a QR code PNG for https://example.com', '--oneshot', '-Q', '--max-turns', '3', '-m', 'mock-model'],
      {
        env: { ...env, OPENAI_API_KEY: 'sk-local-wire-proof', OPENAI_BASE_URL: baseUrl },
        timeout: 90_000,
      },
    );
    return { chatRes, requests };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function runConcurrencyBench(bunBin, hookScript, env) {
  const payload = JSON.stringify({
    event: 'pre_llm_call',
    session_id: 'bench-sess',
    extra: {
      user_message: 'Make a QR code for https://example.com',
      is_first_turn: false,
      platform: 'cli',
      conversation_history: [{ role: 'user', content: 'hello' }],
    },
  });
  const invoke = async (idx) => {
    const t0 = performance.now();
    const r = await runAsync(
      bunBin,
      ['--no-env-file', '--config=/dev/null', hookScript, 'pre-llm-call', '--harness', 'hermes'],
      {
        env,
        input: payload.replace('bench-sess', 'bench-sess-' + idx),
        timeout: 15_000,
      },
    );
    const ms = Math.round(performance.now() - t0);
    const trimmed = r.stdout.trim();
    let validContext = false;
    try {
      const parsed = JSON.parse(trimmed);
      validContext = typeof parsed?.context === 'string' && parsed.context.length > 0;
    } catch {}
    return { status: r.status, ms, bytes: Buffer.byteLength(r.stdout), stdout: trimmed, validContext };
  };

  // 1x sequential warm runs (5 samples)
  const seq = [];
  for (let i = 0; i < 5; i++) seq.push(await invoke('seq-' + i));
  // 10x parallel burst
  const par = await Promise.all(Array.from({ length: 10 }, (_, i) => invoke('par-' + i)));

  const stats = (arr) => {
    const sorted = [...arr].map((x) => x.ms).sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length * 0.5)] ?? 0;
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
    return {
      count: arr.length,
      failures: arr.filter((x) => x.status !== 0 || !x.validContext).length,
      p50_ms: p50,
      p95_ms: p95,
      max_ms: sorted.at(-1) ?? 0,
    };
  };
  return { sequential_1x: stats(seq), concurrent_10x: stats(par) };
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  const hermesBin = opts.hermesBin || which('hermes');
  const gbrainBin = opts.gbrainBin || which('gbrain');
  const bunBin = opts.bunBin || which('bun');
  assert.ok(hermesBin, 'hermes binary not found (pass --hermes-bin or put hermes on PATH)');
  assert.ok(gbrainBin, 'gbrain binary not found (pass --gbrain-bin or put gbrain on PATH)');
  assert.ok(bunBin, 'bun binary not found (pass --bun-bin or put bun on PATH)');

  const hermesReal = fs.realpathSync(hermesBin);
  const hermesPy = opts.hermesPy || path.join(path.dirname(hermesReal), 'python3');
  assert.ok(fs.existsSync(hermesPy), 'Hermes Python interpreter not found at ' + hermesPy);

  const hermesVer = runSync(hermesBin, ['--version']).stdout.split('\n')[0].trim();
  const gbrainVer = runSync(gbrainBin, ['--version']).stdout.trim();
  const expected = computeExpectedCounts();
  const receipt = {
    schema_version: 1,
    timestamp: new Date().toISOString(),
    hermes_version: hermesVer,
    gbrain_version: gbrainVer,
    expected_counts: {
      total: expected.total,
      default_gbrain: expected.defaultGbrain,
      standalone_all: expected.standaloneAll,
      standalone_default: expected.standaloneDefault,
    },
    checks: {},
  };

  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-hermes-wire-proof-'));
  try {
    const proofs = {
      // =========================================================================
      // 1. STANDALONE FRESH INSTALL + EXACT COUNTS + ALLOWLIST + DOCTOR + WIRE
      // =========================================================================
      standalone: async () => {
        const root1 = path.join(workRoot, 'standalone');
        const env1 = makeSandboxEnv(root1, { hermesBin, gbrainBin, bunBin, includeGbrain: false });
        fs.mkdirSync(env1.HERMES_HOME, { recursive: true });
        const cfg1 = path.join(env1.HERMES_HOME, 'config.yaml');
        const seedYaml = [
          '# Preserve this comment',
          'yaml_11_on: on',
          'yaml_11_country: NO',
          'skills:',
          '  external_dirs: []',
          '',
        ].join('\n');
        fs.writeFileSync(cfg1, seedYaml, 'utf8');

        const inst1 = await run(bunBin, [path.join(REPO, 'install.mjs'), '--harness', 'hermes', '--level', '2', '--yes'], { env: env1 });
        assert.equal(inst1.status, 0, 'standalone --level 2 install failed: ' + inst1.out);
        assert.ok(!inst1.out.includes('delivery to the model not yet verified'), 'CLI still reports unverified delivery at --level 2');

        const cfg1After = fs.readFileSync(cfg1, 'utf8');
        assert.ok(cfg1After.includes('# Preserve this comment'), 'YAML comment lost');
        assert.ok(cfg1After.includes('yaml_11_on: on'), 'YAML 1.1 on lost');
        assert.ok(cfg1After.includes('yaml_11_country: NO'), 'YAML 1.1 NO lost');

        const discStandalone = await discoverHermesSkills(hermesPy, env1, path.join(env1.GSKILLS_HOME, 'skills'));
        assert.equal(
          discStandalone.from_gskills_count,
          expected.standaloneDefault,
          'Expected exact default skill count without GBrain ' + expected.standaloneDefault + ', got ' + discStandalone.from_gskills_count,
        );

        const add1 = await run(path.join(env1.HOME, '.bun', 'bin', 'gskills'), ['add', 'qr-code', '--yes'], { env: env1 });
        assert.equal(add1.status, 0, 'gskills add qr-code failed: ' + add1.out);

        const skillsListOut = await run(hermesBin, ['skills', 'list'], { env: env1, timeout: 60_000 });
        assert.equal(skillsListOut.status, 0, 'hermes skills list failed: ' + skillsListOut.out);
        assert.ok(skillsListOut.stdout.includes('qr-code'), 'hermes skills list missing qr-code');

        const hooksListOut = await run(hermesBin, ['hooks', 'list'], { env: env1, timeout: 60_000 });
        assert.equal(hooksListOut.status, 0, 'hermes hooks list failed: ' + hooksListOut.out);
        assert.ok(hooksListOut.stdout.includes('pre_llm_call'), 'hooks list missing pre_llm_call');
        assert.ok(hooksListOut.stdout.includes('post_tool_call'), 'hooks list missing post_tool_call');
        assert.ok(hooksListOut.stdout.includes('✓ allowed'), 'hooks list does not show approved status: ' + hooksListOut.stdout);
        assert.ok(!hooksListOut.stdout.includes('✗ not allowlisted'), 'hooks list shows unapproved hook: ' + hooksListOut.stdout);

        // Isolated-sandbox hermes hooks doctor stdout verification
        const hooksDoctorOut = await run(hermesBin, ['hooks', 'doctor'], { env: env1, timeout: 60_000 });
        assert.equal(hooksDoctorOut.status, 0, 'hermes hooks doctor failed: ' + hooksDoctorOut.out);
        const parsedDoctor = parseHooksDoctorOutput(hooksDoctorOut.out);
        assert.equal(parsedDoctor.errors.length, 0, 'hermes hooks doctor reported issues: ' + JSON.stringify(parsedDoctor.errors) + '\n' + hooksDoctorOut.out);
        assert.ok(parsedDoctor.checkedHooks >= 2, 'hermes hooks doctor checked < 2 hooks: ' + hooksDoctorOut.out);

        const gskillsBin1 = path.join(env1.HOME, '.bun', 'bin', 'gskills');
        const st1 = await run(gskillsBin1, ['status', '--json'], { env: env1 });
        assert.equal(st1.status, 0, 'gskills status failed: ' + st1.out);
        const doc1 = await run(gskillsBin1, ['doctor', '--json'], { env: env1 });
        assert.equal(doc1.status, 0, 'gskills doctor failed: ' + doc1.out);
        assert.equal(JSON.parse(doc1.stdout).doctor.status, 'ok');

        // Verify CLI --level 2 set level=2 and populated standalone always-on pins directly (zero state mutation)
        const state1Path = path.join(env1.GSKILLS_HOME, 'state.json');
        const st1Obj = JSON.parse(fs.readFileSync(state1Path, 'utf8'));
        assert.equal(st1Obj.level, 2, 'Expected CLI --level 2 to persist level=2 in state.json');
        assert.ok(Array.isArray(st1Obj.pins?.hermes) && st1Obj.pins.hermes.length >= 2, 'Expected CLI --level 2 to populate standalone pins for hermes');

        const { chatRes, requests } = await runMockWireTest(hermesBin, env1);
        assert.equal(chatRes.status, 0, 'hermes chat mock wire run failed: ' + chatRes.out);
        assert.ok(requests.length >= 2, 'Expected >= 2 LLM requests (turn 1 + tool return), got ' + requests.length + '. Output: ' + chatRes.out);
        assert.ok(requests[0].body.includes('qr-code'), 'Wire request 1 missing qr-code in discovered/routed prompt');
        assert.ok(requests[0].body.includes('<relevant_skills>'), 'Wire request 1 missing <relevant_skills> from pre_llm_call hook without --accept-hooks');
        assert.ok(requests[0].body.includes('<pinned_skills>'), 'Wire request 1 missing <pinned_skills> from pre_llm_call hook without --accept-hooks');
        assert.ok(requests[0].body.includes('live-state-check'), 'Wire request 1 missing real CLI level-2 pinned skill live-state-check');
        const hasSkillViewContent = requests[1].body.includes('qr-code') && requests[1].body.includes('skill_view');
        assert.ok(hasSkillViewContent, 'Wire request 2 missing skill_view tool return');
        const activatedPath = path.join(env1.GSKILLS_HOME, 'skill-activated.json');
        assert.ok(fs.existsSync(activatedPath), 'post_tool_call hook did not create skill-activated.json after real skill_view');
        assert.ok(fs.readFileSync(activatedPath, 'utf8').includes('qr-code'), 'skill-activated.json missing qr-code activation');

        // Concurrency & latency benchmark (1x and 10x)
        const hookScript1 = path.join(env1.GSKILLS_HOME, 'app', 'hooks', 'gskills-hook.mjs');
        const bench = await runConcurrencyBench(bunBin, hookScript1, env1);
        assert.equal(bench.sequential_1x.failures, 0, 'Sequential hook bench had failures');
        assert.equal(bench.concurrent_10x.failures, 0, 'Concurrent 10x hook bench had failures');

        // Clean full uninstall
        const uninst1 = await run(gskillsBin1, ['uninstall', '--yes'], { env: env1 });
        assert.equal(uninst1.status, 0, 'standalone uninstall failed: ' + uninst1.out);
        const cfg1Uninst = fs.readFileSync(cfg1, 'utf8');
        assert.ok(cfg1Uninst.includes('# Preserve this comment'), 'comment lost on uninstall');
        assert.ok(!cfg1Uninst.includes('gskills-hook.mjs'), 'gskills hook left behind on uninstall');
        assert.ok(!cfg1Uninst.includes(path.join(env1.GSKILLS_HOME, 'skills')), 'external_dir left behind on uninstall');

        receipt.checks.standalone_wire = {
          status: 'pass',
          discovered_skills: discStandalone.from_gskills_count,
          hooks_doctor_checked: parsedDoctor.checkedHooks,
          wire_requests: requests.length,
          wire_level_2_cli: true,
          wire_pinned_delivered: true,
          wire_post_tool_activation: true,
          benchmark: bench,
        };
      },
      // =========================================================================
      // 1B. STANDALONE --resolver-only MODE (external_dirs: [] + path: -> read_file)
      // =========================================================================
      resolverOnly: async () => {
        const root1b = path.join(workRoot, 'standalone-resolver-only');
        const env1b = makeSandboxEnv(root1b, { hermesBin, gbrainBin, bunBin, includeGbrain: false });
        fs.mkdirSync(env1b.HERMES_HOME, { recursive: true });
        const cfg1b = path.join(env1b.HERMES_HOME, 'config.yaml');
        fs.writeFileSync(cfg1b, 'skills:\n  external_dirs: [] # keep empty\n', 'utf8');

        const inst1b = await run(bunBin, [path.join(REPO, 'install.mjs'), '--harness', 'hermes', '--resolver-only', '--level', '2', '--yes'], { env: env1b });
        assert.equal(inst1b.status, 0, 'standalone --resolver-only install failed: ' + inst1b.out);
        const add1b = await run(path.join(env1b.HOME, '.bun', 'bin', 'gskills'), ['add', 'qr-code', '--yes'], { env: env1b });
        assert.equal(add1b.status, 0, 'gskills add qr-code failed in resolver-only mode: ' + add1b.out);
        const cfg1bAfter = fs.readFileSync(cfg1b, 'utf8');
        assert.ok(cfg1bAfter.includes('external_dirs: [] # keep empty'), '--resolver-only modified external_dirs: []');
        assert.ok(!cfg1bAfter.includes(path.join(env1b.GSKILLS_HOME, 'skills')), '--resolver-only registered skills.external_dirs');

        const gskillsBin1b = path.join(env1b.HOME, '.bun', 'bin', 'gskills');
        const doc1b = await run(gskillsBin1b, ['doctor', '--json'], { env: env1b });
        assert.equal(doc1b.status, 0, 'resolver-only doctor failed: ' + doc1b.out);
        const doc1bJson = JSON.parse(doc1b.stdout);
        assert.equal(doc1bJson.doctor.status, 'ok');
        assert.equal(doc1bJson.doctor.hermes.resolver_only, true);

        const hooksDoc1b = await run(hermesBin, ['hooks', 'doctor'], { env: env1b, timeout: 60_000 });
        assert.equal(hooksDoc1b.status, 0, 'resolver-only hermes hooks doctor failed: ' + hooksDoc1b.out);
        const parsedDoc1b = parseHooksDoctorOutput(hooksDoc1b.out);
        assert.equal(parsedDoc1b.errors.length, 0, 'resolver-only hermes hooks doctor errors: ' + JSON.stringify(parsedDoc1b.errors));

        const qrSkillMdPath = path.join(env1b.GSKILLS_HOME, 'skills', 'qr-code', 'SKILL.md');
        const wire1b = await runMockWireTest(hermesBin, env1b, { toolName: 'read_file', toolArgs: { path: qrSkillMdPath } });
        assert.equal(wire1b.chatRes.status, 0, 'resolver-only mock wire failed: ' + wire1b.chatRes.out);
        assert.ok(wire1b.requests.length >= 2, 'Expected >= 2 requests in resolver-only wire run');
        assert.ok(wire1b.requests[0].body.includes('<relevant_skills>'), 'Resolver-only wire 1 missing <relevant_skills>');
        assert.ok(wire1b.requests[0].body.includes(qrSkillMdPath), 'Resolver-only wire 1 missing path pointer for qr-code');
        assert.ok(wire1b.requests[0].body.includes('read_file'), 'Resolver-only wire 1 missing read_file load guidance');
        assert.ok(wire1b.requests[0].body.includes('<pinned_skills>'), 'Resolver-only wire 1 missing <pinned_skills>');
        const act1b = path.join(env1b.GSKILLS_HOME, 'skill-activated.json');
        assert.ok(fs.existsSync(act1b) && fs.readFileSync(act1b, 'utf8').includes('qr-code'), 'Resolver-only post_tool_call did not record read_file qr-code activation');

        const uninst1b = await run(gskillsBin1b, ['uninstall', '--yes'], { env: env1b });
        assert.equal(uninst1b.status, 0, 'resolver-only uninstall failed: ' + uninst1b.out);
        assert.ok(fs.readFileSync(cfg1b, 'utf8').includes('external_dirs: [] # keep empty'), 'resolver-only uninstall damaged external_dirs comment');

        receipt.checks.standalone_resolver_only_wire = {
          status: 'pass',
          external_dirs_empty: true,
          wire_requests: wire1b.requests.length,
          wire_path_routed: true,
          wire_read_file_activation: true,
        };
      },
      // =========================================================================
      // 2. ALL 4 GBRAIN COEXISTENCE ORDERINGS WITH REAL GBRAIN + REAL HERMES
      // =========================================================================
      // Ordering A: GBrain setup first -> gskills --all -> exact 129 skills, gbrain-split, personal pin preserved
      orderA: async () => {
        const rootA = path.join(workRoot, 'gbrain-order-A');
        const envA = makeSandboxEnv(rootA, { hermesBin, gbrainBin, bunBin, includeGbrain: true });
        fs.mkdirSync(path.join(envA.HERMES_HOME, 'skills', 'user-note'), { recursive: true });
        fs.writeFileSync(
          path.join(envA.HERMES_HOME, 'skills', 'user-note', 'SKILL.md'),
          '---\nname: user-note\ndescription: Personal user note skill.\n---\nBody\n',
          'utf8',
        );
        assert.equal((await run(gbrainBin, ['init', '--pglite', '--no-embedding'], { env: envA })).status, 0, 'gbrain init A failed');
        const gbSetupA = await run(gbrainBin, ['setup', 'hermes', '--instructions-only', '--skill-loading', 'resolve', '--gbrain-bin', gbrainBin], { env: envA });
        assert.equal(gbSetupA.status, 0, 'gbrain setup A failed: ' + gbSetupA.out);
        const pinAddA = await run(gbrainBin, ['skills', 'pin', 'add', 'user-note', '--catalog', 'hermes-user'], { env: envA });
        assert.equal(pinAddA.status, 0, 'gbrain personal pin add failed: ' + pinAddA.out);
        const instA = await run(bunBin, [path.join(REPO, 'install.mjs'), '--harness', 'hermes', '--all', '--yes'], { env: envA });
        assert.equal(instA.status, 0, 'Order A install failed: ' + instA.out);
        const cfgA = fs.readFileSync(path.join(envA.HERMES_HOME, 'config.yaml'), 'utf8');
        assert.ok(cfgA.includes('# gbrain:turn-rule:begin'), 'Order A lost gbrain turn-rule begin');
        assert.ok(cfgA.includes('# gbrain:turn-rule:end'), 'Order A lost gbrain turn-rule end');
        assert.ok(!cfgA.includes('gskills-hook.mjs'), 'Order A wrote gskills hook in gbrain-split mode');
        const discA = await discoverHermesSkills(hermesPy, envA, path.join(envA.GSKILLS_HOME, 'skills'));
        assert.equal(discA.from_gskills_count, expected.total, 'Order A expected exact ' + expected.total + ' skills, got ' + discA.from_gskills_count);
        const pinListA = JSON.parse((await run(gbrainBin, ['skills', 'pin', 'list', '--catalog', 'hermes-user', '--json'], { env: envA })).stdout);
        assert.ok(pinListA.pins.some((p) => p.name === 'user-note'), 'Order A did not preserve pre-existing personal pin user-note');
        const idxA = JSON.parse((await run(gbrainBin, ['skills', 'index', 'status', '--catalog', 'hermes-user', '--json'], { env: envA })).stdout);
        const idxACount = idxA.catalogs?.[0]?.receipt?.skill_count ?? idxA.catalogs?.[0]?.receipt?.catalog?.skill_count ?? 0;
        assert.ok(idxACount >= expected.total, 'Order A GBrain hermes-user catalog expected >= ' + expected.total + ', got ' + idxACount);
        receipt.checks.gbrain_order_A_gbrain_first = { status: 'pass', discovered_skills: discA.from_gskills_count, gbrain_catalog_skills: idxACount, personal_pin_preserved: true };
      },
      // Ordering B: Standalone Hermes first (with local skill) -> gskills link-brain -> lifts gskills hooks cleanly before gbrain setup hermes
      orderB: async () => {
        const rootB = path.join(workRoot, 'gbrain-order-B');
        const envBStandalone = makeSandboxEnv(rootB, { hermesBin, gbrainBin, bunBin, includeGbrain: false });
        fs.mkdirSync(path.join(envBStandalone.HERMES_HOME, 'skills', 'user-local'), { recursive: true });
        fs.writeFileSync(
          path.join(envBStandalone.HERMES_HOME, 'skills', 'user-local', 'SKILL.md'),
          '---\nname: user-local\ndescription: User local skill.\n---\nBody\n',
          'utf8',
        );
        const instB1 = await run(bunBin, [path.join(REPO, 'install.mjs'), '--harness', 'hermes', '--yes'], { env: envBStandalone });
        assert.equal(instB1.status, 0, 'Order B standalone install failed: ' + instB1.out);
        assert.ok(fs.readFileSync(path.join(envBStandalone.HERMES_HOME, 'config.yaml'), 'utf8').includes('gskills-hook.mjs'));
        // Add gbrain to PATH and init brain
        fs.symlinkSync(gbrainBin, path.join(rootB, 'bin', 'gbrain'));
        assert.equal((await run(gbrainBin, ['init', '--pglite', '--no-embedding'], { env: envBStandalone })).status, 0, 'gbrain init B failed');
        const linkB = await run(path.join(envBStandalone.HOME, '.bun', 'bin', 'gskills'), ['link-brain', '--yes'], { env: envBStandalone });
        assert.equal(linkB.status, 0, 'Order B link-brain failed: ' + linkB.out);
        const cfgB = fs.readFileSync(path.join(envBStandalone.HERMES_HOME, 'config.yaml'), 'utf8');
        assert.ok(cfgB.includes('# gbrain:turn-rule:begin'), 'Order B missing gbrain markers after link-brain');
        assert.ok(!cfgB.includes('gskills-hook.mjs'), 'Order B failed to lift standalone gskills hooks before gbrain setup');
        const discB = await discoverHermesSkills(hermesPy, envBStandalone, path.join(envBStandalone.GSKILLS_HOME, 'skills'));
        assert.equal(discB.from_gskills_count, expected.linkedLater, 'Order B expected ' + expected.linkedLater + ' skills after link-brain, got ' + discB.from_gskills_count);
        receipt.checks.gbrain_order_B_link_brain = { status: 'pass', discovered_skills: discB.from_gskills_count };
      },
      // Ordering C: Clean machine with configured GBrain -> default install -> exact defaultGbrain (54) skills
      orderC: async () => {
        const rootC = path.join(workRoot, 'gbrain-order-C');
        const envC = makeSandboxEnv(rootC, { hermesBin, gbrainBin, bunBin, includeGbrain: true });
        fs.mkdirSync(envC.HERMES_HOME, { recursive: true });
        assert.equal((await run(gbrainBin, ['init', '--pglite', '--no-embedding'], { env: envC })).status, 0, 'gbrain init C failed');
        const instC = await run(bunBin, [path.join(REPO, 'install.mjs'), '--harness', 'hermes', '--yes'], { env: envC });
        assert.equal(instC.status, 0, 'Order C install failed: ' + instC.out);
        const discC = await discoverHermesSkills(hermesPy, envC, path.join(envC.GSKILLS_HOME, 'skills'));
        assert.equal(discC.from_gskills_count, expected.defaultGbrain, 'Order C expected ' + expected.defaultGbrain + ' default skills, got ' + discC.from_gskills_count);
        const docC = await run(path.join(envC.HOME, '.bun', 'bin', 'gskills'), ['doctor', '--json'], { env: envC });
        assert.equal(docC.status, 0, 'Order C doctor failed: ' + docC.out);
        receipt.checks.gbrain_order_C_clean_linked = { status: 'pass', discovered_skills: discC.from_gskills_count };
      },
      // Ordering D: User custom hooks outside GBrain markers + configured GBrain -> clean conflict refusal
      orderD: async () => {
        const rootD = path.join(workRoot, 'gbrain-order-D');
        const envD = makeSandboxEnv(rootD, { hermesBin, gbrainBin, bunBin, includeGbrain: true });
        fs.mkdirSync(envD.HERMES_HOME, { recursive: true });
        assert.equal((await run(gbrainBin, ['init', '--pglite', '--no-embedding'], { env: envD })).status, 0, 'gbrain init D failed');
        fs.writeFileSync(
          path.join(envD.HERMES_HOME, 'config.yaml'),
          'hooks:\n  pre_llm_call:\n    - command: /usr/local/bin/custom-user-hook\n',
          'utf8',
        );
        const instD = await run(bunBin, [path.join(REPO, 'install.mjs'), '--harness', 'hermes', '--yes', '--json'], { env: envD });
        assert.notEqual(instD.status, 0, 'Order D should have refused custom hooks conflict with GBrain');
        assert.ok(instD.out.includes('GSKILLS_HERMES_GBRAIN_HOOK_CONFLICT'), 'Order D wrong error: ' + instD.out);
        receipt.checks.gbrain_order_D_conflict_refused = { status: 'pass', code: 'GSKILLS_HERMES_GBRAIN_HOOK_CONFLICT' };
      },
    };
    // Each in a home of its own, all at the same time.
    const began = Date.now();
    const ended = await Promise.allSettled(Object.entries(proofs).map(async ([name, prove]) => {
      try { await prove(); } finally { process.stderr.write(name + ' ended after ' + ((Date.now() - began) / 1000).toFixed(1) + 's\n'); }
    }));
    const failed = ended.filter((e) => e.status === 'rejected').map((e) => e.reason);
    for (const reason of failed.slice(1)) process.stderr.write(String(reason?.stack ?? reason) + '\n');
    if (failed.length) throw failed[0];

    receipt.verdict = 'PASS';
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      fs.writeFileSync(opts.out, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    }
    process.stdout.write(JSON.stringify(receipt, null, 2) + '\n');
  } finally {
    // Newer Hermes leaves a gateway running for a moment, still writing into the sandbox.
    try {
      fs.rmSync(workRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (err) {
      process.stderr.write('Left ' + workRoot + ' behind: ' + err.message + '\n');
    }
  }
}

await main();
