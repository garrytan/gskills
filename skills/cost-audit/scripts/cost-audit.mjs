#!/usr/bin/env node
// What scheduled agent jobs cost, from the logs OpenClaw and Claude Code keep. Reads only, sends nothing, calls no model.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadPrices, priceCall } from './pricing.mjs';
import { readClaudeCode } from './claude-code.mjs';
import { readOpenClaw } from './openclaw.mjs';

const DAY = 86_400_000;
const HELP = `cost-audit [options]
  --days N              how far back to look (default 7)
  --program NAME        openclaw or claude-code only
  --openclaw-dir DIR    OpenClaw's folder (default $OPENCLAW_STATE_DIR or ~/.openclaw)
  --claude-dir DIR      Claude Code's folder (default $CLAUDE_CONFIG_DIR or ~/.claude)
  --useful "JOB=SIGN"   what a useful run of this job is; repeat per job, JOB may be *
                        SIGN: delivered | answered | finished | tool:NAME | text:REGEX | count:N
  --label "ID=NAME"     a name for a Claude Code job that has none
  --free MODEL          this model costs you nothing, such as one on your own machine
  --prices FILE         your own prices, in the format of prices.json
  --all                 list every job in the table, and one-off claude -p runs
  --runs [--job JOB]    list the runs one by one
  --json                the figures as JSON`;

const ROWS = 20;
const GROUPS = ['useful', 'failed', 'quiet', 'unclear', 'unknown'];
const UNREADABLE = /is compressed/;
const PRICE_GAP = /^no .*price for /;

const sum = (list, of = (x) => x) => list.reduce((n, x) => n + of(x), 0);
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const clean = (s) => String(s).replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replaceAll('|', '/').trim().slice(0, 80);

export function money(v) {
  if (v === 0) return '$0';
  if (v >= 1) return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (v >= 0.01) return `$${v.toFixed(3)}`;
  if (v >= 0.000001) return `$${v.toFixed(6)}`;
  return 'under $0.000001';
}

// Moves the calls of runs that OpenClaw made through Claude Code to those runs, so they are counted once.
export function linkExternal(sources) {
  const claude = sources.find((s) => s.program === 'Claude Code');
  const openclaw = sources.find((s) => s.program === 'OpenClaw');
  let loose = 0;
  const byJob = Map.groupBy(openclaw?.runs ?? [], (r) => r.job);
  for (const turn of claude?.external ?? []) {
    const run = byJob.get(turn.job)?.find((r) => turn.at >= r.start - 1000 && turn.at <= r.end + 1000);
    if (!run) { loose += 1; continue; }
    if (!run.linked) { run.linked = true; run.calls = run.calls.filter((c) => !c.viaCli && !(c.summed && !c.helper)); }
    run.calls.push(...turn.calls);
    if (turn.calls.length) run.missing = null;
  }
  if (loose) claude.notes.push(`${plural(loose, 'run')} that OpenClaw made through Claude Code ${loose === 1 ? 'is' : 'are'} left out here, because OpenClaw's own record of ${loose === 1 ? 'it was' : 'them was'} not read.`);
}

// Claude Code makes calls of its own that its log leaves out. Only the total it writes when a session ends shows them.
function sessionGap(session, prices) {
  if (!session) return null;
  if (session.gap === undefined) {
    const logged = session.calls().map((c) => priceCall(c, prices).cost);
    const gap = session.total - sum(logged, (c) => c ?? 0);
    session.gap = logged.includes(null) ? null : gap > session.total * 0.01 + 1e-9 ? gap : 0;
  }
  return session.gap;
}

