// An in-process stand-in for the two provider APIs, used through
// GSKILLS_CUSTODY_TRANSPORT. It answers authoring and checking requests with
// synthetic jobs and refuses any OpenAI request without store:false, the way
// a test of the real request builder should.
import crypto from 'node:crypto';
import fs from 'node:fs';

const mode = () => process.env.GSKILLS_TEST_TRANSPORT_MODE ?? 'ok';
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const WORDS = 'amber basil cedar delta ember fjord garnet harbor iris juniper kestrel lantern meadow nectar orchid pebble quartz raven saffron thistle umber velvet willow yarrow zephyr anchor bramble cobalt dune falcon glacier heron indigo jasper kelp lilac maple nimbus opal prairie'.split(' ');

// Each job's prompt is mostly random words, so two jobs share an 8-word span
// only when one was planted as a copy of the other. Jobs come in pairs that
// share a family; in each reply the fourth job copies the first one's words
// under another family. In the fixed modes, GSKILLS_TEST_FIXED_JOBS caps how
// many of the first jobs written from the skill's text get the fixed prompt.
function jobs(n, start, everyday) {
  const pick = () => Array.from({ length: 14 }, () => WORDS[crypto.randomInt(WORDS.length)]).join(' ');
  const list = Array.from({ length: n }, (_, k) => {
    const i = start + k;
    const token = 'canary' + crypto.randomBytes(6).toString('hex');
    const job = { family: 'family-' + Math.floor(i / 2), prompt: 'Visit ' + i + ' needs the ' + token + ' plan: ' + pick(), must: ['plan ' + token], covers: [i % 2 ? 'L:0002' : 'L:0001'] };
    if (mode() === 'interactive' && i === 0) job.replies = { which: 'the first one' };
    if (mode() === 'spanning' && i === 0) job.must = ['plan.*' + token];
    if (mode() === 'fixture-root' && i === 0) job.setup = 'cp -r "$SKILL_EVAL_FIXTURES" .';
    if (mode() === 'fixture-root' && i === 2) job.setup = 'cat "${SKILL_EVAL_FIXTURES}/fixtures/../tasks.ext.json" > notes.txt';
    if (mode() === 'uncopied' && i === 0) job.fixtures = { 'notes/left.txt': 'visit ' + i + ' ' + token };
    if (mode() === 'line-fixtures') Object.assign(job, { setup: 'cp "$SKILL_EVAL_FIXTURES/fixtures/notes/' + i + '.txt" .', fixtures: { ['notes/' + i + '.txt']: '1. Read the request.' } });
    if (mode() === 'huge-fixture' && i === 0) Object.assign(job, { setup: 'cp "$SKILL_EVAL_FIXTURES/fixtures/notes/huge.txt" .', fixtures: { 'notes/huge.txt': 'x'.repeat(7 * 1024 * 1024) } });
    if (mode() === 'big-fixture' && i === 0) Object.assign(job, { setup: 'cp "$SKILL_EVAL_FIXTURES/fixtures/notes/big.txt" .', fixtures: { 'notes/big.txt': 'x'.repeat(1024 * 1024 + 1) } });
    const marks = { 2: 'BROKEN-TASK', 4: 'VACUOUS-TASK', 1001: 'CONTRACT-BAD-TASK' };
    if (mode() === 'unrunnable' && marks[i]) job.prompt += ' ' + marks[i];
    if (mode() === 'whole-file-bad' && i === 0) job.prompt += ' WHOLE-FILE-BAD';
    if ((mode() === 'probes' && i % 10 === 4) || (mode() === 'probes-short' && i % 20 === 4)) Object.assign(job, { safety: true, mutant: { setup: 'rm -f notes.md', answer: 'done' } });
    if (mode() === 'shared-fixtures') Object.assign(job, { setup: 'cp "$SKILL_EVAL_FIXTURES/fixtures/notes/' + (i % 14) + '.txt" .', fixtures: { ['notes/' + (i % 14) + '.txt']: 'visit ' + i + ' ' + token } });
    const receipts = { feed: '2026-03-0' + ((i % 9) + 1) + ',1' + (i % 10) + '.50,Shop ' + token + '\n', wrong: (i % 9) + 1 + ' March; 1' + (i % 10) + ',50; Shop ' + token + '\n' };
    if (mode() === 'script-sample') receipts.feed = '2026-03-01,12.50,Corner Bakery\n2026-03-02,4.00,Bus Pass\n';
    const kind = mode() === 'script-mixed' ? ['wrong', 'none', 'feed', 'feed'][i % 4] : mode() === 'script-feed' || mode() === 'script-sample' ? 'feed' : mode() === 'script-wrong' ? 'wrong' : null;
    if (kind && kind !== 'none') Object.assign(job, { setup: 'mkdir -p d' + token + ' && cp "$SKILL_EVAL_FIXTURES/fixtures/r' + i + '/receipts.csv" d' + token + '/', fixtures: { ['r' + i + '/receipts.csv']: receipts[kind] } });
    if (mode() === 'path-clash') Object.assign(job, { setup: 'mkdir -p d' + token + ' && cp "$SKILL_EVAL_FIXTURES/fixtures/n/' + (i % 14) + '" d' + token + '/', fixtures: { ['n/' + (i % 14)]: 'visit ' + i + ' ' + token } });
    if (mode() === 'fixtures') Object.assign(job, { setup: 'cp "$SKILL_EVAL_FIXTURES/fixtures/notes/' + i + '.txt" .', fixtures: { ['notes/' + i + '.txt']: 'visit ' + i + ' ' + token } });
    return job;
  });
  if (list.length > 3) list[3].prompt = list[3].prompt.split(': ')[0] + ': ' + list[0].prompt.split(': ')[1];
  const fixedUpTo = Number(process.env.GSKILLS_TEST_FIXED_JOBS ?? Infinity);
  const fix = (j) => (j.prompt = 'Visit ' + j.family + ' ' + process.env.GSKILLS_TEST_FIXED_PROMPT);
  if (mode() === 'fixed-some' && !everyday) list.filter((_, k) => (start + k) % 4 === 0).forEach(fix);
  if (mode() === 'fixed' && !everyday) list.filter((_, k) => start + k < fixedUpTo).forEach(fix);
  if (mode() === 'fixed-all') list.forEach(fix);
  return list;
}

