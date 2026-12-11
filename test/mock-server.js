'use strict';
// سيرفر mock متوافق مع OpenAI (chat/completions + streaming + tool calls + 429)
// مستخدم في اختبارات الحلقة الكاملة من غير أي مفتاح حقيقي.
const http = require('http');

function sseChunk(obj) {
  return 'data: ' + JSON.stringify(obj) + '\n\n';
}

function createMockServer(options) {
  const opts = options || {};
  const state = {
    script: (opts.script || []).slice(),
    requests: [],
    cursor: 0,
    fallback: opts.fallback || { type: 'text', content: 'تم.' }
  };

  function nextStep() {
    if (state.cursor < state.script.length) {
      const step = state.script[state.cursor];
      state.cursor++;
      return step;
    }
    return state.fallback;
  }

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/_health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, requests: state.requests.length }));
      return;
    }
    if (req.method !== 'POST' || !/chat\/completions/.test(req.url)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }

    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch (_e) {
        body = null;
      }
      state.requests.push({
        url: req.url,
        headers: req.headers,
        body: body,
        at: Date.now()
      });

      const step = nextStep();

      if (step.type === '429') {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Retry-After': String(step.retryAfter == null ? 1 : step.retryAfter)
        });
        res.end(JSON.stringify({ error: { message: 'rate limited', type: 'rate_limit' } }));
        return;
      }
      if (step.type === 'error') {
        res.writeHead(step.status || 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: step.message || 'bad request' } }));
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });

      const id = 'chatcmpl-mock-' + state.requests.length;
      const model = (body && body.model) || 'mock-model';

      res.write(sseChunk({ id: id, object: 'chat.completion.chunk', model: model, choices: [{ index: 0, delta: { role: 'assistant' } }] }));

      const pieces = [];
      if (step.type === 'tool') {
        step.calls.forEach((call, ci) => {
          const callId = 'call_' + (ci + 1) + '_' + state.requests.length;
          const argsText = typeof call.args === 'string' ? call.args : JSON.stringify(call.args || {});
          pieces.push(sseChunk({
            id: id,
            object: 'chat.completion.chunk',
            model: model,
            choices: [{ index: 0, delta: { tool_calls: [{ index: ci, id: callId, type: 'function', function: { name: call.name, arguments: '' } }] } }]
          }));
          // تقسيم الـ arguments على أجزاء لاختبار التجميع
          const stepSize = Math.max(1, Math.ceil(argsText.length / 3));
          for (let i = 0; i < argsText.length; i += stepSize) {
            pieces.push(sseChunk({
              id: id,
              object: 'chat.completion.chunk',
              model: model,
              choices: [{ index: 0, delta: { tool_calls: [{ index: ci, function: { arguments: argsText.slice(i, i + stepSize) } }] } }]
            }));
          }
        });
        pieces.push(sseChunk({ id: id, object: 'chat.completion.chunk', model: model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
      } else {
        const content = String(step.content == null ? '' : step.content);
        const stepSize = Math.max(1, Math.ceil(content.length / 4));
        for (let i = 0; i < content.length; i += stepSize) {
          pieces.push(sseChunk({
            id: id,
            object: 'chat.completion.chunk',
            model: model,
            choices: [{ index: 0, delta: { content: content.slice(i, i + stepSize) } }]
          }));
        }
        pieces.push(sseChunk({ id: id, object: 'chat.completion.chunk', model: model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
      }
      pieces.push('data: [DONE]\n\n');

      let i = 0;
      const pump = () => {
        if (i >= pieces.length) {
          res.end();
          return;
        }
        res.write(pieces[i++]);
        setTimeout(pump, 1);
      };
      pump();
    });
  });

  return {
    state: state,
    listen(port) {
      return new Promise((resolve) => {
        server.listen(port || 0, '127.0.0.1', () => {
          const addr = server.address();
          resolve('http://127.0.0.1:' + addr.port + '/v1');
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    }
  };
}

module.exports = { createMockServer };