export function priceRuns(runs, prices) {
  const seen = new Set();
  const once = new Set();
  const kept = [];
  for (const run of [...runs].sort((a, b) => a.start - b.start)) {
    const key = `${run.program}:${run.job}:${run.id}`;
    if (once.has(key)) continue;
    once.add(key);
    const r = { ...run, cost: 0, bases: new Set(), why: run.missing ? [run.missing] : [], helpers: 0, input: 0, output: 0, callCount: 0, promptTokens: 0, split: true, atLeast: Boolean(run.partial) && sessionGap(run.session, prices) !== 0 };
    for (const call of run.calls) {
      if (seen.has(call.id)) continue;
      seen.add(call.id);
      const p = priceCall(call, prices);
      r.callCount += call.count ?? 1;
      r.promptTokens += (call.input ?? 0) + (call.cacheRead ?? 0) + (call.cacheWrite ?? 0);
      if (p.cost === null) { r.why.push(p.why); continue; }
      r.cost += p.cost;
      if (p.cost > 0 || p.basis !== 'calculated') r.bases.add(p.basis);
      if (call.helper) r.helpers += p.cost;
      else if (p.input === undefined || p.output === undefined) r.split = false;
      else { r.input += p.input; r.output += p.output; }
    }
    if (run.programTotal !== undefined) {
      if (run.missing) { /* a total that lacks a call is no total */ } else if (r.why.length) Object.assign(r, { cost: run.programTotal, why: [], split: false, bases: new Set(['program']) });
      else if (run.programTotal > r.cost * 1.01 + 1e-9 && !r.bases.has('free')) { r.input += run.programTotal - r.cost; r.cost = run.programTotal; r.bases.add('program'); }
    }
    if (r.bases.has('free') && r.cost === 0) r.atLeast = false;
    kept.push(r);
  }
  return kept;
}

export function parseSign(text) {
  if (['delivered', 'answered', 'finished'].includes(text)) return { kind: text };
  const m = text.match(/^(tool|text|count):(.+)$/s);
  if (!m) throw new Error(`unknown sign "${text}": use delivered, answered, finished, tool:NAME, text:REGEX or count:N`);
  if (m[1] === 'count' && !/^\d+$/.test(m[2])) throw new Error('count: needs a whole number');
  return { kind: m[1], value: m[1] === 'text' ? new RegExp(m[2], 'iu') : m[1] === 'count' ? Number(m[2]) : m[2], source: m[2] };
}

// One name for each kind of result: a delivery is never called an answer, nor an answer a delivery.
const SIGN_WORDS = {
  delivered: () => ['confirmed delivery', 'confirmed deliveries', 'a confirmed delivery'],
  answered: (s, any) => (any ? ['answer, delivered or not', 'answers, delivered or not', 'an answer, delivered or not'] : ['answer without a delivery', 'answers without a delivery', 'an answer without a delivery']),
  finished: () => ['finished', 'finished', 'a run that finished without an error'],
  tool: (s) => [`used ${s.source}`, `used ${s.source}`, `used ${s.source}`], text: () => ['matching your text', 'matching your text', 'the answer matches your text'], count: () => ['counted by you', 'counted by you', 'counted by you'],
};

// true, false, or null when the log can't tell
function isUseful(run, sign) {
  if (!run.ok) return false;
  if (run.ended === false) return null;
  if (sign.kind === 'finished') return true;
  if (sign.kind === 'delivered') return run.delivered;
  if (sign.kind === 'answered') return run.quiet ? false : run.text === null ? null : run.text !== '';
  if (sign.kind === 'tool') return run.tools ? run.tools.has(sign.value) : null;
  return run.text === null ? null : sign.value.test(run.text);
}

function causeOf(job) {
  const { runs, cost } = job;
  if (!(cost > 0)) return { kind: 'none' };
  const working = runs.filter((r) => r.ok && !r.quiet);
  const parts = [['quiet', sum(runs.filter((r) => r.ok && r.quiet), (r) => r.cost)], ['failed', sum(runs.filter((r) => !r.ok), (r) => r.cost)], ['helpers', sum(working, (r) => r.helpers)]];
  const own = sum(working, (r) => r.cost - r.helpers);
  if (working.every((r) => r.split)) parts.push(['input', sum(working, (r) => r.input)], ['output', sum(working, (r) => r.output)]);
  else parts.push(['work', own]);
  const [kind, amount] = parts.reduce((a, b) => (b[1] > a[1] ? b : a));
  return { kind, amount, share: amount / cost };
}

const mostly = (runs) => [...Map.groupBy(runs, (r) => r.failure)].sort((a, b) => b[1].length - a[1].length)[0][0];

