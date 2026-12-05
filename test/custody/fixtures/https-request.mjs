// An in-process stand-in for https.request, used to test httpsPost, the
// provider client custody sends with, without any network. GSKILLS_TEST_HTTPS_MODE
// picks how the stand-in server answers; every request it gets is kept in
// sent, with its options and the headers set on it, so a test can see that a
// redirect was never followed and where the key went. In dead mode destroy
// does nothing and no event comes; in closed mode the request closes with no
// reply and no error.
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { httpsPost } from '../../../tools/custody/providers.mjs';

export const sent = [];

const ECHO = 'provider echoed canary0123456789ab';
const REPLIES = {
  ok: (url) => [200, url.includes('anthropic') ? JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'checked' }] }) : url.includes('openrouter') ? JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'neon' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }) : JSON.stringify({ status: 'completed', output_text: 'written' })],
  redirect: () => [307, ECHO],
  'http-error': () => [500, ECHO],
  'bad-json': () => [200, 'not json: ' + ECHO],
};

export function fakeRequest(mode) {
  return (url, opts, onReply) => {
    const req = new EventEmitter();
    const headers = {};
    let res = null;
    let gone = mode === 'dead';
    req.setHeader = (k, v) => void (headers[k.toLowerCase()] = v);
    req.destroy = (err) => {
      if (gone) return;
      gone = true;
      if (res) res.destroy(err);
      else setImmediate(() => req.emit('error', err));
    };
    req.end = (body) => {
      sent.push({ url, opts, headers, body });
      setImmediate(() => {
        if (mode === 'closed') {
          gone = true;
          return void req.emit('close');
        }
        if (gone || mode === 'hang') return;
        if (mode === 'idle') return void setTimeout(() => req.emit('timeout'), 10);
        if (mode === 'refused') return void req.emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
        if (mode === 'huge') {
          res = Object.assign(new Readable({ read() {} }), { statusCode: 200 });
          onReply(res);
          return void res.push(Buffer.alloc(64 * 1024 * 1024 + 1, 'x'));
        }
        if (mode === 'cut') {
          res = Object.assign(new Readable({ read() {} }), { statusCode: 200 });
          onReply(res);
          res.push('{"status":"comp');
          return void setImmediate(() => res.destroy(new Error('socket hang up')));
        }
        const [status, text] = REPLIES[mode](url);
        res = Object.assign(new Readable({ read() {} }), { statusCode: status, headers: status === 307 ? { location: 'https://elsewhere.example/v1/responses' } : {} });
        onReply(res);
        const mid = Math.floor(text.length / 2);
        res.push(text.slice(0, mid));
        res.push(text.slice(mid));
        res.push(null);
      });
    };
    return req;
  };
}

export default (url, init) => httpsPost(url, init, { request: fakeRequest(process.env.GSKILLS_TEST_HTTPS_MODE ?? 'ok'), timeoutMs: 200 });