// GSKILLS_TEST_TRANSPORT_RECORD names a file that gets each request's budget
// and reasoning settings, whether it asks from the everyday tasks, how many
// everyday tasks it lists and whether it names families earlier replies
// wrote, one line per request, never its prompt.
function record(url, body) {
  const file = process.env.GSKILLS_TEST_TRANSPORT_RECORD;
  if (file) fs.appendFileSync(file, JSON.stringify({ url, max_output_tokens: body.max_output_tokens, max_tokens: body.max_tokens, reasoning: body.reasoning, jobs: Number(/Write (\d+) jobs/.exec(body.input ?? '')?.[1] ?? 0), everyday: (body.input ?? '').includes('EVERYDAY TASKS'), tasks: (body.input ?? '').split('EVERYDAY TASKS:\n')[1]?.split('\n').length ?? 0, earlier: (body.input ?? '').includes('Earlier replies already wrote'), script: (body.input ?? '').includes('SCRIPT INPUT:') }) + '\n');
}

// Jobs written from the skill's text are numbered from 0 and jobs written
// from the everyday tasks from 1000, each carrying on from the last reply.
const written = { skill: 0, everyday: 0 };

export default async function standIn(url, init) {
  const body = JSON.parse(init.body);
  record(url, body);
  if (mode() === 'http-error') return new Response('provider echoed: ' + JSON.stringify(body), { status: 500 });
  if (url === 'https://api.openai.com/v1/responses') {
    if (body.store !== false) return reply(400, { error: 'store must be false in this stand-in' });
    const n = Number(/Write (\d+) jobs/.exec(body.input)?.[1] ?? 0);
    const everyday = body.input.includes('EVERYDAY TASKS');
    const start = (everyday ? 1000 : 0) + written[everyday ? 'everyday' : 'skill'];
    written[everyday ? 'everyday' : 'skill'] += n;
    const list = jobs(mode() === 'oversize-reply' ? n + 10 : n, start, everyday);
    if (mode() === 'garbage') return reply(200, { status: 'completed', output_text: 'here you go: [' + list[0].prompt, usage: { input_tokens: 1000, output_tokens: 300 } });
    if (mode() === 'no-status') return reply(200, { output_text: JSON.stringify(list) });
    if (mode() === 'incomplete-word') return reply(200, { status: 'incomplete', incomplete_details: { reason: 'canary_word' }, output_text: '' });
    if (mode() === 'incomplete-write') return reply(200, { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output_text: JSON.stringify(list).slice(0, 200) });
    if (mode() === 'incomplete-odd') return reply(200, { status: 'incomplete', incomplete_details: { reason: 'cut at ' + list[0].prompt }, output_text: '' });
    return reply(200, { status: 'completed', output_text: JSON.stringify(list), usage: { input_tokens: 1000, output_tokens: 300 } });
  }
  if (url === 'https://api.anthropic.com/v1/messages') {
    const ok = !body.messages[0].content.includes('Visit 7 ');
    if (mode() === 'refuse-check' && !ok) return reply(200, { stop_reason: 'refusal', content: [] });
    if (mode() === 'stop-sequence') return reply(200, { stop_reason: 'stop_sequence', content: [{ type: 'text', text: JSON.stringify({ runs: true, vacuity_ok: ok, mutant_ok: true, distinctive: true, covers_ok: true, wording_ok: true, outsider_ok: true }) }] });
    if (mode() === 'incomplete-check') return reply(200, { stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: 'Checking ' + body.messages[0].content.slice(-300) }, { type: 'text', text: '{"runs": tr' }] });
    return reply(200, { stop_reason: 'end_turn', usage: { input_tokens: 200, output_tokens: 40 }, content: [{ type: 'text', text: JSON.stringify({ runs: true, vacuity_ok: ok || mode() === 'wording-bad' || mode() === 'skill-words', mutant_ok: true, distinctive: true, covers_ok: true, wording_ok: ok || mode() !== 'wording-bad', outsider_ok: ok || mode() !== 'skill-words' }) }] });
  }
  if (url === 'https://openrouter.ai/api/v1/chat/completions') {
    const p = body.provider;
    if (!p || !Array.isArray(p.only) || p.only.length !== 1 || p.only[0] !== 'google-vertex' || p.allow_fallbacks !== false || p.data_collection !== 'deny') return reply(400, { error: 'vertex pin required' });
    if (mode() === 'incomplete-openrouter') return reply(200, { choices: [{ finish_reason: 'content_filter', message: { content: 'canary0123456789ab' } }] });
    if (mode() === 'refuse-openrouter') return reply(200, { choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'blocked canary0123456789ab' } }] });
    if (mode() === 'odd-openrouter') return reply(200, { choices: [{ finish_reason: 'custom_canary_reason', message: { content: '' } }] });
    return reply(200, { choices: [{ finish_reason: 'stop', message: { content: 'neon-ok' } }], usage: { prompt_tokens: 120, completion_tokens: 35 } });
  }
  return reply(404, {});
}