// Every run is in exactly one group, so the groups add up to the number of runs.
function groupRuns(runs, marks, counted) {
  const groups = runs.map((r, i) => (!r.ok ? 'failed' : r.state ? 'unknown' : marks?.[i] === true ? 'useful' : r.quiet ? 'quiet' : r.unknown ? 'unknown' : 'unclear'));
  let left = marks ? 0 : counted;
  for (const from of ['unclear', 'unknown', 'quiet']) {
    for (let i = 0; i < runs.length && left > 0; i += 1) if (groups[i] === from && !runs[i].state) { groups[i] = 'useful'; left -= 1; }
  }
  return groups;
}

function gapAdvice(job) {
  const price = job.missing.some((why) => PRICE_GAP.test(why));
  const node = job.missing.some((why) => UNREADABLE.test(why));
  const fill = [price && 'Give the missing price with --prices, then run this again.', node && 'Run this again with Node.js 22.15 or newer.'].filter(Boolean);
  if (job.missing.every((why) => PRICE_GAP.test(why) || UNREADABLE.test(why))) return fill.join(' ');
  if (fill.length) return `${fill.join(' ')} The rest of the gap cannot be filled any more.`;
  return `The gap cannot be filled any more. ${job.cost > 0 ? `At least ${money(job.cost)} is known.` : 'No part of the cost is known.'}`;
}

function advise(job, meta) {
  const { cause, runs } = job;
  const share = cause.share ? `${Math.round(cause.share * 100)}%` : '';
  if (meta.command) return ['a command, no model', 'None. If the command itself starts a model, that cost is not in this log.'];
  const failing = runs.filter((r) => !r.ok);
  const failed = `${failing.length.toLocaleString('en-US')} of ${plural(runs.length, 'run')} failed`;
  if (job.missing && failing.length * 2 >= runs.length) return ['not known', `Repair it first. Most often it ${mostly(failing)}.`];
  if (job.missing) return ['not known', gapAdvice(job)];
  if (cause.kind === 'none') {
    if (!failing.length) return ['costs nothing', 'None.'];
    return ['costs nothing', failing.length * 10 >= runs.length ? `It costs nothing, but ${failed}. Repair it. Most often it ${mostly(failing)}.` : `None. ${failed}.`];
  }
  if (cause.kind === 'quiet' && meta.checked) return [`runs with nothing to say, ${share}`, 'It already has a check that runs first, and the check still starts the model when there is nothing to say. Make that check stricter. If the check fails, start the model anyway, and let it report every error and every recovery, so silence still means all is well.'];
  if (cause.kind === 'quiet') return [`runs with nothing to say, ${share}`, 'Let a small script look for work first and start the model only when there is some (skill `cron-script-first`). If that script fails, start the model anyway, and let it report every error and every recovery, so silence still means all is well.'];
  if (cause.kind === 'failed') {
    return [`failed runs, ${share}`, `Repair it first: ${failed}. Most often it ${mostly(failing)}.`];
  }
  if (cause.kind === 'helpers') return [`helpers it starts, ${share}`, 'Check that each helper is needed, and let them hand back short results.'];
  if (cause.kind === 'output') return [`writing the answer, ${share}`, 'Ask for only what is new, in a shorter form.'];
  if (cause.kind === 'work') return [`the work itself, ${share}`, 'The log does not split this cost further. Look at the most expensive run with --runs.'];
  const calls = sum(runs, (r) => r.callCount);
  const active = runs.filter((r) => r.callCount).length;
  const each = Math.round(sum(runs, (r) => r.promptTokens) / Math.max(1, calls));
  const label = `text the model reads, ${share}: ${plural(calls, 'call')} of about ${each.toLocaleString('en-US')} tokens`;
  if (meta.shared && active > 1) return [label, 'Its runs share one conversation that keeps growing. Start each run in a new one.'];
  if (calls / active >= 4) return [label, 'Let a script fetch the data in one step, so the model does not read everything again at every step.'];
  return [label, 'Shorten its instructions and hand it only the data it needs.'];
}

