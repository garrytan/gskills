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
    out.push({ skill: m[1], path: m[0], kind: m[2].startsWith('scripts/') ? 'script' : 'skill_md' });
  }
  return out;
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
    errors: [],
  };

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
        const toolName = String(block.name || '');
        const inp = block.input && typeof block.input === 'object' ? block.input : {};
        if (toolName === 'Skill' && inp.skill) {
          addSkillLoad(state, inp.skill, `Skill(${inp.skill})`);
        } else {
          const textFields = [inp.file_path, inp.path, inp.command, inp.cmd].filter((v) => typeof v === 'string');
          for (const tf of textFields) {
            for (const hit of extractSkillPathMatches(tf)) {
              addSkillLoad(state, hit.skill, hit.path);
            }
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
        state.tokens.input = Number(ev.usage.input_tokens ?? 0) + Number(ev.usage.cache_creation_input_tokens ?? 0) + Number(ev.usage.cache_read_input_tokens ?? 0);
        state.tokens.cached_input = Number(ev.usage.cache_read_input_tokens ?? 0);
        state.tokens.output = Number(ev.usage.output_tokens ?? 0);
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
    errors: [],
  };

  // Inspect optional hook delivery log written during this trial
  if (hookLogText && typeof hookLogText === 'string') {
    for (const line of hookLogText.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      let row;
      try { row = JSON.parse(t); } catch { continue; }
      if (row.outcome === 'delivered' || row.outcome === 'injected') {
        if (typeof row.latency_ms === 'number') state.hookLatencyMs = row.latency_ms;
        const lists = [row.delivered, row.skills, row.matched, row.selected].filter(Array.isArray);
        for (const list of lists) {
          for (const entry of list) {
            const name = typeof entry === 'string' ? entry : (entry?.name || entry?.skill || entry?.id);
            addSkillLoad(state, name, 'codex:UserPromptSubmit-hook');
          }
        }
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
    if (ev.type === 'item.completed' || ev.type === 'item.started') {
      const item = ev.item && typeof ev.item === 'object' ? ev.item : {};
      const fields = [item.command, item.path, item.file_path, item.arguments, item.aggregated_output].filter((v) => typeof v === 'string');
      for (const f of fields) {
        for (const hit of extractSkillPathMatches(f)) {
          // Prefer exact SKILL.md or script path over hook-only marker
          const name = normalizeSkillName(hit.skill);
          if (name && !STANDALONE_PINS.has(name)) {
            if (!state.skillInvocations.includes(name)) state.skillInvocations.push(name);
            state.skillSources.set(name, hit.path);
          }
        }
      }
    }
    if (ev.type === 'turn.completed') {
      sawTurnCompleted = true;
      if (ev.usage && typeof ev.usage === 'object') {
        state.tokens.input += Number(ev.usage.input_tokens ?? 0);
        state.tokens.cached_input += Number(ev.usage.cached_input_tokens ?? 0);
        state.tokens.output += Number(ev.usage.output_tokens ?? 0);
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

function collectStringsFromUnknown(node, out = [], depth = 0) {
  if (depth > 6 || node == null) return out;
  if (typeof node === 'string') {
    if (node.includes('skills/')) out.push(node);
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectStringsFromUnknown(item, out, depth + 1);
    return out;
  }
  if (typeof node === 'object') {
    for (const v of Object.values(node)) collectStringsFromUnknown(v, out, depth + 1);
  }
  return out;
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

    // Usage / cost extraction across Grok native and OpenRouter stream-json shapes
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

    // Tool call / skill load detection (Grok emits readToolCall, shellToolCall, tool_call, etc.)
    const eventType = String(ev.type || '').toLowerCase();
    const isToolish =
      eventType.includes('tool') ||
      Boolean(ev.tool_call || ev.toolCall || ev.readToolCall || ev.shellToolCall || ev.tool_calls || ev.message?.content);
    if (isToolish) {
      for (const s of collectStringsFromUnknown(ev)) {
        for (const hit of extractSkillPathMatches(s)) {
          addSkillLoad(state, hit.skill, hit.path);
        }
      }
      // Also check explicit skill tool invocation if present
      const explicitSkill = ev.skill || ev.tool_call?.skill || ev.toolCall?.skill || ev.input?.skill;
      if (typeof explicitSkill === 'string' && explicitSkill) {
        addSkillLoad(state, explicitSkill, `grok:${explicitSkill}`);
      }
    }

    // Terminal state detection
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

    // Skill loads in Muse tool events: <read-skill-result name="qr-code" ...> or tool.call / skills/<name>/SKILL.md
    if (ptype.startsWith('tool.') || ptype.includes('skill') || ptype.includes('item')) {
      const serialized = JSON.stringify(payload);
      const readSkillRe = /<read-skill-result\b[^>]*\bname=(?:\\"|["'])([^"'\\]+)(?:\\"|["'])/gi;
      let m;
      while ((m = readSkillRe.exec(serialized))) {
        addSkillLoad(state, m[1], `muse:read-skill(${m[1]})`);
      }
      if (typeof payload.skill === 'string' && payload.skill) {
        addSkillLoad(state, payload.skill, `muse:${payload.skill}`);
      }
      if (typeof payload.tool_name === 'string' && /skill/i.test(payload.tool_name) && payload.arguments?.name) {
        addSkillLoad(state, payload.arguments.name, `muse:${payload.tool_name}(${payload.arguments.name})`);
      }
      for (const s of collectStringsFromUnknown(payload)) {
        for (const hit of extractSkillPathMatches(s)) {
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
    // Muse recorded_at is microseconds
    state.durationMs = Math.round((lastTs - firstTs) / 1000);
  }

  if (sawMaxSteps) state.terminalStatus = 'max_turns';
  else if (sawFailed) state.terminalStatus = 'error';
  else if (sawCompleted) state.terminalStatus = 'completed';

  return finalizeParse('muse', state, { exitCode, expectedSkill, malformedLines, empty });
}

export function parseHarnessEvents(harness, rawText, opts = {}) {
  const id = normalizeHarnessId(harness);
  if (id === 'claude-code') return parseClaudeEvents(rawText, opts);
  if (id === 'codex') return parseCodexEvents(rawText, opts);
  if (id === 'grok') return parseGrokEvents(rawText, opts);
  if (id === 'muse') return parseMuseEvents(rawText, opts);
  throw new Error(`Unsupported harness parser: ${harness}`);
}
