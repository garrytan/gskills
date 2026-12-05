// A stand-in for a model API, for tests only. It records every request body and
// answers with a fixed reply, so a test can see exactly what a harness sends to
// the model without any key or network access.
import fs from 'node:fs';
import http from 'node:http';

export function startMockModel({ log, script = [] } = {}) {
  let turn = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let json = null;
      try { json = JSON.parse(body); } catch {}
      if (log) fs.appendFileSync(log, JSON.stringify({ method: req.method, url: req.url, body: json ?? body }) + '\n');
      if (req.url.startsWith('/v1/messages') && req.method === 'POST' && !req.url.includes('count_tokens')) return anthropic(res, json, script[turn++] ?? { text: 'ok' });
      if (req.url.includes('count_tokens')) return send(res, 200, { input_tokens: 10 });
      if (req.url.includes('/responses') && req.method === 'POST') return openai(res, json, script[turn++] ?? { text: 'ok' });
      return send(res, 200, { data: [] });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, close: () => new Promise((r) => server.close(r)) })));
}

function send(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const [event, data] of events) res.write((event ? 'event: ' + event + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n');
  res.end();
}

function anthropic(res, req, step) {
  const id = 'msg_test_' + Math.random().toString(36).slice(2);
  const usage = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const blocks = step.tool
    ? [{ type: 'tool_use', id: 'toolu_test_' + Math.random().toString(36).slice(2), name: step.tool.name, input: step.tool.input }]
    : [{ type: 'text', text: step.text }];
  if (!req?.stream) return send(res, 200, { id, type: 'message', role: 'assistant', model: req?.model ?? 'test', content: blocks, stop_reason: step.tool ? 'tool_use' : 'end_turn', stop_sequence: null, usage });
  const events = [['message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: req.model, content: [], stop_reason: null, stop_sequence: null, usage } }]];
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }]);
      events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } }]);
    } else {
      events.push(['content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }]);
      events.push(['content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } }]);
    }
    events.push(['content_block_stop', { type: 'content_block_stop', index }]);
  });
  events.push(['message_delta', { type: 'message_delta', delta: { stop_reason: step.tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }]);
  events.push(['message_stop', { type: 'message_stop' }]);
  sse(res, events);
}

function openai(res, req, step) {
  const id = 'resp_test_' + Math.random().toString(36).slice(2);
  const item = step.tool
    ? { type: 'function_call', id: 'fc_test_1', call_id: 'call_test_1', name: step.tool.name, arguments: JSON.stringify(step.tool.input), status: 'completed' }
    : { type: 'message', id: 'msg_test_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: step.text, annotations: [] }] };
  const response = { id, object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'completed', model: req?.model ?? 'test', output: [item], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 } };
  sse(res, [
    ['response.created', { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }],
    ['response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress' } }],
    ...(item.type === 'message' ? [['response.output_text.delta', { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: step.text }]] : []),
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }],
    ['response.completed', { type: 'response.completed', response }],
  ]);
}

if (process.argv[2] === 'serve') {
  const m = await startMockModel({ log: process.argv[3], script: process.argv[4] ? JSON.parse(fs.readFileSync(process.argv[4], 'utf8')) : [] });
  fs.writeFileSync(process.argv[3] + '.port', String(m.port));
}