export function audit({ sources, prices, signs = [], labels = new Map(), all = false }) {
  linkExternal(sources);
  const jobs = [];
  const hidden = [];
  const usedSigns = new Set();
  const usedLabels = new Set();
  for (const source of sources) {
    const byJob = Map.groupBy(priceRuns(source.runs, prices), (r) => r.job);
    for (const [id, runs] of byJob) {
      const meta = source.jobs.get(id);
      if (labels.has(meta.short)) usedLabels.add(meta.short);
      const name = clean(labels.get(meta.short) ?? meta.name);
      const names = [meta.name, name, meta.short, id].filter(Boolean).map((s) => s.toLowerCase());
      const given = signs.findLast((s) => names.includes(s.job.toLowerCase())) ?? signs.findLast((s) => s.job === '*');
      if (given) usedSigns.add(given);
      const sign = given?.sign ?? (source.program === 'Claude Code' || meta.noDelivery ? { kind: 'answered' } : { kind: 'delivered' });
      const marks = sign.kind === 'count' ? null : runs.map((r) => isUseful(r, sign));
      const useful = marks ? marks.filter((m) => m === true).length : sign.value;
      const groups = groupRuns(runs, marks, useful);
      const counts = Object.fromEntries(GROUPS.map((g) => [g, groups.filter((x) => x === g).length]));
      const job = {
        program: source.program, name, runs, groups, counts, atLeast: runs.some((r) => r.atLeast), cost: sum(runs, (r) => r.cost),
        basis: [...new Set(runs.flatMap((r) => [...r.bases]))].sort(), missing: [...new Set(runs.flatMap((r) => r.why))], unpriced: runs.filter((r) => r.why.length).length,
        sign: SIGN_WORDS[sign.kind](sign, given || runs.some((r) => r.delivered)), own: Boolean(given), useful, unclear: marks ? marks.filter((m) => m === null).length : 0,
      };
      job.missing = job.missing.length ? job.missing : null;
      job.perUseful = !job.missing && !job.atLeast && !job.unclear && job.useful > 0 ? job.cost / job.useful : null;
      job.cause = causeOf(job);
      [job.causeText, job.suggestion] = advise(job, meta);
      if (meta.unnamed && runs.length === 1 && !all && !labels.has(meta.short)) hidden.push(job); else jobs.push(job);
    }
  }
  jobs.sort((a, b) => b.cost - a.cost || b.runs.length - a.runs.length);
  const unknown = [...signs.filter((s) => s.job !== '*' && !usedSigns.has(s)).map((s) => s.job), ...[...labels.keys()].filter((k) => !usedLabels.has(k))];
  const { text, named } = headline(jobs);
  return { jobs, hidden, unknown, headline: text, named };
}

function headline(jobs) {
  if (!jobs.length) return { text: 'No scheduled runs were found in this period.' };
  const total = sum(jobs, (j) => j.cost);
  const gaps = jobs.filter((j) => j.missing);
  const low = jobs.filter((j) => j.atLeast && !j.missing).length;
  const tail = gaps.length ? ' Not every job could be priced fully, so the real total is higher.' : low ? ` The cost of ${plural(low, 'job')} is only an "at least", so the real total can be higher.` : '';
  if (total === 0) return { text: gaps.length ? `No total can be given: ${gaps.length === jobs.length ? 'no job could be priced' : 'not every job could be priced'}.` : `${plural(jobs.length, 'job')} ran, and none of them cost anything.` };
  const part = (j, kind, list) => ({ j, kind, n: list.length, cost: sum(list, (r) => r.cost) });
  const waste = jobs.map((j) => part(j, 'quiet', j.runs.filter((r) => r.ok && r.quiet))).concat(jobs.map((j) => part(j, 'failed', j.runs.filter((r) => !r.ok)))).sort((a, b) => b.cost - a.cost)[0];
  const pct = (v) => `${Math.round(v / total * 100)}%`;
  if (waste.cost >= total * 0.1) return { named: waste.j, text: `${waste.j.name}: ${waste.n} of ${plural(waste.j.runs.length, 'run')} ${waste.kind === 'quiet' ? 'had nothing to say' : 'failed'} and cost ${money(waste.cost)}, ${pct(waste.cost)} of the ${money(total)} all jobs cost together.${tail}` };
  const top = jobs[0];
  return { named: top, text: `${top.name} costs the most: ${money(top.cost)}, ${pct(top.cost)} of the ${money(total)} all jobs cost together.${tail}` };
}

