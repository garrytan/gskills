import { normalizeHarnessId } from './scenarios.mjs';

const STANDALONE_PINS = new Set(['live-state-check', 'tool-loop-breaker']);

export function parseJsonlLines(rawText) {
  const text = String(rawText ?? '');
  const lines = text.split(/\r?\n/);
  const events = [];
  const malformedLines = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') {
        events.push(obj);
      } else {
        malformedLines.push({ line: i + 1, sample: line.slice(0, 120) });
      }
    } catch {
      malformedLines.push({ line: i + 1, sample: line.slice(0, 120) });
    }
  }
  return {
    events,
    malformedLines,
    empty: events.length === 0 && malformedLines.length === 0,
  };
}

function normalizeSkillName(raw) {
  if (!raw) return null;
  let s = String(raw).trim();
  if (s.startsWith('plugin:')) {
    const parts = s.split(':');
    s = parts[parts.length - 1];
  } else if (s.includes(':')) {
    const parts = s.split(':');
    s = parts[parts.length - 1];
  }
  s = s.replace(/^\/+|\/+$/g, '');
  return s || null;
}

function extractSkillPathMatches(text) {
  const out = [];
  if (typeof text !== 'string' || !text) return out;
  const re = /(?:[^\s"'<>|]*\/)?skills\/([a-z0-9][a-z0-9_-]*)\/(SKILL\.md|scripts\/[^\s"'<>|]+)/gi;
  let m;
  while ((m = re.exec(text))) {
    // Ignore internal installer app copy (~/.gskills/app/skills/) — only installed
    // harness skill copies count as skill activation.
    if (/\.gskills\/app\/skills\//i.test(m[0])) continue;
    out.push({ skill: m[1], path: m[0], kind: m[2].startsWith('scripts/') ? 'script' : 'skill_md' });
  }
  return out;
}

function unwrapShellCommand(command) {
  let s = String(command || '').trim();
  const m = /^(?:(?:\/usr)?\/bin\/)?(?:ba|z|da)?sh\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/.exec(s);
  if (m) s = m[2].trim();
  return s;
}

const PASSIVE_CMD_RE = /^(?:(?:env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)*)(?:(?:\/usr)?\/bin\/)?(?:ls|find|tree|stat|test|\[|echo|printf|pwd|dirname|basename|realpath|readlink|which|command|type|true|false)\b/;

function splitShellOn(command, delims) {
  const s = unwrapShellCommand(command);
  if (!s) return [];
  const parts = [];
  let cur = '';
  let quote = null;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === '\\' && quote !== "'") { cur += ch; esc = true; continue; }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    const next = s[i + 1];
    if (delims === 'all' && ((ch === '&' && next === '&') || (ch === '|' && next === '|'))) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    if ((delims === 'all' && (ch === ';' || ch === '|' || ch === '\n')) || (delims === 'stmt' && (ch === ';' || ch === '\n'))) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

// Extracts installed skill path hits only from non-passive shell command segments,
// rejecting passive listings even inside compound chains (e.g. `pwd && ls .../SKILL.md`).
function extractActiveSkillMatchesFromCommand(command) {
  const out = [];
  for (const seg of splitShellOn(command, 'all')) {
    if (PASSIVE_CMD_RE.test(seg)) continue;
    for (const hit of extractSkillPathMatches(seg)) out.push(hit);
  }
  return out;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function addSkillLoad(state, skillName, source, { ignorePins = true } = {}) {
  const name = normalizeSkillName(skillName);
  if (!name) return;
  if (ignorePins && STANDALONE_PINS.has(name)) return;
  if (!state.skillInvocations.includes(name)) state.skillInvocations.push(name);
  if (source && !state.skillSources.has(name)) state.skillSources.set(name, source);
}

function finalizeParse(harness, state, { exitCode = 0, expectedSkill = null, malformedLines = [], empty = false } = {}) {
  const malformed = empty || malformedLines.length > 0;
  let terminalStatus = state.terminalStatus;
  if (malformed) {
    terminalStatus = empty ? 'empty_stream' : 'malformed_jsonl';
  } else if (!terminalStatus) {
    terminalStatus = 'missing_terminal';
  } else if (terminalStatus === 'completed' && exitCode !== 0) {
    terminalStatus = 'nonzero_exit';
  }

  const terminalOk = !malformed && exitCode === 0 && terminalStatus === 'completed';
  const expectedLoaded = expectedSkill ? state.skillInvocations.includes(expectedSkill) : false;
  const skillLoadedFrom = expectedSkill
    ? (state.skillSources.get(expectedSkill) ?? null)
    : (state.skillInvocations.length ? (state.skillSources.get(state.skillInvocations[0]) ?? null) : null);

  return {
    harness,
    ok: terminalOk,
    malformed,
    malformedLineCount: malformedLines.length,
    exitCode,
    terminalStatus,
    terminalOk,
    modelObserved: state.modelObserved,
    skillInvocations: state.skillInvocations,
    expectedSkill,
    expectedLoaded,
    skillLoadedFrom,
    durationMs: state.durationMs,
    numTurns: state.numTurns,
    tokens: state.tokens,
    costStatus: state.costStatus,
    costUsd: state.costUsd,
    hookLatencyMs: state.hookLatencyMs,
    hookDelivered: state.hookDelivered,
    errors: state.errors,
  };
}

export function parseClaudeEvents(rawText, { exitCode = 0, expectedSkill = null } = {}) {
  const { events, malformedLines, empty } = parseJsonlLines(rawText);
  const state = {
    terminalStatus: null,
    modelObserved: null,
    skillInvocations: [],
    skillSources: new Map(),
    durationMs: null,
    numTurns: null,
    tokens: { input: 0, cached_input: 0, output: 0 },
    costStatus: 'unknown',
    costUsd: null,
    hookLatencyMs: null,
    hookDelivered: false,
    errors: [],
  };

  const failedToolUseIds = new Set();
  for (const ev of events) {
    if (ev.type === 'user' && ev.message && Array.isArray(ev.message.content)) {
      for (const block of ev.message.content) {
        if (block?.type === 'tool_result' && block.is_error === true && typeof block.tool_use_id === 'string') {
          failedToolUseIds.add(block.tool_use_id);
        }
      }
    }
  }

  for (const ev of events) {
    if (ev.type === 'system' && ev.subtype === 'init') {
      if (typeof ev.model === 'string' && ev.model) state.modelObserved = ev.model;
    }
    if (ev.type === 'assistant' && ev.message) {
      if (!state.modelObserved && typeof ev.message.model === 'string') {
        state.modelObserved = ev.message.model;
      }
      const content = Array.isArray(ev.message.content) ? ev.message.content : [];
      for (const block of content) {
        if (block?.type !== 'tool_use') continue;
        if (typeof block.id === 'string' && failedToolUseIds.has(block.id)) continue;
        const toolName = String(block.name || '');
        const inp = block.input && typeof block.input === 'object' ? block.input : {};
        if (toolName === 'Skill' && inp.skill) {
          addSkillLoad(state, inp.skill, `Skill(${inp.skill})`);
        } else if (toolName === 'Read' && typeof (inp.file_path || inp.path) === 'string') {
          for (const hit of extractSkillPathMatches(inp.file_path || inp.path)) {
            addSkillLoad(state, hit.skill, hit.path);
          }
        } else if ((toolName === 'Bash' || toolName === 'Shell') && typeof (inp.command || inp.cmd) === 'string') {
          const cmd = inp.command || inp.cmd;
          for (const hit of extractActiveSkillMatchesFromCommand(cmd)) {
            addSkillLoad(state, hit.skill, hit.path);
          }
        }
      }
    }
    if (ev.type === 'result') {
      if (typeof ev.duration_ms === 'number') state.durationMs = ev.duration_ms;
      if (typeof ev.num_turns === 'number') state.numTurns = ev.num_turns;
      if (typeof ev.total_cost_usd === 'number' && Number.isFinite(ev.total_cost_usd)) {
        state.costUsd = ev.total_cost_usd;
        state.costStatus = 'actual';
      }
      if (ev.usage && typeof ev.usage === 'object') {
        const fin = (v) => { const n = Number(v ?? 0); return Number.isFinite(n) && n >= 0 ? n : NaN; };
        state.tokens.input = fin(ev.usage.input_tokens) + fin(ev.usage.cache_creation_input_tokens) + fin(ev.usage.cache_read_input_tokens);
        state.tokens.cached_input = fin(ev.usage.cache_read_input_tokens);
        state.tokens.output = fin(ev.usage.output_tokens);
      }
      if (ev.subtype === 'success' && !ev.is_error) {
        state.terminalStatus = 'completed';
      } else if (ev.subtype === 'error_max_turns') {
        state.terminalStatus = 'max_turns';
        state.errors.push('Claude hit max_turns limit');
      } else if (ev.subtype === 'error_max_budget_usd') {
        state.terminalStatus = 'budget_exceeded';
        state.errors.push('Claude hit max_budget_usd limit');
      } else {
        state.terminalStatus = 'error';
        state.errors.push(String(ev.result || ev.subtype || 'Claude returned error result'));
      }
    }
  }

  return finalizeParse('claude-code', state, { exitCode, expectedSkill, malformedLines, empty });
}

export function parseCodexEvents(rawText, { exitCode = 0, expectedSkill = null, hookLogText = '' } = {}) {
  const { events, malformedLines, empty } = parseJsonlLines(rawText);
  const state = {
    terminalStatus: null,
    modelObserved: null,
    skillInvocations: [],
    skillSources: new Map(),
    durationMs: null,
    numTurns: 0,
    tokens: { input: 0, cached_input: 0, output: 0 },
    costStatus: 'unknown',
    costUsd: null,
    hookLatencyMs: null,
    hookDelivered: false,
    errors: [],
  };

  // Real lane log schema (packages/core/src/resolver/hook-lane.ts):
  // { at, harness, event, outcome, ms, catalogs } — records hook delivery & latency
  // (never counts hook log alone as a model skill execution unless explicit skill list present in fixtures).
  if (hookLogText && typeof hookLogText === 'string') {
    for (const line of hookLogText.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      let row;
      try { row = JSON.parse(t); } catch { continue; }
      const harnessOk = !row.harness || row.harness === 'codex';
      // Real router-hook.mjs -> hook-lane.js writes event: 'user-prompt' (accept legacy 'UserPromptSubmit' too)
      const eventOk = row.event === 'user-prompt' || row.event === 'UserPromptSubmit';
      if (harnessOk && eventOk && (row.outcome === 'delivered' || row.outcome === 'injected')) {
        state.hookDelivered = true;
        const msVal = typeof row.ms === 'number' ? row.ms : (typeof row.latency_ms === 'number' ? row.latency_ms : null);
        if (msVal !== null) state.hookLatencyMs = msVal;
      }
    }
  }

  let sawTurnCompleted = false;
  let sawFailure = false;

  for (const ev of events) {
    if (typeof ev.model === 'string' && ev.model && !state.modelObserved) {
      state.modelObserved = ev.model;
    }
    if (ev.type === 'thread.started' && typeof ev.model === 'string') {
      state.modelObserved = ev.model;
    }
    if (ev.type === 'turn.started') {
      state.numTurns += 1;
    }
    if (ev.type === 'item.completed') {
      const item = ev.item && typeof ev.item === 'object' ? ev.item : {};
      // Strictly inspect tool-call inputs (command / path / file_path / arguments),
      // NEVER assistant message prose or arbitrary stdout.
      const failedExec = typeof item.exit_code === 'number' && item.exit_code !== 0;
      if (!failedExec) {
        if (typeof item.command === 'string') {
          for (const hit of extractActiveSkillMatchesFromCommand(item.command)) {
            const name = normalizeSkillName(hit.skill);
            if (name && !STANDALONE_PINS.has(name)) {
              if (!state.skillInvocations.includes(name)) state.skillInvocations.push(name);
              state.skillSources.set(name, hit.path);
            }
          }
        }
        const pathFields = [item.path, item.file_path].filter((v) => typeof v === 'string');
        for (const pf of pathFields) {
          for (const hit of extractSkillPathMatches(pf)) {
            const name = normalizeSkillName(hit.skill);
            if (name && !STANDALONE_PINS.has(name)) {
              if (!state.skillInvocations.includes(name)) state.skillInvocations.push(name);
              state.skillSources.set(name, hit.path);
            }
          }
        }
      } else if (typeof item.command === 'string' && typeof item.aggregated_output === 'string' && item.aggregated_output) {
        // Multi-statement shell call whose earlier statement read SKILL.md cleanly before a later
        // optional probe (e.g. `command -v qrencode` or `python -c`) exited non-zero: accept ONLY
        // when an earlier (non-final) non-passive statement targeted SKILL.md AND stdout contains
        // that skill's YAML frontmatter `name: <skill>`.
        const stmts = splitShellOn(item.command, 'stmt');
        if (stmts.length > 1) {
          for (let i = 0; i < stmts.length - 1; i++) {
            for (const hit of extractActiveSkillMatchesFromCommand(stmts[i])) {
              if (hit.kind !== 'skill_md') continue;
              const name = normalizeSkillName(hit.skill);
              if (!name || STANDALONE_PINS.has(name)) continue;
              const fmRe = new RegExp('^name:\\s*["\']?' + escapeRegExp(name) + '["\']?\\s*$', 'm');
              if (fmRe.test(item.aggregated_output)) {
                if (!state.skillInvocations.includes(name)) state.skillInvocations.push(name);
                state.skillSources.set(name, hit.path);
              }
            }
          }
        }
      }
    }
    if (ev.type === 'turn.completed') {
      sawTurnCompleted = true;
      if (ev.usage && typeof ev.usage === 'object') {
        const fin = (v) => { const n = Number(v ?? 0); return Number.isFinite(n) && n >= 0 ? n : NaN; };
        state.tokens.input += fin(ev.usage.input_tokens);
        state.tokens.cached_input += fin(ev.usage.cached_input_tokens);
        state.tokens.output += fin(ev.usage.output_tokens);
      }
    }
    if (ev.type === 'turn.failed' || ev.type === 'error') {
      sawFailure = true;
      const msg = ev.error?.message || ev.message || ev.reason || ev.type;
      state.errors.push(String(msg));
    }
  }

  if (sawFailure) {
    state.terminalStatus = state.errors.some((e) => /max.?turns/i.test(e)) ? 'max_turns' : 'error';
  } else if (sawTurnCompleted) {
    state.terminalStatus = 'completed';
  }

  return finalizeParse('codex', state, { exitCode, expectedSkill, malformedLines, empty });
}

export function parseGrokEvents(rawText, { exitCode = 0, expectedSkill = null } = {}) {
  const { events, malformedLines, empty } = parseJsonlLines(rawText);
  const state = {
    terminalStatus: null,
    modelObserved: null,
    skillInvocations: [],
    skillSources: new Map(),
    durationMs: null,
    numTurns: 0,
    tokens: { input: 0, cached_input: 0, output: 0 },
    costStatus: 'unknown',
    costUsd: null,
    hookLatencyMs: null,
    hookDelivered: false,
    errors: [],
  };

  let sawSuccess = false;
  let sawError = false;
  let sawMaxTurns = false;

  for (const ev of events) {
    const modelCand = ev.model || ev.message?.model || ev.result?.model || ev.metadata?.model || ev.data?.model;
    if (typeof modelCand === 'string' && modelCand && !state.modelObserved) {
      state.modelObserved = modelCand;
    }

    if (ev.type === 'turn_start' || ev.type === 'assistant' || ev.type === 'step_start') {
      state.numTurns += 1;
    }

    const usage = ev.usage || ev.message?.usage || ev.result?.usage || ev.stats?.usage;
    if (usage && typeof usage === 'object') {
      const cached = Number(usage.cached_tokens ?? usage.cached_input_tokens ?? usage.cache_read_input_tokens ?? usage.cacheReadTokens ?? 0);
      const baseInp = Number(usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens ?? 0);
      const inp = usage.inputTokens != null ? (baseInp + cached + Number(usage.cacheWriteTokens ?? 0)) : baseInp;
      const out = Number(usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens ?? 0);
      if (inp > state.tokens.input) state.tokens.input = inp;
      if (out > state.tokens.output) state.tokens.output = out;
      if (cached > state.tokens.cached_input) state.tokens.cached_input = cached;
    }
    const costCand = ev.total_cost_usd ?? ev.cost_usd ?? ev.result?.total_cost_usd ?? ev.stats?.cost_usd;
    if (typeof costCand === 'number' && Number.isFinite(costCand)) {
      state.costUsd = costCand;
      state.costStatus = 'actual';
    }
    const durCand = ev.duration_ms ?? ev.result?.duration_ms ?? ev.stats?.duration_ms;
    if (typeof durCand === 'number' && Number.isFinite(durCand)) {
      state.durationMs = durCand;
    }

    // Strictly inspect Grok tool-call inputs (readToolCall.args.path / readToolCall.path,
    // shellToolCall.args.command / shellToolCall.command, explicit tool_use blocks),
    // NEVER assistant message prose or command stdout!
    const eventType = String(ev.type || '').toLowerCase();
    const tc = ev.tool_call || ev.toolCall || null;
    if (eventType === 'tool_call' || tc || ev.readToolCall || ev.shellToolCall) {
      const readCall = tc?.readToolCall || ev.readToolCall;
      const shellCall = tc?.shellToolCall || ev.shellToolCall;
      const readFailed = Boolean(readCall?.result?.error);
      const shellFailed = Boolean(shellCall?.result?.error);
      if (readCall && !readFailed) {
        const p = readCall.args?.path || readCall.path || readCall.file_path;
        if (typeof p === 'string') {
          for (const hit of extractSkillPathMatches(p)) {
            addSkillLoad(state, hit.skill, hit.path);
          }
        }
      }
      if (shellCall && !shellFailed) {
        const cmd = shellCall.args?.command || shellCall.command;
        if (typeof cmd === 'string') {
          for (const hit of extractActiveSkillMatchesFromCommand(cmd)) {
            addSkillLoad(state, hit.skill, hit.path);
          }
        }
      }
      const explicitSkill = tc?.skill || ev.skill;
      if (typeof explicitSkill === 'string' && explicitSkill) {
        addSkillLoad(state, explicitSkill, `grok:${explicitSkill}`);
      }
    }
    // Also check Anthropic-style tool_use blocks inside assistant messages (ignoring plain text blocks!)
    if (Array.isArray(ev.message?.content)) {
      for (const block of ev.message.content) {
        if (block?.type !== 'tool_use') continue;
        const inp = block.input && typeof block.input === 'object' ? block.input : {};
        if (block.name === 'Skill' && typeof inp.skill === 'string') {
          addSkillLoad(state, inp.skill, `Skill(${inp.skill})`);
        } else if (typeof (inp.path || inp.file_path) === 'string') {
          for (const hit of extractSkillPathMatches(inp.path || inp.file_path)) {
            addSkillLoad(state, hit.skill, hit.path);
          }
        } else if (typeof inp.command === 'string') {
          for (const hit of extractActiveSkillMatchesFromCommand(inp.command)) {
            addSkillLoad(state, hit.skill, hit.path);
          }
        }
      }
    }

    const subtype = String(ev.subtype || '').toLowerCase();
    const reason = String(ev.reason || ev.stop_reason || ev.finish_reason || ev.error?.code || '').toLowerCase();
    const errText = String(ev.error?.message || (typeof ev.error === 'string' ? ev.error : '') || ev.message?.error || '');

    if (
      subtype.includes('max_turns') ||
      reason.includes('max_turns') ||
      reason.includes('max_steps') ||
      /max[-_ ]?turns/i.test(errText)
    ) {
      sawMaxTurns = true;
      state.errors.push(errText || 'Grok hit max_turns limit');
    } else if (ev.is_error === true || eventType === 'error' || eventType === 'run_failed' || subtype === 'error' || Boolean(ev.error)) {
      sawError = true;
      state.errors.push(errText || subtype || eventType || 'Grok error event');
    } else if (
      (eventType === 'result' && (subtype === 'success' || (!subtype && !ev.is_error))) ||
      eventType === 'done' ||
      eventType === 'complete' ||
      eventType === 'completed' ||
      eventType === 'run_complete' ||
      eventType === 'run.completed' ||
      eventType === 'turn_complete' ||
      ev.status === 'completed'
    ) {
      sawSuccess = true;
    }
  }

  if (sawMaxTurns) state.terminalStatus = 'max_turns';
  else if (sawError) state.terminalStatus = 'error';
  else if (sawSuccess) state.terminalStatus = 'completed';

  return finalizeParse('grok', state, { exitCode, expectedSkill, malformedLines, empty });
}

export function parseMuseEvents(rawText, { exitCode = 0, expectedSkill = null } = {}) {
  const { events, malformedLines, empty } = parseJsonlLines(rawText);
  const state = {
    terminalStatus: null,
    modelObserved: null,
    skillInvocations: [],
    skillSources: new Map(),
    durationMs: null,
    numTurns: 0,
    tokens: { input: 0, cached_input: 0, output: 0 },
    costStatus: 'unknown',
    costUsd: null,
    hookLatencyMs: null,
    hookDelivered: false,
    errors: [],
  };

  let firstTs = null;
  let lastTs = null;
  let sawCompleted = false;
  let sawFailed = false;
  let sawMaxSteps = false;

  for (const ev of events) {
    if (typeof ev.recorded_at === 'number') {
      if (firstTs === null) firstTs = ev.recorded_at;
      lastTs = ev.recorded_at;
    }
    const ptype = String(ev.payload_type || ev.type || '');
    const payload = ev.payload && typeof ev.payload === 'object' ? ev.payload : ev;

    if (ptype === 'run.usage' && Array.isArray(payload.models)) {
      let inSum = 0, cacheSum = 0, outSum = 0;
      for (const m of payload.models) {
        if (typeof m.model === 'string' && m.model && !state.modelObserved) {
          state.modelObserved = m.model;
        }
        inSum += Number(m.input_tokens ?? 0);
        cacheSum += Number(m.cached_tokens ?? 0);
        outSum += Number(m.output_tokens ?? 0);
        if (typeof m.calls === 'number') state.numTurns = Math.max(state.numTurns, m.calls);
      }
      state.tokens.input = Math.max(state.tokens.input, inSum);
      state.tokens.cached_input = Math.max(state.tokens.cached_input, cacheSum);
      state.tokens.output = Math.max(state.tokens.output, outSum);
    }

    // Strictly inspect Muse skill-loader tags (<read-skill-result name="...">) and
    // explicit tool-call arguments — never arbitrary assistant prose!
    if (ptype.startsWith('tool.') || ptype.includes('skill')) {
      const outputStr = typeof payload.output === 'string'
        ? payload.output
        : (typeof payload.result === 'string' ? payload.result : (typeof payload.content === 'string' ? payload.content : ''));
      if (outputStr) {
        const readSkillRe = /<read-skill-result\b[^>]*\bname=["']([^"']+)["']/gi;
        let m;
        while ((m = readSkillRe.exec(outputStr))) {
          addSkillLoad(state, m[1], `muse:read-skill(${m[1]})`);
        }
      }
      if (typeof payload.skill === 'string' && payload.skill) {
        addSkillLoad(state, payload.skill, `muse:${payload.skill}`);
      }
      if (typeof payload.tool_name === 'string' && /skill/i.test(payload.tool_name) && payload.arguments?.name) {
        addSkillLoad(state, payload.arguments.name, `muse:${payload.tool_name}(${payload.arguments.name})`);
      }
      const argPath = payload.arguments?.path || payload.arguments?.file_path || payload.path;
      if (typeof argPath === 'string') {
        for (const hit of extractSkillPathMatches(argPath)) {
          addSkillLoad(state, hit.skill, hit.path);
        }
      }
      const argCmd = payload.arguments?.command || payload.command;
      if (typeof argCmd === 'string') {
        for (const hit of extractActiveSkillMatchesFromCommand(argCmd)) {
          addSkillLoad(state, hit.skill, hit.path);
        }
      }
    }

    if (ptype === 'run.terminal.completed' || payload.terminal === 'completed') {
      const reason = String(payload.reason || '').toLowerCase();
      if (reason.includes('max_step') || reason.includes('max_turn')) {
        sawMaxSteps = true;
        state.errors.push(String(payload.reason));
      } else {
        sawCompleted = true;
      }
    } else if (
      ptype === 'run.terminal.failed' ||
      ptype === 'run.terminal.cancelled' ||
      ptype === 'run.terminal.error' ||
      payload.terminal === 'failed' ||
      payload.terminal === 'cancelled' ||
      payload.terminal === 'error'
    ) {
      const reason = String(payload.reason || payload.error || ptype);
      if (/max[_ -]?(?:model[_ -]?)?(?:steps|turns)/i.test(reason)) {
        sawMaxSteps = true;
      } else {
        sawFailed = true;
      }
      state.errors.push(reason);
    }
  }

  if (firstTs !== null && lastTs !== null && lastTs >= firstTs) {
    state.durationMs = Math.round((lastTs - firstTs) / 1000);
  }

  if (sawMaxSteps) state.terminalStatus = 'max_turns';
  else if (sawFailed) state.terminalStatus = 'error';
  else if (sawCompleted) state.terminalStatus = 'completed';

  return finalizeParse('muse', state, { exitCode, expectedSkill, malformedLines, empty });
}

function stripAnsi(s) {
  return String(s ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

/**
 * Line-by-line stdout parser for `hermes hooks doctor`.
 * Never trusts exit code 0 alone: fails on any ✗/✘/error marker, non-zero issue
 * count, unapproved hook warning, empty output, or "No shell hooks configured"
 * when hooks are expected.
 */
export function parseHermesHooksDoctor(stdout, { expectHooks = true, exitCode = 0, stderr = '' } = {}) {
  const cleanOut = stripAnsi(stdout).replace(/\r\n/g, '\n');
  const cleanErr = stripAnsi(stderr).replace(/\r\n/g, '\n');
  const outLines = cleanOut.split('\n').map((l) => l.trim()).filter(Boolean);
  const errLines = cleanErr.split('\n').map((l) => l.trim()).filter(Boolean);
  const lines = [...outLines, ...errLines];
  const errors = [];
  const warnings = [];
  let passedChecks = 0;

  if (typeof exitCode === 'number' && exitCode !== 0) {
    errors.push(`hermes hooks doctor exited ${exitCode}`);
  }

  if (outLines.length === 0) {
    errors.push('empty hermes hooks doctor output');
  }

  const classifyErrorLine = (line) => {
    if (expectHooks && /no\s+shell\s+hooks\s+configured/i.test(line)) return true;
    if (/[✗✘✖]|\b(?:FAIL|FAILED|ERROR|TRACEBACK|EXCEPTION)\b/i.test(line)) return true;
    if (/\b([1-9]\d*)\s+(?:issues?|errors?|failures?|problems?)\b/i.test(line)) return true;
    if (/\b(?:not\s+in\s+allowlist|unapproved|revoked|missing\s+script|not\s+executable)\b/i.test(line)) return true;
    return false;
  };

  for (const line of outLines) {
    if (classifyErrorLine(line)) {
      errors.push(line);
      continue;
    }
    if (/[⚠!]|\bWARN(?:ING)?\b/i.test(line)) {
      warnings.push(line);
    }
    if (/[✓✔]|\b(?:OK|PASS|PASSED|0\s+issues?|all\s+checks\s+passed|approved)\b/i.test(line)) {
      passedChecks += 1;
    }
  }

  for (const line of errLines) {
    if (classifyErrorLine(line)) {
      errors.push(`stderr: ${line}`);
    } else if (/[⚠!]|\bWARN(?:ING)?\b/i.test(line)) {
      warnings.push(`stderr: ${line}`);
    }
  }

  if (expectHooks && errors.length === 0 && passedChecks === 0) {
    errors.push('no passing hook checks observed in hermes hooks doctor output');
  }

  return {
    ok: errors.length === 0,
    code: errors.length === 0 ? null : 'HP_HOOKS_DOCTOR_FAILED',
    passedChecks,
    errors,
    warnings,
    lines,
  };
}

function finiteNonNeg(v) {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}

function extractUsageTuple(usageObj) {
  if (!usageObj || typeof usageObj !== 'object') return null;
  const hasAny = ['input', 'input_tokens', 'prompt_tokens', 'output', 'output_tokens', 'completion_tokens', 'cache_read', 'cached_input', 'cache_read_input_tokens', 'cached_tokens', 'cache_write', 'cache_creation_input_tokens', 'cache_write_input_tokens']
    .some((k) => usageObj[k] !== undefined && usageObj[k] !== null);
  if (!hasAny) return null;
  const input = finiteNonNeg(usageObj.input ?? usageObj.input_tokens ?? usageObj.prompt_tokens);
  const cache_read = finiteNonNeg(usageObj.cache_read ?? usageObj.cached_input ?? usageObj.cache_read_input_tokens ?? usageObj.cached_tokens);
  const cache_write = finiteNonNeg(usageObj.cache_write ?? usageObj.cache_creation_input_tokens ?? usageObj.cache_write_input_tokens);
  const output = finiteNonNeg(usageObj.output ?? usageObj.output_tokens ?? usageObj.completion_tokens);
  if ([input, cache_read, cache_write, output].some((n) => Number.isNaN(n))) {
    return { invalid: true };
  }
  return { invalid: false, input, cache_read, cached_input: cache_read, cache_write, output, total: input + cache_read + cache_write + output };
}

function isToolResultErrorPayload(contentStr, rawVal) {
  const inspectObj = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    if (obj.ok === false || obj.success === false || obj.is_error === true) return true;
    if (typeof obj.status === 'string' && /^(?:error|failed|denied|not_found)$/i.test(obj.status.trim())) return true;
    if (typeof obj.error === 'string' && obj.error.trim().length > 0) return true;
    if (obj.error && typeof obj.error === 'object') return true;
    if (typeof obj.exit_code === 'number' && obj.exit_code !== 0) return true;
    return false;
  };
  if (rawVal && typeof rawVal === 'object' && inspectObj(rawVal)) return true;
  if (!contentStr || typeof contentStr !== 'string') return false;
  const trimmed = contentStr.trim();
  if (/Skill ['"][^'"]+['"] not found/i.test(trimmed)) return true;
  if (trimmed.startsWith('{')) {
    try {
      if (inspectObj(JSON.parse(trimmed))) return true;
    } catch {}
  }
  return false;
}

function isBrainQueryToolCall(toolName, args) {
  const t = String(toolName || '').toLowerCase();
  if (/(?:^|[:/.__-])gbrain(?:[:/.__-]+)(?:query|search|get_page|get|recall|list_pages|context_pack|context|timeline|entity|traverse_graph)\b/.test(t)) {
    return true;
  }
  if (t === 'terminal' || t === 'bash' || t === 'shell' || t === 'run_command') {
    const cmd = String(args?.command || args?.cmd || '');
    if (/(?:^|\s)(?:--help|-h|help|--version|-V)\b/.test(cmd)) return false;
    if (/\bgbrain\s+(?:query|search|get|page|recall|context|list)\b/i.test(cmd)) return true;
  }
  return false;
}

/**
 * Strict parser for `hermes chat --oneshot --format stream-json`.
 *
 * Explicitly distinguishes:
 * - malformed_jsonl / empty_stream (HP_EVENT_MALFORMED)
 * - timeout_incomplete (HP_TIMEOUT_INCOMPLETE)
 * - missing_result_event (HP_MISSING_RESULT_EVENT)
 * - unknown_spend_zero_tokens (non-empty response with 0 total tokens -> halts budget accounting)
 * - max_turns / error / nonzero_exit / completed
 *
 * Tracks skill activation strictly from structured tool calls (`skill_view`,
 * `read_file` on SKILL.md, and active `terminal` commands) whose tool_result
 * succeeded (never assistant prose).
 */
export function parseHermesEvents(rawText, {
  exitCode = 0,
  expectedSkill = null,
  timedOut = false,
  hookLogText = null,
} = {}) {
  const { events, malformedLines, empty } = parseJsonlLines(rawText);
  const state = {
    terminalStatus: null,
    modelObserved: null,
    skillInvocations: [],
    skillSources: new Map(),
    brainQueries: [],
    brainQueryOutputs: [],
    requestUsages: [],
    requestUsageIncomplete: false,
    unconfirmedToolCalls: [],
    durationMs: null,
    numTurns: 0,
    tokens: { input: 0, cached_input: 0, cache_read: 0, cache_write: 0, output: 0, total: 0 },
    costStatus: 'unknown',
    costUsd: null,
    hookLatencyMs: null,
    hookDelivered: false,
    errors: [],
  };

  if (hookLogText) {
    const hLogs = parseJsonlLines(hookLogText);
    for (const row of hLogs.events) {
      if (row.harness && row.harness !== 'hermes') continue;
      if (typeof row.ms === 'number' && Number.isFinite(row.ms)) {
        state.hookLatencyMs = Math.max(state.hookLatencyMs ?? 0, row.ms);
      }
      if (row.outcome === 'delivered' || row.injected || row.emitted || row.delivered || (Array.isArray(row.skills) && row.skills.length > 0)) {
        state.hookDelivered = true;
      }
    }
  }

  // First pass: positively index every tool_result by tool_call_id.
  // A tool_call earns recall or brain-query credit ONLY when joined by ID to an
  // explicit, non-errored tool_result (unconfirmed or missing results never count).
  const callResults = new Map();
  for (const ev of events) {
    const etype = String(ev.type || '');
    if (etype === 'tool_result' || etype === 'tool.result' || etype === 'tool_output') {
      const cid = ev.tool_call_id || ev.call_id || ev.id;
      if (typeof cid !== 'string' || !cid) continue;
      const rawPayload = ev.output ?? ev.result ?? ev.content;
      const contentStr = typeof rawPayload === 'string'
        ? rawPayload
        : (rawPayload && typeof rawPayload === 'object' ? JSON.stringify(rawPayload) : '');
      const errored = Boolean(
        ev.is_error === true ||
        ev.error ||
        ev.ok === false ||
        (typeof ev.exit_code === 'number' && ev.exit_code !== 0) ||
        isToolResultErrorPayload(contentStr, rawPayload),
      );
      callResults.set(cid, { ok: !errored, output: contentStr });
    }
  }

  let sawResult = false;
  let sawError = false;
  let sawMaxTurns = false;
  let hasNonEmptyResponse = false;
  let invalidTokens = false;
  const streamRequestUsages = [];
  let streamRequestUsageInvalid = false;
  let terminalRequestUsages = null;
  let terminalRequestUsageInvalid = false;

  const inspectToolCall = (name, rawArgs, callId) => {
    const toolName = String(name || '');
    const res = typeof callId === 'string' && callId ? callResults.get(callId) : null;
    if (!res || !res.ok) {
      if (!res) state.unconfirmedToolCalls.push({ name: toolName, id: callId || null });
      return;
    }
    let args = rawArgs;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { args = { raw: args }; }
    }
    args = args && typeof args === 'object' ? args : {};
    const tLower = toolName.toLowerCase();

    if (tLower === 'skill_view') {
      const sk = args.name || args.skill || args.skill_name;
      if (typeof sk === 'string' && sk.trim()) {
        addSkillLoad(state, sk, `hermes:skill_view(${sk.trim()})`);
      }
    } else if (tLower === 'read_file' || tLower === 'read' || tLower === 'view_file') {
      const p = args.path || args.file_path || args.filename;
      if (typeof p === 'string') {
        for (const hit of extractSkillPathMatches(p)) {
          addSkillLoad(state, hit.skill, hit.path);
        }
      }
    } else if (tLower === 'terminal' || tLower === 'bash' || tLower === 'shell' || tLower === 'run_command') {
      const cmd = args.command || args.cmd;
      if (typeof cmd === 'string') {
        for (const hit of extractActiveSkillMatchesFromCommand(cmd)) {
          addSkillLoad(state, hit.skill, hit.path);
        }
      }
    }

    if (isBrainQueryToolCall(toolName, args)) {
      state.brainQueries.push(toolName);
      state.brainQueryOutputs.push(res.output || '');
    }
  };

  for (const ev of events) {
    const etype = String(ev.type || '');
    if (typeof ev.model === 'string' && ev.model && !state.modelObserved) {
      state.modelObserved = ev.model;
    }
    if (ev.session && typeof ev.session.model === 'string' && !state.modelObserved) {
      state.modelObserved = ev.session.model;
    }

    if (etype === 'tool_call' || etype === 'tool.call' || etype === 'tool_use') {
      hasNonEmptyResponse = true;
      state.numTurns += 1;
      inspectToolCall(ev.name || ev.tool_name || ev.tool, ev.arguments ?? ev.input ?? ev.args, ev.tool_call_id || ev.call_id || ev.id);
    }

    if (etype === 'turn' || etype === 'response' || etype === 'llm_usage' || etype === 'usage' || etype === 'assistant' || etype === 'message') {
      const rawReqU = ev.tokens ?? ev.usage ?? ev.message?.usage;
      if (rawReqU !== undefined && rawReqU !== null) {
        const reqU = extractUsageTuple(rawReqU);
        if (!reqU || reqU.invalid) {
          streamRequestUsageInvalid = true;
        } else if (reqU.total > 0) {
          streamRequestUsages.push(reqU);
        }
      }
    }

    if (etype === 'assistant' || etype === 'message' || etype === 'text' || etype === 'delta') {
      const txt = typeof ev.text === 'string' ? ev.text : (typeof ev.content === 'string' ? ev.content : '');
      if (txt.trim()) hasNonEmptyResponse = true;
      const toolCalls = Array.isArray(ev.tool_calls) ? ev.tool_calls : (Array.isArray(ev.message?.tool_calls) ? ev.message.tool_calls : []);
      for (const tc of toolCalls) {
        hasNonEmptyResponse = true;
        inspectToolCall(tc.name || tc.function?.name, tc.arguments ?? tc.function?.arguments ?? tc.input, tc.id);
      }
      const blocks = Array.isArray(ev.message?.content) ? ev.message.content : (Array.isArray(ev.content) ? ev.content : []);
      for (const blk of blocks) {
        if (blk?.type === 'text' && typeof blk.text === 'string' && blk.text.trim()) hasNonEmptyResponse = true;
        if (blk?.type === 'tool_use') {
          hasNonEmptyResponse = true;
          inspectToolCall(blk.name, blk.input, blk.id);
        }
      }
    }

    if (etype === 'error') {
      sawError = true;
      const msg = ev.error?.message || ev.message || ev.reason || 'hermes stream error';
      state.errors.push(String(msg));
    }

    if (etype === 'result') {
      sawResult = true;
      if (typeof ev.model === 'string' && ev.model) state.modelObserved = ev.model;
      if (typeof ev.duration_ms === 'number' && Number.isFinite(ev.duration_ms)) state.durationMs = ev.duration_ms;
      if (typeof ev.num_turns === 'number' && Number.isFinite(ev.num_turns)) state.numTurns = ev.num_turns;
      else if (typeof ev.turns === 'number' && Number.isFinite(ev.turns)) state.numTurns = ev.turns;

      const respStr = typeof ev.response === 'string'
        ? ev.response
        : (typeof ev.text === 'string' ? ev.text : (typeof ev.result === 'string' ? ev.result : ''));
      if (respStr.trim()) hasNonEmptyResponse = true;

      const perTurnList = Array.isArray(ev.per_turn_usage)
        ? ev.per_turn_usage
        : (Array.isArray(ev.turns_usage) ? ev.turns_usage : (Array.isArray(ev.requests) ? ev.requests : null));
      if (perTurnList) {
        terminalRequestUsages = [];
        terminalRequestUsageInvalid = false;
        for (const item of perTurnList) {
          const reqU = extractUsageTuple(item?.tokens ?? item?.usage ?? item);
          if (!reqU || reqU.invalid || reqU.total === 0) {
            terminalRequestUsageInvalid = true;
          } else {
            terminalRequestUsages.push(reqU);
          }
        }
      }

      const usage = (ev.tokens && typeof ev.tokens === 'object')
        ? ev.tokens
        : ((ev.usage && typeof ev.usage === 'object') ? ev.usage : null);
      if (usage) {
        const u = extractUsageTuple(usage);
        if (u?.invalid) {
          invalidTokens = true;
          state.errors.push('non-finite or negative token counts in result event');
        } else if (u) {
          state.tokens.input = u.input;
          state.tokens.cached_input = u.cache_read;
          state.tokens.cache_read = u.cache_read;
          state.tokens.cache_write = u.cache_write;
          state.tokens.output = u.output;
          state.tokens.total = u.total;
        }
      }

      // Accept total_cost_usd === 0 as actual ONLY when tokens.total === 0;
      // a $0 report alongside nonzero tokens leaves costStatus unknown so
      // budget accounting falls back to model pricing / conservative penalty.
      if (typeof ev.total_cost_usd === 'number' && Number.isFinite(ev.total_cost_usd)) {
        if (ev.total_cost_usd > 0 || (ev.total_cost_usd === 0 && state.tokens.total === 0)) {
          state.costUsd = ev.total_cost_usd;
          state.costStatus = 'actual';
        }
      }

      const stop = String(ev.stop_reason || ev.subtype || ev.status || '').toLowerCase();
      if (stop.includes('max_turn') || stop.includes('max_iter') || stop.includes('iteration_cap')) {
        sawMaxTurns = true;
        state.errors.push(stop || 'max_turns');
      } else if (ev.is_error === true || ev.error || stop === 'error' || stop === 'failed') {
        sawError = true;
        state.errors.push(String(ev.error?.message || ev.error || ev.message || 'hermes result error'));
      }
    }
  }

  let errorCode = null;
  let spendUnknown = false;
  if (timedOut) {
    state.terminalStatus = 'timeout_incomplete';
    errorCode = 'HP_TIMEOUT_INCOMPLETE';
    spendUnknown = true;
    state.errors.push('timed out before Hermes emitted a final result event');
  } else if (empty || malformedLines.length > 0) {
    errorCode = 'HP_EVENT_MALFORMED';
    spendUnknown = true;
  } else if (!sawResult) {
    state.terminalStatus = 'missing_result_event';
    errorCode = 'HP_MISSING_RESULT_EVENT';
    spendUnknown = true;
    state.errors.push('Hermes stream ended without a terminal result event');
  } else if (sawMaxTurns) {
    state.terminalStatus = 'max_turns';
  } else if (sawError) {
    state.terminalStatus = 'error';
  } else if (invalidTokens) {
    state.terminalStatus = 'invalid_tokens';
    errorCode = 'HP_EVENT_MALFORMED';
    spendUnknown = true;
  } else if (hasNonEmptyResponse && state.tokens.total === 0) {
    // Reject tokens.total === 0 on a non-empty response as unknown spend so
    // conservative budget accounting halts instead of silently charging $0.
    state.terminalStatus = 'unknown_spend_zero_tokens';
    errorCode = 'HP_EVENT_MALFORMED';
    spendUnknown = true;
    state.errors.push('Hermes returned a non-empty response with 0 total tokens (treated as unknown spend)');
  } else {
    state.terminalStatus = 'completed';
  }

  const useTerminalReqs = terminalRequestUsages !== null;
  state.requestUsages = useTerminalReqs ? terminalRequestUsages : streamRequestUsages;
  state.requestUsageIncomplete = useTerminalReqs ? terminalRequestUsageInvalid : streamRequestUsageInvalid;

  const base = finalizeParse('hermes', state, { exitCode, expectedSkill, malformedLines, empty });
  return {
    ...base,
    errorCode,
    spendUnknown,
    hasNonEmptyResponse,
    brainQueries: state.brainQueries,
    brainQueryOutputs: state.brainQueryOutputs,
    requestUsages: state.requestUsages,
    requestUsageIncomplete: state.requestUsageIncomplete,
    unconfirmedToolCalls: state.unconfirmedToolCalls,
  };
}

export function parseHarnessEvents(harness, rawText, opts = {}) {
  const id = normalizeHarnessId(harness);
  if (id === 'claude-code') return parseClaudeEvents(rawText, opts);
  if (id === 'codex') return parseCodexEvents(rawText, opts);
  if (id === 'grok') return parseGrokEvents(rawText, opts);
  if (id === 'muse') return parseMuseEvents(rawText, opts);
  if (id === 'hermes') return parseHermesEvents(rawText, opts);
  throw new Error(`Unsupported harness parser: ${harness}`);
}
