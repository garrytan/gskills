// What one model call cost: the provider's own figure when the log has it, otherwise tokens times the dated price list.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const LIST = fileURLToPath(new URL('../prices.json', import.meta.url));
const KEYS = ['input', 'output', 'cache_read', 'cache_write', 'cache_write_1h', 'cache_write_12h'];

export function modelKey(model) {
  return String(model ?? '').toLowerCase().replace(/^.*\//, '').replace(/^global\.anthropic\./, '')
    .replace(/\[1m\]$/, '').replace(/[-@](20\d{6}|20\d\d-\d\d-\d\d)$/, '').replace(/(\d)\.(\d)/g, '$1-$2');
}

export function loadPrices(extraFile = null, freeModels = []) {
  const list = JSON.parse(fs.readFileSync(LIST, 'utf8'));
  const models = { ...list.models };
  if (extraFile) {
    const extra = JSON.parse(fs.readFileSync(extraFile, 'utf8'));
    if (!extra.models) throw new Error(`${extraFile} has no "models"`);
    for (const [name, row] of Object.entries(extra.models)) models[modelKey(name)] = row;
  }
  for (const [name, row] of Object.entries(models)) {
    for (const part of [row, row.over, row.then].filter(Boolean)) {
      for (const key of KEYS) {
        if (part[key] !== undefined && !(typeof part[key] === 'number' && part[key] >= 0)) throw new Error(`price ${name}.${key} is not a number`);
      }
    }
  }
  return { asOf: list.as_of, extraFile, models, free: new Set(freeModels.map((m) => m.toLowerCase())) };
}

// A call: {id, model, at, input, output, cacheRead, cacheWrite, cacheWrite1h, cacheWrite12h, webSearches, tier, speed, geo, reported, programCost, programTotal, summed}
// `summed` marks a row that adds up several calls, so its prompt size says nothing about one call.
export function priceCall(call, prices) {
  if (call.reported !== undefined) return { cost: call.reported, basis: 'reported', input: call.reportedParts?.input, output: call.reportedParts?.output };
  if (call.programTotal !== undefined) {
    // OpenClaw has no price for a cache write on some OpenAI models and adds it as $0, so its own total is then too low.
    const own = call.cacheWrite > 0 && /^gpt-/.test(modelKey(call.model)) ? priceCall({ ...call, programTotal: undefined }, prices) : null;
    return own?.cost > call.programTotal * 1.01 ? own : { cost: call.programTotal, basis: 'program' };
  }
  const missing = (why) => (call.programCost > 0 ? { cost: call.programCost, basis: 'program' } : { cost: null, why });
  const tokens = [call.input, call.output, call.cacheRead, call.cacheWrite].map((n) => n ?? 0);
  if (!tokens.some((n) => n > 0) && !call.webSearches) return { cost: 0, basis: 'calculated', input: 0, output: 0 };
  const name = String(call.model ?? 'unknown model');
  if (prices.free.has(name.toLowerCase()) || prices.free.has(modelKey(name)) || /:free$/i.test(name)) return { cost: 0, basis: 'free', input: 0, output: 0 };
  let row = prices.models[modelKey(name)];
  if (!row) return missing(`no price for ${name}`);
  if (call.speed && !['standard', 'default'].includes(call.speed)) return missing(`no price for ${name} at ${call.speed} speed`);
  if (call.tier && !['standard', 'default', 'batch'].includes(call.tier)) return missing(`no price for ${name} in the ${call.tier} tier`);
  if (row.then && call.at >= Date.parse(`${row.then.from}T00:00:00Z`)) row = { ...row.then, over: row.then.over };
  const prompt = tokens[0] + tokens[2] + tokens[3];
  if (row.over && prompt > row.over.prompt_tokens) {
    if (call.summed) return missing(`only a total for several ${name} calls, and its price depends on the size of each call`);
    row = row.over;
  }
  const hour = Math.min(call.cacheWrite1h ?? 0, tokens[3]);
  const long = Math.min(call.cacheWrite12h ?? 0, tokens[3] - hour);
  const parts = [[tokens[0], 'input'], [tokens[2], 'cache_read'], [tokens[3] - hour - long, 'cache_write'], [hour, 'cache_write_1h'], [long, 'cache_write_12h']];
  let input = 0;
  for (const [n, key] of parts) {
    if (!n) continue;
    if (row[key] === undefined) return missing(`no ${key.replaceAll('_', ' ')} price for ${name}`);
    input += n * row[key] / 1e6;
  }
  let output = tokens[1] * row.output / 1e6;
  const factor = (call.tier === 'batch' ? 0.5 : 1) * (call.geo === 'us' && /^claude-/.test(modelKey(name)) && !/^claude-(haiku|sonnet|opus)-4-[0-5]$/.test(modelKey(name)) ? 1.1 : 1);
  input *= factor;
  output *= factor;
  if (call.webSearches) {
    if (!/^claude-/.test(modelKey(name))) return missing(`no web search price for ${name}`);
    input += call.webSearches * 0.01;
  }
  return { cost: input + output, basis: 'calculated', input, output };
}