// A long table is not read: the named job, the dearest ones and the ones that keep failing, then one line for the rest.
function listed({ jobs, named }) {
  if (jobs.length <= ROWS) return jobs;
  const failing = jobs.filter((j) => j.counts.failed * 10 >= j.runs.length).sort((a, b) => b.counts.failed - a.counts.failed);
  const picked = new Set(named ? [named] : []);
  for (const [list, upTo] of [[jobs.filter((j) => j.cost > 0), ROWS - 5], [failing, ROWS], [jobs, ROWS]]) {
    for (const j of list) if (picked.size < upTo) picked.add(j);
  }
  return jobs.filter((j) => picked.has(j));
}

const groupWords = (counts, names) => names.filter((g) => counts[g]).map((g) => `${counts[g].toLocaleString('en-US')} ${g}`).join(', ');

function restLine(rest) {
  const runs = sum(rest, (j) => j.runs.length);
  const counts = Object.fromEntries(GROUPS.map((g) => [g, sum(rest, (j) => j.counts[g])]));
  const cost = sum(rest, (j) => j.cost);
  const open = rest.some((j) => j.missing || j.atLeast);
  const dollars = open && cost === 0 ? 'cost not known' : `${open ? 'at least ' : ''}${money(cost)} together`;
  return `${plural(rest.length, 'more job')} not listed: ${plural(runs, 'run')} (${groupWords(counts, GROUPS)}), ${dollars}. Show every job with --all.`;
}

function gapLine(jobs) {
  const gaps = jobs.filter((j) => j.missing);
  if (!gaps.length) return null;
  const whys = new Map();
  for (const j of gaps) for (const why of new Set(j.missing.map((w) => clean(w.startsWith('its conversation is gone') ? 'the conversation is gone' : w)))) whys.set(why, (whys.get(why) ?? 0) + 1);
  const list = [...whys].sort((a, b) => b[1] - a[1]).map(([why, n]) => `${why} (${plural(n, 'job')})`).join('; ');
  return `No full price, so no rate, for ${gaps.length.toLocaleString('en-US')} of ${plural(jobs.length, 'job')}. Why${gaps.length > 1 && whys.size > 1 ? ', and a job can have more than one reason' : ''}: ${list}.`;
}

function gapWords(jobs) {
  const sessions = [...new Set(jobs.flatMap((j) => j.runs.filter((r) => r.atLeast && r.session?.gap > 0).map((r) => r.session)))];
  if (!sessions.length) return 'It does not say what they cost.';
  return `In the finished sessions here they cost ${money(sum(sessions, (s) => s.gap))} of ${money(sum(sessions, (s) => s.total))}, and nothing shows which run they belong to.`;
}

const BASIS = { reported: 'reported', calculated: 'calculated', program: 'program total', free: 'free' };

export function render(result, { since, until, prices, sources, all = false }) {
  const day = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
  const out = [`**${result.headline}**`, ''];
  const gap = gapLine(result.jobs);
  if (gap) out.push(gap, '');
  const shown = all ? result.jobs : listed(result);
  if (result.jobs.length) {
    out.push('| Job | Runs | Cost, all runs | Cost per useful result | Largest cause | Suggestion |', '|---|---|---|---|---|---|');
    for (const j of shown) {
      const bad = groupWords(j.counts, GROUPS.slice(1));
      const cost = j.missing ? (j.cost > 0 ? `at least ${money(j.cost)}, ${j.unpriced} of ${plural(j.runs.length, 'run')} not known` : 'not known') : `${j.atLeast ? 'at least ' : ''}${money(j.cost)}${j.basis.length ? ` (${j.basis.map((b) => BASIS[b]).join(' + ')})` : ''}`;
      const useful = `${j.useful} ${j.useful === 1 ? j.sign[0] : j.sign[1]}`;
      const rate = j.missing ? `no rate, cost not known (${useful})` : j.atLeast ? `no rate, calls are missing (${useful})` : j.unclear ? `no rate, not known for ${plural(j.unclear, 'run')} (${useful})` : j.useful === 0 ? `none (${useful})` : `${money(j.perUseful)} (${useful})`;
      out.push(`| ${j.name}, ${j.program} | ${j.runs.length}${bad ? ` (${bad})` : ''} | ${cost} | ${rate} | ${j.causeText} | ${j.suggestion} |`);
    }
    out.push('');
    if (shown.length < result.jobs.length) out.push(restLine(result.jobs.filter((j) => !shown.includes(j))), '');
  }
  out.push(`Period: ${day(since)} to ${day(until)} UTC. Read: ${sources.map((s) => s.program).join(' and ') || 'nothing'}.`, '');
  const signs = new Set(result.jobs.filter((j) => !j.own).map((j) => j.sign[2]));
  if (signs.size) out.push(`- What counts as useful here is only a stand-in: ${[...signs].join(', or ')}. Nobody checked whether it helped. Name a better sign for a job with --useful.`);
  if (result.jobs.some((j) => j.counts.unclear)) out.push('- Unclear: the run ended without an error and was not quiet, but the log does not show the sign of a useful result.');
  if (result.jobs.some((j) => j.runs.some((r) => r.quiet))) out.push('- Quiet: the run ended without an error and had nothing to say, or its check found nothing to do and no model started. It may still have changed files.');
  if (result.jobs.some((j) => j.counts.unknown)) out.push('- Unknown: the run ended, but OpenClaw did not note whether its message arrived, or how the run ended. It is not counted as failed.');
  const states = Map.groupBy(result.jobs.flatMap((j) => j.runs.filter((r) => r.state)), (r) => clean(r.state));
  if (states.size) out.push(`- Counted as unknown, because this script does not know the state: ${[...states].map(([state, runs]) => `${state} (${plural(runs.length, 'run')})`).join(', ')}.`);
  if (result.jobs.some((j) => j.atLeast)) out.push(`- At least: Claude Code makes calls of its own that its log leaves out, such as suggesting the next prompt, naming or recapping the session, shortening it, reading web pages, and hooks that ask a model. ${gapWords(result.jobs)}`);
  const bases = new Set(result.jobs.flatMap((j) => j.basis));
  if (bases.has('reported')) out.push('- Reported: the dollars the provider charged, as the log has them.');
  if (bases.has('calculated')) out.push(`- Calculated: tokens in the log times the makers' list prices of ${prices.asOf}${prices.extraFile ? ' and your own prices' : ''}. Discounts are not in it.`);
  if (bases.has('program')) out.push('- Program total: a total that OpenClaw or Claude Code kept, because the single calls are not in the log.');
  if (result.hidden.length) {
    const gaps = result.hidden.filter((j) => j.missing).length;
    out.push(`- ${plural(result.hidden.length, 'one-off `claude -p` run')} not listed, ${money(sum(result.hidden, (j) => j.cost))} together${gaps ? `, ${gaps} of them not priced` : ''}. Show them with --all.`);
  }
  for (const s of sources) for (const n of s.notes) out.push(`- ${n}`);
  for (const u of result.unknown) out.push(`- No job matches "${clean(u)}", so that setting did nothing.`);
  return out.join('\n');
}

function renderRuns(result, only) {
  const out = ['| Job | Started (UTC) | Result | Cost | Model calls |', '|---|---|---|---|---|'];
  for (const j of result.jobs) {
    if (only && j.name.toLowerCase() !== only.toLowerCase()) continue;
    for (const r of j.runs) {
      const state = !r.ok ? `failed: it ${r.failure}` : r.state ? `unknown: ${clean(r.state)}` : r.quiet ? 'nothing to say' : r.unknown ? (r.ended ? 'unknown: delivery not confirmed' : 'unknown: how it ended was not noted') : r.delivered ? 'delivered' : 'finished';
      out.push(`| ${j.name}, ${j.program} | ${new Date(r.start).toISOString().slice(0, 19).replace('T', ' ')} | ${state} | ${r.why.length ? `not known: ${clean(r.why[0])}` : `${r.atLeast ? 'at least ' : ''}${money(r.cost)}`} | ${r.callCount} |`);
    }
  }
  return out.join('\n');
}

const plain = (j) => ({ program: j.program, job: j.name, runs: j.runs.length, useful_runs: j.counts.useful, failed: j.counts.failed, quiet: j.counts.quiet, unclear: j.counts.unclear, unknown: j.counts.unknown, at_least: j.atLeast, cost_usd: j.missing || j.atLeast ? null : j.cost, cost_known_usd: j.cost, basis: j.basis, missing: j.missing,
  useful: j.useful, useful_sign: j.sign[2], useful_sign_chosen_by_person: j.own, useful_unclear: j.unclear, cost_per_useful_usd: j.perUseful, largest_cause: j.causeText, suggestion: j.suggestion,
  run_list: j.runs.map((r, i) => ({ started: new Date(r.start).toISOString(), group: j.groups[i], ...(r.state ? { state: clean(r.state) } : {}), ok: r.ok, quiet: r.quiet, unknown: Boolean(r.unknown), delivered: r.delivered, failure: r.failure, cost_usd: r.why.length || r.atLeast ? null : r.cost, cost_known_usd: r.cost, calls: r.callCount })) });

const pair = (text) => {
  const i = text.lastIndexOf('=') < 0 ? -1 : text.search(/=(delivered|answered|finished|tool:|text:|count:)/) >= 0 ? text.search(/=(delivered|answered|finished|tool:|text:|count:)/) : text.indexOf('=');
  if (i < 1) throw new Error(`"${text}" needs the form NAME=VALUE`);
  return [text.slice(0, i).trim(), text.slice(i + 1).trim()];
};

export async function main(argv, { now = Date.now(), print = console.log } = {}) {
  const { values: o } = parseArgs({ args: argv, options: {
    days: { type: 'string', default: '7' }, program: { type: 'string' }, 'openclaw-dir': { type: 'string' }, 'claude-dir': { type: 'string' }, useful: { type: 'string', multiple: true, default: [] },
    label: { type: 'string', multiple: true, default: [] }, free: { type: 'string', multiple: true, default: [] }, prices: { type: 'string' }, all: { type: 'boolean' }, runs: { type: 'boolean' }, job: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (o.help) { print(HELP); return 0; }
  const days = Number(o.days);
  if (!(days > 0)) throw new Error('--days needs a number above 0');
  if (o.program && !['openclaw', 'claude-code'].includes(o.program)) throw new Error('--program is openclaw or claude-code');
  const signs = o.useful.map(pair).map(([job, sign]) => ({ job, sign: parseSign(sign) }));
  const labels = new Map(o.label.map(pair));
  const home = process.env.HOME || os.homedir();
  const since = now - days * DAY;
  const openclawDir = o['openclaw-dir'] ?? (process.env.OPENCLAW_STATE_DIR || path.join(home, '.openclaw'));
  const claudeDir = o['claude-dir'] ?? (process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'));
  const sources = [];
  const absent = [];
  for (const [key, label, dir, read] of [['openclaw', 'OpenClaw', openclawDir, readOpenClaw], ['claude-code', 'Claude Code', claudeDir, readClaudeCode]]) {
    if (o.program && o.program !== key) continue;
    const found = await read({ dir, since, until: now, now });
    if (found) sources.push(found); else absent.push(`${label} (${dir})`);
  }
  const prices = loadPrices(o.prices, o.free);
  const result = audit({ sources, prices, signs, labels, all: o.all });
  if (o.json) { print(JSON.stringify({ headline: result.headline, from: new Date(since).toISOString(), to: new Date(now).toISOString(), prices_as_of: prices.asOf, jobs: result.jobs.map(plain), one_off: result.hidden.map(plain), notes: sources.flatMap((s) => s.notes), not_found: absent }, null, 2)); return 0; }
  print(o.runs ? renderRuns(result, o.job) : render(result, { since, until: now, prices, sources, all: o.all }));
  if (absent.length) print(`- No logs found for ${absent.join(' or ')}.`);
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { console.error(`cost-audit: ${error.message}`); process.exitCode = 2; });
}
